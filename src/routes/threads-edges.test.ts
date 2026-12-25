import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, HttpError, type Backend, type Board } from "@vercel/board";
import type { Caller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";
import { createBoardStore } from "./threads.ts";

/** Paging, half-landed writes, and lost state, on a real tracker. */

const BUDGET = 300_000;

/** The tracker's own rows, read around the backend. */
async function trackerRows(
  fixture: BdFixture,
): Promise<{ id: string; title: string; labels: string[] }[]> {
  const listed = await fixture.run(["list", "--all", "--limit", "0", "--json"]);
  const parsed = JSON.parse(listed.stdout) as Record<string, unknown>[];
  return parsed.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    labels: Array.isArray(row.labels) ? row.labels.map(String) : [],
  }));
}

async function codeOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "ok";
}

describe("threads on one tracker", () => {
  let fixture: BdFixture;
  let backend: Backend;
  let team: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    backend = beads({ dir: fixture.dir, timeoutMs: 120_000 });
    team = board({ backend });
  }, BUDGET);
  afterAll(() => fixture?.close());

  const texts = (page: { threads: { message: { text: string } }[] }) =>
    page.threads.map((one) => one.message.text);

  test(
    "a bare label key lists the threads that carry it, on the root or a reply",
    async () => {
      const one = await team.post("lab", { text: "one", labels: { pr: "1" } });
      await team.post("lab", { text: "bare", labels: { pr: "" } });
      await team.post("lab", "none");
      await team.reply(one.id, { text: "r", labels: { done: "yes" } });
      const listed = async (label: string[]) =>
        texts(await team.threads({ channel: "lab", label }));
      expect(await listed(["pr"])).toEqual(["bare", "one"]);
      expect(await listed(["pr=1|2"])).toEqual(["one"]);
      expect(await listed(["pr=1", "done=yes"])).toEqual(["one"]);
      expect(await listed(["missing"])).toEqual([]);
    },
    BUDGET,
  );

  test(
    "an empty page after a cursor keeps the cursor",
    async () => {
      const root = await team.post("quiet", "first");
      const reply = await team.reply(root.id, "last word");
      const messages = await team
        .channel("quiet")
        .messages({ after: reply.id });
      expect(messages).toMatchObject({ messages: [], cursor: reply.id });
      const again = await team
        .channel("quiet")
        .messages({ after: messages.cursor });
      expect(again.messages).toEqual([]);
      const threads = await team.threads({ channel: "quiet", after: reply.id });
      expect(threads).toMatchObject({ threads: [], cursor: reply.id });
      const thread = await team.thread(root.id, { after: reply.id });
      expect(thread).toMatchObject({ replies: [], cursor: reply.id });
    },
    BUDGET,
  );

  test(
    "a reaction to the cursor's message hides no thread active since",
    async () => {
      const older = await team.post("order", "older");
      const seen = await team.post("order", "seen");
      await team.reply(older.id, "news");
      // bd's timestamps hold whole seconds: land the reaction in a later one.
      await Bun.sleep(1_100);
      await team.react(seen.id, "eyes");
      const page = await team.threads({ channel: "order", after: seen.id });
      expect(texts(page)).toEqual(["older"]);
      expect(texts(await team.threads({ channel: "order" }))).toEqual([
        "seen",
        "older",
      ]);
    },
    BUDGET,
  );

  test(
    "a reaction that changes nothing leaves the message as it was",
    async () => {
      const made = await team.post("react", "hello");
      const read = async () => (await team.thread(made.id)).message;
      await team.react(made.id, "heart", { remove: true });
      expect((await read()).version).toBe(1);
      await team.react(made.id, "eyes");
      await team.react(made.id, "eyes");
      expect(await read()).toMatchObject({
        version: 2,
        reactions: { eyes: ["board:client"] },
      });
      await team.react(made.id, "eyes", { remove: true });
      expect(await read()).toMatchObject({ version: 3, reactions: {} });
    },
    BUDGET,
  );

  test(
    "a deleted message's text leaves the tracker, its title included",
    async () => {
      const made = await team.post("gone", {
        text: "hunter2 is the password",
        labels: { topic: "secrets" },
      });
      await team.delete(made.id);
      const row = (await trackerRows(fixture)).find((r) => r.id === made.id);
      expect(row?.title).not.toContain("hunter2");
      expect(row?.labels.filter((l) => l.startsWith("topic"))).toEqual([]);
      expect((await team.thread(made.id)).message).toMatchObject({
        deleted: true,
        text: "",
        labels: {},
      });
    },
    BUDGET,
  );

  test(
    "a message blanked around the backend still deletes to a tombstone",
    async () => {
      const made = await team.post("gone", "blank me");
      const blanked = await fixture.run(["update", made.id, "--description="]);
      expect(blanked.code).toBe(0);
      expect((await team.thread(made.id)).message.deleted).toBeFalse();
      await team.delete(made.id);
      expect((await team.thread(made.id)).message.deleted).toBeTrue();
    },
    BUDGET,
  );

  test(
    "an id naming two issues at once is no message",
    async () => {
      const store = createBoardStore({ dir: fixture.dir, timeoutMs: 120_000 });
      const a = await team.post("ids", "a");
      const b = await team.post("ids", "b");
      expect(await store.entryById(`${a.id},${b.id}`)).toBeNull();
      expect((await store.entryById(a.id))?.row.issue.id).toBe(a.id);
    },
    BUDGET,
  );

  test(
    "a caller writing through a profile is its messages' author",
    async () => {
      const principal = "vercel:user:u_1";
      const actor = `${principal}/agent`;
      const caller = {
        identity: {
          principal: { id: principal, access: FULL_ACCESS, expiresAt: null },
          author: { actor, principal, profile: "agent" },
          actor: { kind: "agent", handle: "ann/agent", name: "Agent" },
        },
        origin: {},
      } as unknown as Caller;
      const { signal } = new AbortController();
      const post = { channel: "prof", text: "from a profile", id: "prof-1" };
      const first = await backend.post!(caller, post as never, signal);
      const retry = await backend.post!(caller, post as never, signal);
      expect(retry.message.id).toBe(first.message.id);
      expect(first.message.by).toEqual({ actor, principal, profile: "agent" });
      const me = await backend.me!(caller, {} as never, signal);
      expect(me.actor).toBe(first.message.by.actor);
      await backend.edit!(
        caller,
        {
          id: first.message.id,
          text: "edited",
        } as never,
        signal,
      );
      const read = await team.thread(first.message.id);
      expect(read.message.text).toBe("edited");
    },
    BUDGET,
  );

  test(
    "a full actor table refuses the newcomer and keeps everyone else writing",
    async () => {
      const store = createBoardStore({ dir: fixture.dir, timeoutMs: 120_000 });
      await store.ensureReady();
      const identity = (name: string, avatar: string | null) => ({
        actorId: `p:${name}`,
        principalId: `p:${name}`,
        profile: null,
        access: FULL_ACCESS,
        expiresAt: null,
        card: {
          actor: name,
          principal: `p:${name}`,
          profile: null,
          kind: "user",
          handle: name,
          name,
          avatar,
        },
      });
      const huge = "x".repeat(70_000);
      const slug = await store.mapIdentity(identity("ann", null));
      const refused = await store
        .mapIdentity(identity("bob", huge))
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(HttpError);
      expect((refused as HttpError).code).toBe("actor_table_full");
      // A known actor whose new card doesn't fit still writes, as it was.
      expect(await store.mapIdentity(identity("ann", huge))).toBe(slug);
      expect(store.authorForSlug(slug)?.view.avatar).toBeNull();
      const before = store.state().seq;
      expect(await store.nextSeq()).toBe(before + 1);
    },
    BUDGET,
  );

  // Last: it breaks the tracker's state issue.
  test(
    "posts keep their order after the state issue is corrupted",
    async () => {
      const before = await team.post("lost", "before");
      const state = (await trackerRows(fixture)).filter(
        (row) => row.title === "board-beads backend state",
      );
      expect(state.length).toBeGreaterThan(0);
      for (const row of state) {
        const broke = await fixture.run([
          "update",
          row.id,
          "--metadata",
          JSON.stringify({ "bb.actors": "garbage", "bb.seq": "garbage" }),
        ]);
        expect(broke.code).toBe(0);
      }
      const again = board({
        backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
      });
      const after = await again.post("lost", "after");
      const page = await again.channel("lost").messages({ after: before.id });
      expect(page.messages.map((m) => m.id)).toEqual([after.id]);
    },
    BUDGET,
  );
});

describe("a custom label namespace", () => {
  let fixture: BdFixture;
  afterAll(() => fixture?.close());

  test(
    "lists its channels, hides its labels, and reads posts stored under the old ones",
    async () => {
      fixture = await createBdFixture();
      const team = board({
        backend: beads({
          dir: fixture.dir,
          timeoutMs: 120_000,
          labels: { namespace: "acme" },
        }),
      });
      const made = await team.post("dev", { text: "hi", labels: { a: "1" } });
      expect(made.labels).toEqual({ a: "1" });
      const channels = await team.channels();
      expect(channels.channels.map((c) => c.path)).toEqual(["dev"]);
      expect(
        await codeOf(team.label(made.id, { set: { "acme.channel": "x" } })),
      ).toBe("reserved_label");
      // As an earlier version labelled it.
      await fixture.run(["label", "remove", made.id, "acme.channel=dev"]);
      await fixture.run(["label", "add", made.id, "bb.channel=dev"]);
      await team.post("other", "elsewhere");
      const page = await team.channel("dev").messages();
      expect(page.messages.map((m) => m.id)).toEqual([made.id]);
    },
    BUDGET,
  );

  test("refuses one the tracker's keys can't carry", () => {
    for (const namespace of ["", "board", "board.x", "a=b", "a,b", "a b"]) {
      expect(() => createBoardStore({ dir: ".", namespace })).toThrow(
        TypeError,
      );
    }
    expect(() =>
      createBoardStore({ dir: ".", namespace: "My_ns" }),
    ).not.toThrow();
  });
});

describe("writes the tracker refuses midway", () => {
  let fixture: BdFixture;
  afterAll(() => fixture?.close());

  test(
    "a failed post, label, or delete can be tried again and lands whole",
    async () => {
      fixture = await createBdFixture();
      // The real CLI behind a stand-in that refuses, once, the argv a file names.
      const bin = join(fixture.root, "refusing");
      const rule = join(fixture.root, "refuse");
      writeFileSync(
        bin,
        [
          "#!/bin/sh",
          `rule='${rule}'`,
          'if [ -f "$rule" ]; then',
          '  pattern=$(cat "$rule")',
          '  case "$*" in $pattern) rm "$rule"; echo "refused" >&2; exit 1;; esac',
          "fi",
          `exec '${fixture.bdPath}' "$@"`,
          "",
        ].join("\n"),
      );
      chmodSync(bin, 0o755);
      const team = board({
        backend: beads({
          dir: fixture.dir,
          timeoutMs: 120_000,
          ...(fixture.engine === "br" ? { brPath: bin } : { bdPath: bin }),
        }),
      });
      const refusing = async (
        pattern: string,
        call: () => Promise<unknown>,
      ): Promise<void> => {
        writeFileSync(rule, pattern);
        const code = await codeOf(call());
        rmSync(rule, { force: true });
        expect(code).not.toBe("ok");
      };

      await team.post("half", "warm up");
      const post = { text: "only once", id: "half-post-1" };
      await refusing("*role*message*", () => team.post("half", post));
      const made = await team.post("half", post);
      const copies = (await trackerRows(fixture)).filter(
        (row) => row.title === "only once",
      );
      expect(copies.map((row) => row.id)).toEqual([made.id]);

      const claim = { set: { owner: "ann" }, if: { owner: null } };
      await refusing("label add*", () => team.label(made.id, claim));
      await team.label(made.id, claim);
      expect((await team.thread(made.id)).message.labels).toEqual({
        owner: "ann",
      });

      await refusing("*deleted*true*", () => team.delete(made.id));
      expect((await team.thread(made.id)).message).toMatchObject({
        deleted: false,
        text: "only once",
      });
      await team.delete(made.id);
      expect((await team.thread(made.id)).message.deleted).toBeTrue();

      // A delete cancels the task it lands on, and the feed says so even
      // when the first try at the move's own write is refused.
      const { task } = await team.tasks.create("half", { text: "doomed" });
      const from = (await team.poll({ channel: "half" })).cursor;
      writeFileSync(rule, "*task.canceled*");
      await team.delete(task.id);
      expect(existsSync(rule)).toBeFalse();
      const types: string[] = [];
      let after = from;
      for (let i = 0; i < 20 && !types.includes("task.canceled"); i += 1) {
        const page = await team.poll({ channel: "half", after, wait: 2 });
        types.push(...page.events.map((event) => event.type));
        after = page.cursor;
      }
      expect(types).toContain("task.canceled");
      expect(types).not.toContain("message.edited");
    },
    BUDGET,
  );
});
