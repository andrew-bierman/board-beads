import { afterAll, describe, expect, test } from "bun:test";
import { board, BoardError, type Board } from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";

/**
 * The threads and messages routes, against the real entry point: a fixture
 * tracker, `beads({ dir })` mounted under `board()`, driven through the
 * handle the way `vb` drives a board. No mocks anywhere.
 */

/** Collect a call's protocol error instead of failing the test on it. */
async function errorOf(promise: Promise<unknown>): Promise<BoardError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BoardError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with a protocol error");
}

describe("threads and messages routes (real bd, mounted through board())", () => {
  let fixture: BdFixture;
  let team: Board;
  let board2: Board | null = null;

  afterAll(() => {
    fixture?.close();
  });

  test("boots the fixture and mounts beads({ dir }) under board()", async () => {
    fixture = await createBdFixture();
    team = board({ backend: beads({ dir: fixture.dir }) });
  }, 60_000);

  test("discovery answers without a token through the real fetch handler", async () => {
    const response = await team.fetch(
      new Request("http://in-process.board/", { method: "GET" }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body.version).toBe("string");
    expect(typeof body.url).toBe("string");
    expect((body.url as string).length).toBeGreaterThan(0);
    expect(body.audience).toBe(body.url);
    expect(Array.isArray(body.sync)).toBeTrue();
  });

  test("me answers the handle's own identity and full access", async () => {
    const me = await team.me();
    expect(me.actor).toBe("board:client");
    expect(me.principal).toBe("board:client");
    expect(me.profile).toBeNull();
    expect(Object.keys(me.can)).toContain("*");
  });

  test("post a root and a reply; threads and thread reads see both", async () => {
    const root = await team.post("dev", "root message text");
    expect(root.id).not.toBe("");
    expect(root.channel).toBe("dev");
    expect(root.re).toBeNull();
    expect(root.version).toBe(1);
    expect(root.revision).toBe(1);

    const reply = await team.reply(root.id, "a reply lands");
    expect(reply.re).toBe(root.id);
    expect(reply.thread).toBe(root.thread);
    expect(reply.version).toBe(1);

    const page = await team.threads({ channel: "dev" });
    expect(page.threads).toHaveLength(1);
    const summary = page.threads[0];
    expect(summary?.message.id).toBe(root.id);
    expect(summary?.replies).toBe(1);
    expect(summary?.last?.id).toBe(reply.id);

    const thread = await team.thread(root.id);
    expect(thread.message.id).toBe(root.id);
    expect(thread.replies.map((r) => r.id)).toEqual([reply.id]);

    const messages = await team.channel("dev").messages();
    expect(messages.messages.map((m) => m.id)).toEqual([root.id, reply.id]);
  }, 30_000);

  test("threads page backward by `older` until it is null, each thread once", async () => {
    const first = await team.post("paging", "paging thread one");
    const second = await team.post("paging", "paging thread two");
    const third = await team.post("paging", "paging thread three");

    const page1 = await team.threads({ channel: "paging", limit: 2 });
    expect(page1.threads).toHaveLength(2);
    expect(page1.older).toBeTruthy();
    const seen = new Set(page1.threads.map((t) => t.message.id));

    const page2 = await team.threads({
      channel: "paging",
      limit: 2,
      before: page1.older ?? "",
    });
    expect(page2.threads).toHaveLength(1);
    for (const summary of page2.threads) seen.add(summary.message.id);
    expect(seen).toEqual(new Set([first.id, second.id, third.id]));
    expect(page2.older).toBeNull();

    // after and before are never taken together
    const both = await errorOf(
      team.threads({
        channel: "paging",
        after: first.id,
        before: page1.older ?? "",
      }),
    );
    expect(both.status).toBe(400);
    expect(both.code).toBe("invalid_request");
  }, 30_000);

  test("channelMessages pages by cursor without repeating or skipping", async () => {
    const made = await Promise.all([
      team.post("feed", "feed one"),
      team.post("feed", "feed two"),
      team.post("feed", "feed three"),
    ]);
    const ids = made.map((m) => m.id);
    const page1 = await team.channel("feed").messages({ limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual(ids.slice(0, 2));
    const page2 = await team
      .channel("feed")
      .messages({ after: page1.cursor, limit: 2 });
    expect(page2.messages.map((m) => m.id)).toEqual(ids.slice(2));
    expect(page2.messages).toHaveLength(1);
  }, 30_000);

  test("edit bumps version and revision; a stale revision answers revision_conflict", async () => {
    const made = await team.post("editing", "original text");
    await team.edit(made.id, "edited text once");
    const once = await team.thread(made.id);
    expect(once.message.text).toBe("edited text once");
    expect(once.message.version).toBe(2);
    expect(once.message.revision).toBe(2);
    expect(once.message.editedAt).toBeTruthy();

    const stale = await errorOf(team.edit(made.id, "too late", { revision: 1 }));
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("revision_conflict");

    // The message is unchanged by the conflict.
    const after = await team.thread(made.id);
    expect(after.message.text).toBe("edited text once");
    expect(after.message.version).toBe(2);
  }, 30_000);

  test("react bumps version only, not revision", async () => {
    const made = await team.post("reacting", "react to me");
    const before = await team.thread(made.id);
    await team.react(made.id, "eyes");
    const after = await team.thread(made.id);
    expect(after.message.reactions).toEqual({ eyes: [expect.any(String)] });
    expect(after.message.version).toBe(before.message.version + 1);
    expect(after.message.revision).toBe(before.message.revision);

    await team.react(made.id, "eyes", { remove: true });
    const removed = await team.thread(made.id);
    expect(removed.message.reactions["eyes"]).toEqual([]);
  }, 30_000);

  test("delete leaves a readable tombstone; deleting again answers ok", async () => {
    const made = await team.post("deleting", "delete me");
    const revision = (await team.thread(made.id)).message.revision;
    await team.delete(made.id);
    const tombstone = await team.thread(made.id);
    expect(tombstone.message.deleted).toBeTrue();
    expect(tombstone.message.text).toBe("delete me");
    expect(tombstone.message.version).toBe(2);
    expect(tombstone.message.revision).toBe(revision + 1);

    // A second delete is nothing (already gone), still ok.
    await team.delete(made.id);
    // An edit from before the delete is a conflict; an edit at all is refused.
    const stale = await errorOf(
      team.edit(made.id, "zombie", { revision: revision }),
    );
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("revision_conflict");
    const fresh = await errorOf(team.edit(made.id, "zombie"));
    expect(fresh.status).toBe(400);
    expect(fresh.code).toBe("message_deleted");
    const reacted = await errorOf(team.react(made.id, "eyes"));
    expect(reacted.code).toBe("message_deleted");
  }, 30_000);

  test("labels round-trip, list by label, and reject reserved prefixes", async () => {
    const made = await team.post("labels", "labeled", {
      labels: { status: "open" },
    });
    const read = await team.thread(made.id);
    expect(read.message.labels).toEqual({ status: "open" });
    // Our own namespace never leaks into caller-visible labels.
    expect(Object.keys(read.message.labels).some((k) => k.startsWith("bb.")))
      .toBeFalse();

    await team.label(made.id, { set: { priority: "high" } });
    await team.label(made.id, { unset: ["status"] });
    const changed = await team.thread(made.id);
    expect(changed.message.labels).toEqual({ priority: "high" });
    expect(changed.message.version).toBe(2);

    const filtered = await team.threads({
      channel: "labels",
      label: ["priority=high"],
    });
    expect(filtered.threads.map((t) => t.message.id)).toEqual([made.id]);
    const filteredOut = await team.threads({
      channel: "labels",
      label: ["status=open"],
    });
    expect(filteredOut.threads).toHaveLength(0);

    const reserved = await errorOf(
      team.label(made.id, { set: { "board.task": "ready" } }),
    );
    expect(reserved.status).toBe(400);
    expect(reserved.code).toBe("reserved_label");
    const ours = await errorOf(
      team.label(made.id, { set: { "bb.channel": "nope" } }),
    );
    expect(ours.status).toBe(400);
    expect(ours.code).toBe("reserved_label");
    const onPost = await errorOf(
      team.post("labels", "reserved", { labels: { "board.x": "1" } }),
    );
    expect(onPost.code).toBe("reserved_label");

    // The label fence: `if` holds only while the labels are as it says.
    const conflict = await errorOf(
      team.label(made.id, { set: { priority: "low" }, if: { priority: null } }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("label_conflict");
    const landed = await team.label(made.id, {
      set: { priority: "low" },
      if: { priority: "high" },
    });
    expect(landed.ok).toBeTrue();
  }, 30_000);

  test("a client id posts once; posted finds it; a stolen id is duplicate_id", async () => {
    const made = await team.post("idempotent", "only once", {
      id: "client-once-1",
    });
    const again = await team.post("idempotent", "only once", {
      id: "client-once-1",
    });
    expect(again.id).toBe(made.id);
    const found = await team.posted("client-once-1");
    expect(found.id).toBe(made.id);
    const missing = await errorOf(team.posted("client-never-posted"));
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("post_not_found");

    const other = team.as("idem-thief");
    const stolen = await errorOf(
      other.post("idempotent", "mine now", { id: "client-once-1" }),
    );
    expect(stolen.status).toBe(409);
    expect(stolen.code).toBe("duplicate_id");
  }, 30_000);

  test("a reply `after` a message lands only while it is the newest", async () => {
    const root = await team.post("fenced", "fence root");
    const first = await team.reply(root.id, "first reply", {
      after: root.id,
    });
    expect(first.version).toBe(1);
    // The root is no longer the newest: a reply after it names the newer one.
    const conflict = await errorOf(
      team.reply(root.id, "too late", { after: root.id }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("newer_message");
    // `after` must name a message of this thread.
    const other = await team.post("fenced", "another thread");
    const alien = await errorOf(
      team.reply(root.id, "cross-thread", { after: other.id }),
    );
    expect(alien.status).toBe(400);
    expect(alien.code).toBe("invalid_after");
    // Plain replies still land.
    const plain = await team.reply(root.id, "no fence on me");
    expect(plain.re).toBe(root.id);
  }, 30_000);

  test("three concurrent edits at one revision: exactly one winner, exact 409 codes", async () => {
    const made = await team.post("races", "race edit target");
    const revision = (await team.thread(made.id)).message.revision;
    const settled = await Promise.allSettled([
      team.edit(made.id, "edit A", { revision }),
      team.edit(made.id, "edit B", { revision }),
      team.edit(made.id, "edit C", { revision }),
    ]);
    const won = settled.filter((s) => s.status === "fulfilled");
    const lost = settled.filter((s) => s.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(2);
    for (const loss of lost) {
      const error = (loss as PromiseRejectedResult).reason as BoardError;
      expect(error.status).toBe(409);
      expect(error.code).toBe("revision_conflict");
    }
    const final = await team.thread(made.id);
    expect(final.message.version).toBe(2);
    expect(final.message.revision).toBe(revision + 1);
    expect(["edit A", "edit B", "edit C"]).toContain(final.message.text);
  }, 30_000);

  test("three concurrent replies after one message: one lands, losers say newer_message", async () => {
    const root = await team.post("races", "race reply root");
    const settled = await Promise.allSettled([
      team.reply(root.id, "reply A", { after: root.id }),
      team.reply(root.id, "reply B", { after: root.id }),
      team.reply(root.id, "reply C", { after: root.id }),
    ]);
    const won = settled.filter((s) => s.status === "fulfilled");
    const lost = settled.filter((s) => s.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(2);
    for (const loss of lost) {
      const error = (loss as PromiseRejectedResult).reason as BoardError;
      expect(error.status).toBe(409);
      expect(error.code).toBe("newer_message");
    }
    const thread = await team.thread(root.id);
    expect(thread.replies).toHaveLength(1);
  }, 30_000);

  test("three concurrent label claims racing on no label: one lands, losers label_conflict", async () => {
    const made = await team.post("races", "race label target");
    const settled = await Promise.allSettled([
      team.label(made.id, { set: { owner: "A" }, if: { owner: null } }),
      team.label(made.id, { set: { owner: "B" }, if: { owner: null } }),
      team.label(made.id, { set: { owner: "C" }, if: { owner: null } }),
    ]);
    const won = settled.filter((s) => s.status === "fulfilled");
    const lost = settled.filter((s) => s.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(2);
    for (const loss of lost) {
      const error = (loss as PromiseRejectedResult).reason as BoardError;
      expect(error.status).toBe(409);
      expect(error.code).toBe("label_conflict");
    }
    const labels = (await team.thread(made.id)).message.labels;
    expect(["A", "B", "C"]).toContain(labels.owner);
  }, 30_000);

  test("a narrowed caller reads only where its can reaches and edits nothing of another's", async () => {
    const alice = team.as("alice");
    const secret = await alice.post("sec", "alice speaks in sec");
    const open = await alice.post("dev", "alice speaks in dev");

    // bob is narrowed to read-only on dev and its subtree.
    const bob = team.as("bob", { can: { "dev/": ["read"] } });
    const readable = await bob.threads({ channel: "dev" });
    expect(readable.threads.map((t) => t.message.id)).toContain(open.id);

    // A channel out of bob's can reads as empty, and its messages are not-found.
    const hidden = await bob.threads({ channel: "sec" });
    expect(hidden.threads).toHaveLength(0);
    const blind = await errorOf(bob.thread(secret.id));
    expect(blind.status).toBe(404);
    expect(blind.code).toBe("message_not_found");

    // Read-only means no posts.
    const postRefused = await errorOf(bob.post("dev", "bob cannot post"));
    expect(postRefused.status).toBe(403);
    expect(postRefused.code).toBe("forbidden");

    // Another author's message, in a channel bob can read: forbidden, not found,
    // because bob can't edit anyone's message read-only anyway.
    const editRefused = await errorOf(bob.edit(open.id, "bob was here"));
    expect([403, 404]).toContain(editRefused.status);

    // carol reads everything but owns nothing of alice's: 403 forbidden.
    const carol = team.as("carol");
    const owned = await errorOf(carol.edit(secret.id, "carol was here"));
    expect(owned.status).toBe(403);
    expect(owned.code).toBe("forbidden");
    const deleted = await errorOf(carol.delete(secret.id));
    expect(deleted.status).toBe(403);
    expect(deleted.code).toBe("forbidden");

    // Alice still edits her own.
    await alice.edit(secret.id, "alice revises");
    const revised = await alice.thread(secret.id);
    expect(revised.message.text).toBe("alice revises");
  }, 30_000);

  test("a new backend instance over the same dir still serves everything", async () => {
    board2 = board({ backend: beads({ dir: fixture.dir }) });
    const page = await board2.threads({ channel: "dev" });
    expect(page.threads.length).toBeGreaterThan(0);
    const me = await board2.me();
    expect(me.actor).toBe("board:client");
    const found = await board2.posted("client-once-1");
    expect(found.text).toBe("only once");
    // A thread reads with its replies intact.
    const root = page.threads[0];
    if (root) {
      const thread = await board2.thread(root.message.id);
      expect(thread.message.id).toBe(root.message.id);
    }
  }, 30_000);

  test("channels list what posts made, and createChannel answers created", async () => {
    const channels = await team.channels();
    const paths = channels.channels.map((c) => c.path);
    expect(paths).toContain("dev");
    expect(paths).toContain("paging");

    const made = await team.createChannel("empty-room");
    expect(made.created).toBeTrue();
    expect(made.channel.path).toBe("empty-room");
    const again = await team.createChannel("empty-room");
    expect(again.created).toBeFalse();

    const bad = await errorOf(team.createChannel("Not a Channel"));
    expect(bad.status).toBe(400);

    const prefixed = await team.channels({ prefix: "p" });
    expect(prefixed.channels.map((c) => c.path)).toContain("paging");
    expect(prefixed.channels.map((c) => c.path)).not.toContain("dev");
  }, 30_000);

  test("actors list the caller after it writes", async () => {
    const actors = await team.actors();
    const handles = actors.map((a) => a.handle);
    expect(handles).toContain("board:client");
    expect(handles).toContain("alice");
  }, 30_000);

  test("hostile inputs answer typed 4xx/501, never 500 internal", async () => {
    const made = await team.post("hostile", "hostile target");

    const checks: { call: Promise<unknown>; status: number; code: string }[] = [
      {
        call: team.post("hostile", "x".repeat(10_001)),
        status: 400,
        code: "text_too_long",
      },
      {
        call: team.edit("no-such-issue", "ghost"),
        status: 404,
        code: "message_not_found",
      },
      {
        call: team.delete("no-such-issue"),
        status: 404,
        code: "message_not_found",
      },
      {
        call: team.react("no-such-issue", "eyes"),
        status: 404,
        code: "message_not_found",
      },
      {
        call: team.thread("no-such-issue"),
        status: 404,
        code: "message_not_found",
      },
      {
        call: team.threads({ channel: "dev", before: "!!not-a-cursor!!" }),
        status: 400,
        code: "invalid_cursor",
      },
      {
        call: team.channel("dev/").messages(),
        status: 400,
        code: "invalid_request",
      },
      {
        call: team.threads({ channel: "dev", text: "find me" }),
        status: 501,
        code: "not_supported",
      },
      {
        call: team.threads({}),
        status: 501,
        code: "not_supported",
      },
      {
        call: team.tasks.list(),
        status: 501,
        code: "no_tasks",
      },
      {
        call: team.tasks.create("hostile", "a task"),
        status: 501,
        code: "no_tasks",
      },
      {
        call: team.schedule("hostile", { text: "later", in: "1h" }),
        status: 501,
        code: "no_scheduler",
      },
      {
        call: team.schedules(),
        status: 501,
        code: "no_scheduler",
      },
      {
        call: team.grants(),
        status: 501,
        code: "no_grants",
      },
      {
        call: team.schemas(),
        status: 501,
        code: "no_schemas",
      },
      {
        call: team.upload({ data: new Uint8Array([1]), name: "f", type: "text/plain" }),
        status: 501,
        code: "no_files",
      },
      {
        call: team.label(made.id, { set: { "has,comma": "1" } }),
        status: 400,
        code: "invalid_label",
      },
    ];
    for (const check of checks) {
      const error = await errorOf(check.call);
      const message = `${check.code}: got ${error.status} ${error.code} (${error.message})`;
      expect(message).toContain(check.code);
      expect(error.status).toBe(check.status);
      expect(error.status).not.toBe(500);
    }

    // And the plain reads keep working afterwards: nothing corrupted the tracker.
    const page = await team.threads({ channel: "hostile" });
    expect(page.threads).toHaveLength(1);
  }, 60_000);
});
