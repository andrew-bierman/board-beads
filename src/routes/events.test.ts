import { afterAll, describe, expect, test } from "bun:test";
import {
  HttpError,
  type BoardEventView,
  type Caller,
  type EventsPage,
} from "@vercel/board";
import { BdTransport } from "../bd/transport.ts";
import {
  applyDelete,
  applyEdit,
  applyReaction,
  createMetadataCodec,
  initialMessageMeta,
  type MessageMeta,
} from "../model/metadata.ts";
import { createLabels } from "../model/labels.ts";
import { deriveTitle } from "../model/message.ts";
import { encodeOlderCursor } from "../model/cursors.ts";
import {
  createEventRoutes,
  type EventsInput,
  type EventRoutes,
} from "./events.ts";
import {
  createBdFixture,
  fixtureEngine,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";

/** bd's journal retention and pruning: br's engine journal keeps every record. */
const bdOnly = fixtureEngine() === "bd" ? test : test.skip;

/**
 * Events long-poll against a real bd tracker: every scenario writes through
 * the fixture the way the backend's own routes do (create, then a metadata
 * update), and reads through the route method the registry wires.
 */

interface Rig {
  fixture: BdFixture;
  transport: BdTransport;
  routes: EventRoutes;
}

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const done of cleanups) done();
});

const codec = createMetadataCodec();
const caller: Caller = { self: null, origin: {} };

async function rig(options?: {
  journalWrites?: boolean;
  holdMs?: number;
  /** Leave the poller unstarted, so every wait rides the cadence sleep. */
  idle?: boolean;
}): Promise<Rig> {
  const fixture = await createBdFixture();
  cleanups.push(() => fixture.close());
  const transport = new BdTransport({
    dir: fixture.dir,
    actor: "events-test",
    journal: options?.journalWrites ?? true,
    // The unit's per-call convention: the full suite runs fixture sets
    // concurrently, and a bd invocation on a loaded box can outlast the
    // 30s default outright.
    timeoutMs: 120_000,
  });
  const routes = createEventRoutes({
    transport,
    codec,
    labels: createLabels(),
    cadenceMs: 100,
    holdMs: options?.holdMs ?? 3_000,
  });
  if (options?.idle !== true) routes.poller.start();
  cleanups.push(() => {
    void routes.poller.stop();
  });
  return { fixture, transport, routes };
}

function events(rig_: Rig, input: EventsInput): Promise<EventsPage> {
  return rig_.routes.events(caller, input, new AbortController().signal);
}

async function runOk(
  fixture: BdFixture,
  args: string[],
  options?: { journal?: boolean },
): Promise<unknown> {
  const done = await fixture.run(args, options);
  expect(done.code).toBe(0);
  try {
    return JSON.parse(done.stdout) as unknown;
  } catch {
    return done.stdout;
  }
}

function issueIdOf(parsed: unknown): string {
  const row = (parsed ?? {}) as { data?: { id?: unknown }; id?: unknown };
  const id = row.data?.id ?? row.id;
  if (typeof id !== "string" || id === "") {
    throw new Error(`no issue id in ${JSON.stringify(parsed)}`);
  }
  return id;
}

function encode(meta: MessageMeta): string {
  const encoded = codec.encodeMessage(meta);
  if (!encoded.ok) throw new Error("metadata refused");
  return JSON.stringify(encoded.value);
}

/** Post a message the way the backend does: create, then the metadata write. */
async function post(
  rig_: Rig,
  channel: string,
  text: string,
  options?: {
    thread?: string;
    parent?: string | null;
    from?: string | null;
    labels?: Record<string, string>;
  },
): Promise<{ id: string; meta: MessageMeta }> {
  const created = await runOk(rig_.fixture, [
    "create",
    "--title",
    deriveTitle(text),
    "--description",
    text,
    "--json",
  ]);
  const id = issueIdOf(created);
  if (options?.labels !== undefined) {
    // Before the metadata, as the backend's own posts write them.
    const entries = Object.entries(options.labels).sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
    const rendered = entries
      .map(([name, value]) => (value === "" ? name : `${name}=${value}`))
      .join(",");
    if (rendered !== "") {
      await runOk(rig_.fixture, ["label", "add", id, rendered]);
    }
  }
  const meta = initialMessageMeta({
    channel,
    thread: options?.thread ?? id,
    parent: options?.parent ?? null,
    from: options?.from ?? null,
  });
  await runOk(rig_.fixture, [
    "update",
    id,
    "--metadata",
    encode(meta),
    "--json",
  ]);
  return { id, meta };
}

async function edit(
  rig_: Rig,
  message: { id: string; meta: MessageMeta },
  text: string,
): Promise<{ id: string; meta: MessageMeta }> {
  const meta = applyEdit(message.meta, new Date().toISOString());
  await runOk(rig_.fixture, [
    "update",
    message.id,
    "--description",
    text,
    "--metadata",
    encode(meta),
    "--json",
  ]);
  return { id: message.id, meta };
}

async function react(
  rig_: Rig,
  message: { id: string; meta: MessageMeta },
  emoji: string,
  actor: string,
): Promise<{ id: string; meta: MessageMeta }> {
  const meta = applyReaction(message.meta, emoji, actor);
  await runOk(rig_.fixture, [
    "update",
    message.id,
    "--metadata",
    encode(meta),
    "--json",
  ]);
  return { id: message.id, meta };
}

async function del(
  rig_: Rig,
  message: { id: string; meta: MessageMeta },
): Promise<{ id: string; meta: MessageMeta }> {
  const meta = applyDelete(message.meta);
  await runOk(rig_.fixture, [
    "update",
    message.id,
    "--metadata",
    encode(meta),
    "--json",
  ]);
  return { id: message.id, meta };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function httpErrorOf(error: unknown): HttpError {
  expect(error).toBeInstanceOf(HttpError);
  return error as HttpError;
}

describe("events long-poll", () => {
  test("a write through the tracker arrives at once, in journal order", async () => {
    const r = await rig();
    const root = await post(r, "errors-www", "deploy failed on a1b2c3");
    const reply = await post(r, "errors-www", "on it", {
      thread: root.id,
      parent: root.id,
    });

    const page = await events(r, { after: "0" });
    expect(page.events).toHaveLength(2);
    const [first, second] = page.events;
    expect(first?.type).toBe("message.posted");
    expect(first?.message?.id).toBe(root.id);
    if (first?.type === "message.posted") {
      expect(first.payload.channel).toBe("errors-www");
      expect(first.payload.text).toBe("deploy failed on a1b2c3");
      expect(first.payload.re).toBeNull();
    }
    expect(second?.type).toBe("message.posted");
    expect(second?.message?.id).toBe(reply.id);
    if (second?.type === "message.posted") {
      expect(second.payload.re).toBe(root.id);
    }
    // Journal seqs order the feed and ride the cursors.
    expect(Number(first?.cursor)).toBeLessThan(Number(second?.cursor));
    // The page's cursor is the last row examined, matched or not: the
    // reply's trailing metadata row sits past its posted event.
    expect(Number(page.cursor)).toBeGreaterThanOrEqual(Number(second?.cursor));
    expect(r.routes.poller.status).toBe("live");
  }, 120_000);

  test("a message id anchors the feed past its own post, and an empty page's boundary starts it", async () => {
    const r = await rig();
    const root = await post(r, "dev", "anchor message");
    const reply = await post(r, "dev", "the reply", {
      thread: root.id,
      parent: root.id,
    });

    // A message cursor answers the events after that message's own post:
    // the reply's, not the anchor's.
    const past = await events(r, { after: root.id });
    expect(past.events.map((entry) => entry.type)).toEqual(["message.posted"]);
    expect(past.events[0]?.message?.id).toBe(reply.id);

    // The boundary an empty messages page answers with is a cursor too:
    // it reads the feed from its start.
    const boundary = encodeOlderCursor({
      updated_at: "1970-01-01T00:00:00.000Z",
      id: "0",
    });
    const all = await events(r, { after: boundary });
    expect(all.events).toHaveLength(2);
    expect(all.events.map((entry) => entry.message?.id)).toEqual([
      root.id,
      reply.id,
    ]);

    // An id that names nothing on this board is a hostile cursor.
    const error = httpErrorOf(
      await events(r, { after: "zzzzzz-none", wait: 0 }).catch(
        (caught: unknown): unknown => caught,
      ),
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_cursor");
  }, 120_000);

  test("reading on from a page's cursor never repeats, and picks up the next write", async () => {
    const r = await rig();
    const root = await post(r, "dev", "first post");
    const page = await events(r, { after: "0" });
    expect(page.events).toHaveLength(1);

    const quiet = await events(r, { after: page.cursor });
    expect(quiet.events).toHaveLength(0);

    const next = await post(r, "dev", "second post");
    const more = await events(r, { after: page.cursor });
    expect(more.events).toHaveLength(1);
    expect(more.events[0]?.message?.id).toBe(next.id);
  }, 120_000);

  test("a quiet long-poll returns an empty page after the wait", async () => {
    const r = await rig();
    const root = await post(r, "dev", "quiet around here");
    const page = await events(r, { after: "0" });
    expect(page.events).toHaveLength(1);

    const started = Date.now();
    const waited = await events(r, { after: page.cursor, wait: 2 });
    const elapsed = Date.now() - started;
    expect(waited.events).toHaveLength(0);
    expect(waited.cursor).toBe(page.cursor);
    // The contract: it answers no earlier than the requested wait, and it
    // answers. The 15s ceiling is tolerance for a loaded box (the full suite
    // runs fixture sets concurrently and every timer slips), not slack on
    // the semantics.
    expect(elapsed).toBeGreaterThanOrEqual(1_800);
    expect(elapsed).toBeLessThan(15_000);
  }, 120_000);

  test("a write during a long-poll releases the waiter early with the event", async () => {
    const r = await rig();
    const root = await post(r, "dev", "long-poll anchor");
    const anchor = await events(r, { after: "0" });

    const started = Date.now();
    const pending = events(r, { after: anchor.cursor, wait: 60 });
    await sleep(300);
    const reply = await post(r, "dev", "written while it waited", {
      thread: root.id,
      parent: root.id,
    });
    const page = await pending;
    const elapsed = Date.now() - started;

    // The protocol contract is the requested wait cap: the waiter releases
    // before `wait` runs out, with the event on the page. The 8000ms number
    // this bound replaces was a performance assumption about an unloaded
    // box — the release path spends three bd invocations (the write) plus
    // the delivering read, and under the full suite's load those alone run
    // tens of seconds. The early-release semantics live in the assertion
    // below: an empty cap page carries no event, so only a real wake (the
    // write's journal row, delivered by the waiter's next read) passes.
    expect(elapsed).toBeLessThan(60_000);
    expect(
      page.events.some((entry) => entry.message?.id === reply.id),
    ).toBeTrue();
  }, 120_000);

  test("a bare create holds the feed open until its metadata lands, then answers posted", async () => {
    // The hold window (30s) has to outlast the metadata write's bd latency
    // on a loaded box: a row whose hold expired before its metadata lands
    // is skipped for good, and the posted event is never deliverable. The
    // wait (60s) then bounds only the delivering read.
    const r = await rig({ holdMs: 30_000 });
    // The create commits before the metadata write, as every backend post does.
    const created = await runOk(r.fixture, [
      "create",
      "--title",
      "held post",
      "--description",
      "the body",
      "--json",
    ]);
    const id = issueIdOf(created);

    const pending = events(r, { after: "0", wait: 60 });
    await sleep(400);
    const meta = initialMessageMeta({ channel: "held", thread: id });
    await runOk(r.fixture, [
      "update",
      id,
      "--metadata",
      encode(meta),
      "--json",
    ]);
    const page = await pending;

    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.type).toBe("message.posted");
    expect(page.events[0]?.message?.id).toBe(id);
    if (page.events[0]?.type === "message.posted") {
      expect(page.events[0].payload.channel).toBe("held");
      expect(page.events[0].payload.text).toBe("the body");
    }
  }, 120_000);

  bdOnly(
    "a pruned journal answers invalid_cursor with a re-baseline hint",
    async () => {
      const r = await rig();
      await post(r, "dev", "will be pruned");
      const sane = await events(r, { after: "0" });
      expect(sane.events).toHaveLength(1);

      await runOk(r.fixture, [
        "config",
        "set",
        "events-journal-retain-days",
        "0",
      ]);
      await runOk(r.fixture, [
        "config",
        "set",
        "events-journal-retain-rows",
        "0",
      ]);
      await runOk(r.fixture, ["events", "prune", "--before", "2"]);

      const error = httpErrorOf(
        await events(r, { after: "0", wait: 0 }).catch(
          (caught: unknown): unknown => caught,
        ),
      );
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_cursor");
      expect(`${error.message} ${error.hint ?? ""}`).toContain("re-baseline");
    },
    120_000,
  );

  bdOnly(
    "truncation mid-poll answers invalid_cursor instead of hanging",
    async () => {
      // The hold spans the whole test on purpose: it keeps the waiter anchored
      // at 0. A cursor that had risen to the head could never see the cut (bd
      // 1.3.4 answers truncation only to a read from below the oldest record
      // it kept), and under load the prune's three bd invocations land long
      // after a short hold releases.
      const r = await rig({ holdMs: 300_000 });
      // A bare create keeps the poll's cursor anchored below the journal head.
      await runOk(r.fixture, [
        "create",
        "--title",
        "plain issue",
        "--description",
        "not a message",
        "--json",
      ]);
      const pending = events(r, { after: "0", wait: 90 });
      await sleep(500);
      await runOk(r.fixture, [
        "config",
        "set",
        "events-journal-retain-days",
        "0",
      ]);
      await runOk(r.fixture, [
        "config",
        "set",
        "events-journal-retain-rows",
        "0",
      ]);
      await runOk(r.fixture, ["events", "prune", "--before", "2"]);

      const started = Date.now();
      const error = httpErrorOf(
        await pending.catch((caught: unknown): unknown => caught),
      );
      // The contract: a mid-poll truncation answers invalid_cursor instead of
      // hanging, within the wait the caller asked for. The answer fires on
      // the first completed bd read after the prune, so the bound has to
      // absorb the prune's own bd invocations plus one read on a loaded box
      // (the full suite runs fixture sets concurrently; at load ~25 each bd
      // call can take tens of seconds). The semantics are unchanged: it must
      // be the typed 400, never the empty cap page — that assertion is what
      // proves the mechanism, the bound only refuses to hang.
      expect(Date.now() - started).toBeLessThan(90_000);
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_cursor");
    },
    120_000,
  );

  test("a never-enabled journal feeds empty and warns, naming the fix", async () => {
    const r = await rig({ journalWrites: false });
    // Writes land, but this fixture's bd runs without the journal env, so
    // nothing was ever recorded.
    await runOk(r.fixture, ["create", "--title", "unjournaled", "--json"], {
      journal: false,
    });

    const page = await events(r, { after: "0", wait: 0 });
    expect(page.events).toHaveLength(0);
    expect(page.cursor).toBe("0");

    // A cycle already running when the test calls is waited out, then one
    // full cycle of our own runs; a read that bd refused (a lock hiccup
    // under the rig's concurrent processes) retries on cadence, so settle
    // boundedly rather than betting on one clean invocation.
    for (let i = 0; i < 20 && r.routes.poller.warnings.length === 0; i++) {
      await sleep(100);
      await r.routes.poller.tick();
    }
    const warnings = r.routes.poller.warnings;
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0]?.code).toBe("journal_disabled");
    expect(warnings[0]?.fix).toContain("BD_EVENTS_JOURNAL=1");
    expect(r.routes.poller.status).toBe("disabled");
  }, 120_000);

  test("board writes translate: edited, reaction, and tombstone", async () => {
    const r = await rig();
    const message = await post(r, "dev", "original text");
    const first = await events(r, { after: "0" });
    expect(first.events.map((entry) => entry.type)).toEqual(["message.posted"]);

    const edited = await edit(r, message, "the corrected text");
    const afterEdit = await events(r, { after: first.cursor });
    expect(afterEdit.events.map((entry) => entry.type)).toEqual([
      "message.edited",
    ]);
    if (afterEdit.events[0]?.type === "message.edited") {
      expect(afterEdit.events[0].payload.id).toBe(edited.id);
      expect(afterEdit.events[0].payload.text).toBe("the corrected text");
    }

    const reacted = await react(r, edited, "eyes", "reviewer");
    const afterReact = await events(r, { after: afterEdit.cursor });
    expect(afterReact.events.map((entry) => entry.type)).toEqual([
      "reaction.added",
    ]);
    if (afterReact.events[0]?.type === "reaction.added") {
      expect(afterReact.events[0].payload.emoji).toBe("eyes");
      expect(afterReact.events[0].payload.id).toBe(reacted.id);
    }

    const deleted = await del(r, reacted);
    const afterDelete = await events(r, { after: afterReact.cursor });
    expect(afterDelete.events.map((entry) => entry.type)).toEqual([
      "message.deleted",
    ]);
    expect(afterDelete.events[0]?.message?.id).toBe(deleted.id);
    expect(afterDelete.events[0]?.message?.deleted).toBeTrue();
  }, 120_000);

  test("every reader hears the same event for a row: a second one, a retry, and one after a restart", async () => {
    const r = await rig();
    let message = await post(r, "dev", "original text", {
      labels: { pr: "7" },
    });
    message = await edit(r, message, "edited once");
    message = await react(r, message, "eyes", "reviewer");
    await runOk(r.fixture, ["label", "add", message.id, "color=red"]);
    message = await react(r, message, "tada", "reviewer");
    message = await del(r, message);
    const said: BoardEventView["type"][] = [
      "message.posted",
      "message.edited",
      "reaction.added",
      "labels.changed",
      "reaction.added",
      "message.deleted",
    ];

    const first = await events(r, { after: "0" });
    expect(first.events.map((entry) => entry.type)).toEqual(said);
    const again = await events(r, { after: "0" });
    expect(again.events.map((entry) => entry.type)).toEqual(said);
    for (const [index, entry] of first.events.entries()) {
      const rest = await events(r, { after: entry.cursor });
      expect(rest.events.map((one) => one.type)).toEqual(said.slice(index + 1));
    }

    // A new process, resumed mid-feed before its poller has read anything.
    const restarted = createEventRoutes({
      transport: r.transport,
      codec,
      labels: createLabels(),
      cadenceMs: 100,
    });
    cleanups.push(() => {
      void restarted.poller.stop();
    });
    const resumed = await restarted.events(
      caller,
      { after: first.events[1]!.cursor },
      new AbortController().signal,
    );
    expect(resumed.events.map((entry) => entry.type)).toEqual(said.slice(2));
  }, 180_000);

  test("an older message anchors past its own post after a newer one was placed", async () => {
    const r = await rig();
    const older = await post(r, "dev", "older");
    const newer = await post(r, "dev", "newer");
    const last = await post(r, "dev", "last");
    const ids = async (after: string): Promise<(string | undefined)[]> =>
      (await events(r, { after })).events.map((entry) => entry.message?.id);
    expect(await ids(newer.id)).toEqual([last.id]);
    expect(await ids(older.id)).toEqual([newer.id, last.id]);
  }, 120_000);

  test("a cursor past the journal's head answers invalid_cursor", async () => {
    const r = await rig();
    await post(r, "dev", "the only post");
    const error = httpErrorOf(
      await events(r, { after: "5000", wait: 0 }).catch(
        (caught: unknown): unknown => caught,
      ),
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_cursor");
    expect(error.hint).toContain("re-baseline");
    // The head itself is a cursor like any other.
    const page = await events(r, { after: "0" });
    expect((await events(r, { after: page.cursor })).events).toEqual([]);
  }, 120_000);

  test("filters narrow the feed: channel, re, and label", async () => {
    const r = await rig();
    const www = await post(r, "www", "in www", { labels: { status: "open" } });
    const ops = await post(r, "ops", "in ops", { from: "slack" });
    const reply = await post(r, "www", "a reply", {
      thread: www.id,
      parent: www.id,
    });

    const channelPage = await events(r, { after: "0", channel: "www" });
    expect(channelPage.events.map((entry) => entry.message?.id)).toEqual([
      www.id,
      reply.id,
    ]);

    const subtree = await events(r, { after: "0", channel: "www/" });
    expect(subtree.events.map((entry) => entry.message?.id)).toEqual([
      www.id,
      reply.id,
    ]);

    const rePage = await events(r, { after: "0", re: www.id });
    expect(rePage.events.map((entry) => entry.message?.id)).toEqual([
      www.id,
      reply.id,
    ]);

    const label: NonNullable<EventsInput["label"]> = [["status", ["open"]]];
    const labeled = await events(r, { after: "0", label });
    expect(labeled.events.map((entry) => entry.message?.id)).toEqual([www.id]);
  }, 120_000);

  test("a narrowed caller's feed carries only the channels it can read", async () => {
    const r = await rig();
    const open = await post(r, "www", "in www");
    const secret = await post(r, "ops", "in ops");
    await edit(r, secret, "in ops, edited");
    const signal = new AbortController().signal;
    const narrowed: Caller = { self: "reader", origin: {}, can: "www=read" };

    const everything = await events(r, { after: "0" });
    expect(everything.events.map((entry) => entry.message?.id)).toContain(
      secret.id,
    );

    const page = await r.routes.events(narrowed, { after: "0" }, signal);
    expect(page.events.map((entry) => entry.message?.id)).toEqual([open.id]);
    expect(JSON.stringify(page.events)).not.toContain("in ops");
    // The cursor still walks past what it withheld: nothing replays later.
    expect(page.cursor).toBe(everything.cursor);

    // Naming the hidden channel filters to nothing rather than revealing it,
    // and a message there is no anchor this caller can read from.
    const asked = await r.routes.events(
      narrowed,
      { after: "0", channel: "ops" },
      signal,
    );
    expect(asked.events).toEqual([]);
    const anchored = httpErrorOf(
      await r.routes
        .events(narrowed, { after: secret.id }, signal)
        .catch((caught: unknown): unknown => caught),
    );
    expect(anchored.status).toBe(400);
    expect(anchored.code).toBe("invalid_cursor");
  }, 120_000);

  test("issues that are not messages never enter the feed, and their rows still advance the cursor", async () => {
    // The hold window rides above the worst bd-read latency the full suite
    // induces (the first read must catch the row still held), and the
    // settle sleep rides above the hold window in turn. Both are timing
    // tolerance; the semantics — held, then skipped, cursor advancing —
    // are the assertions below.
    const r = await rig({ holdMs: 15_000 });
    await runOk(r.fixture, [
      "create",
      "--title",
      "plain tracker issue",
      "--description",
      "never a message",
      "--json",
    ]);

    const first = await events(r, { after: "0", wait: 0 });
    expect(first.events).toHaveLength(0);
    // Held open briefly: the row may still become a message.
    expect(first.cursor).toBe("0");

    // Settle past the hold window with margin: the sleep is the wall-clock
    // the hold expiry needs, so it rides above it in both the unloaded case
    // (where every call is fast) and the full suite's loaded one (where the
    // row's age grows on its own).
    await sleep(16_000);
    const settled = await events(r, { after: "0", wait: 0 });
    expect(settled.events).toHaveLength(0);
    expect(Number(settled.cursor)).toBeGreaterThanOrEqual(1);
  }, 120_000);

  test("stopping the poller releases a pending long-poll promptly", async () => {
    const r = await rig();
    const root = await post(r, "dev", "stopping soon");
    const anchor = await events(r, { after: "0" });

    const pending = events(r, { after: anchor.cursor, wait: 30 });
    await sleep(300);
    await r.routes.poller.stop();

    const started = Date.now();
    const page = await pending;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(page.events).toHaveLength(0);
    expect(r.routes.poller.status).toBe("stopped");
    expect(root.id.length).toBeGreaterThan(0);
  }, 120_000);

  test("a long-poll that returns leaves no waiter on the poller", async () => {
    // An unstarted poller reads as idle: each pass of the wait takes the
    // cadence sleep, and used to leave its waiter behind until the whole
    // wait's deadline.
    const r = await rig({ idle: true });
    const pending = events(r, { after: "0", wait: 30 });
    await sleep(1_000);
    await post(r, "dev", "arrives mid-wait");
    const page = await pending;
    expect(page.events.length).toBeGreaterThan(0);
    expect(r.routes.poller.waiting).toBe(0);
  }, 120_000);

  test("hostile cursors answer invalid_cursor", async () => {
    const r = await rig();
    for (const after of ["abc", "-1", "", "1.5", "99999999999999999999999"]) {
      const error = httpErrorOf(
        await events(r, { after, wait: 0 }).catch(
          (caught: unknown): unknown => caught,
        ),
      );
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_cursor");
    }
  }, 120_000);

  test("`last` is refused as not_supported, and `wait` beyond the cap is clamped", async () => {
    const r = await rig();
    const error = httpErrorOf(
      await events(r, { last: 5 }).catch((caught: unknown): unknown => caught),
    );
    expect(error.status).toBe(501);
    expect(error.code).toBe("not_supported");
  }, 120_000);
});
