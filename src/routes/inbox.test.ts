import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  board,
  BoardError,
  type Backend,
  type Board,
  type BoardBinding,
  type Caller,
} from "@vercel/board";
import { createPersistedStore, routeCallerOf } from "../state/persisted.ts";
import { beads } from "../backend.ts";
import { createInboxRoutes } from "./inbox.ts";
import { createBoardStore, threadsRoutes } from "./threads.ts";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";

describe("inbox routes (real bd)", () => {
  let fixture: BdFixture;
  let team: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    team = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
  }, 120_000);

  afterAll(() => {
    fixture?.close();
  });

  test("arrives on mention, auto-follows thread, tracks unreadFrom, and persists across restart", async () => {
    const reader = team.as("reader-a");
    const writer = team.as("writer-a");

    const root = await writer.post(
      "inbox-mention",
      `hey @[board:client:reader-a] take a look`,
    );
    const page1 = await reader.inbox.items({ limit: 50 });
    const item1 = page1.items.find((i) => i.thread === root.id);
    expect(item1).toBeDefined();
    expect(item1?.reasons).toEqual(["mention"]);
    expect(item1?.unread).toBe(1);
    expect(item1?.unreadFrom).toBe(root.id);
    expect(item1?.message).toBeNull();

    // Mention auto-followed the thread, so a follow-up reply arrives too.
    const followEntry = (await reader.inbox.follows()).follows.find(
      (f) => "thread" in f && f.thread === root.id,
    );
    expect(followEntry?.by).toBe("mentioned");

    const reply1 = await writer.reply(root.id, "first follow-up");
    const reply2 = await writer.reply(root.id, "second follow-up");
    const afterReplies = await reader.inbox.items({ limit: 50 });
    const item2 = afterReplies.items.find((i) => i.thread === root.id);
    expect(item2?.unread).toBe(3);
    expect(item2?.unreadFrom).toBe(root.id);
    expect(item2?.reasons).toEqual(["mention", "thread"]);

    // Partial read up to reply1 leaves reply2 unread.
    const partial = await reader.inbox.mark(reply1.id);
    expect(partial.unread).toBe(1);
    expect(partial.unreadFrom).toBe(reply2.id);

    // Full read on root clears unread; mark unread from reply1 restores it.
    const readAll = await reader.inbox.mark(root.id);
    expect(readAll.unread).toBe(0);
    expect(readAll.unreadFrom).toBeNull();

    const unreadAgain = await reader.inbox.mark(reply1.id, { unread: true });
    expect(unreadAgain.unread).toBe(2);
    expect(unreadAgain.unreadFrom).toBe(reply1.id);

    // A fresh backend instance over the same bd tracker reloads inbox + follows.
    const restarted = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
    const reader2 = restarted.as("reader-a");
    const persistedPage = await reader2.inbox.items({ limit: 50 });
    const persistedItem = persistedPage.items.find((i) => i.thread === root.id);
    expect(persistedItem?.unread).toBe(2);
    expect(persistedItem?.unreadFrom).toBe(reply1.id);
    expect(
      (await reader2.inbox.follows()).follows.some(
        (f) => "thread" in f && f.thread === root.id,
      ),
    ).toBeTrue();
  }, 120_000);

  test("supports channel/subtree follows, thread leave suppression, add/remove, snooze, and events", async () => {
    const reader = team.as("reader-b");
    const writer = team.as("writer-b");

    await reader.inbox.follow({ channel: "inbox-tree/" });
    const cursor0 = (await reader.inbox.items({ limit: 1 })).cursor;

    const root = await writer.post("inbox-tree/sub", "tree root");
    const arrived = await reader.inbox.poll({ after: cursor0 });
    expect(arrived.events).toHaveLength(1);
    expect(arrived.events[0]?.type).toBe("inbox.item");
    if (arrived.events[0]?.type === "inbox.item") {
      expect(arrived.events[0].change).toBe("arrived");
      expect(arrived.events[0].item.reasons).toEqual(["channel"]);
    }

    // Leaving the thread suppresses future replies even though the channel is followed.
    expect(await reader.inbox.unfollow({ thread: root.id })).toBeTrue();
    expect(await reader.inbox.unfollow({ thread: root.id })).toBeFalse();
    await reader.inbox.mark(root.id);
    await writer.reply(root.id, "should not arrive");
    const afterLeave = await reader.inbox.items({ limit: 50 });
    expect(afterLeave.items.find((i) => i.thread === root.id)?.unread).toBe(0);

    // Snooze hides item from active list and shows it in snoozed list; unsnoozing wakes it.
    const until = new Date(Date.now() + 60_000).toISOString();
    await reader.inbox.snooze(root.id, until);
    expect(
      (await reader.inbox.items({ limit: 50 })).items.some(
        (i) => i.thread === root.id,
      ),
    ).toBeFalse();
    expect(
      (await reader.inbox.items({ snoozed: true, limit: 50 })).items.some(
        (i) => i.thread === root.id,
      ),
    ).toBeTrue();

    const beforeWake = (await reader.inbox.items({ limit: 1 })).cursor;
    await reader.inbox.snooze(root.id, null);
    const woke = await reader.inbox.poll({ after: beforeWake });
    expect(
      woke.events.some(
        (e) =>
          e.type === "inbox.item" &&
          e.item.thread === root.id &&
          e.change === "woke",
      ),
    ).toBeTrue();

    // Adding a reply creates a standalone message item apart from the thread item.
    const standalone = await writer.reply(root.id, "bookmark me");
    const added = await reader.inbox.add(standalone.id);
    expect(added.thread).toBe(root.id);
    expect(added.message).toBe(standalone.id);
    expect(added.reasons).toEqual(["added"]);

    // Removing standalone item first, then falling back to the thread item, emits inbox.removed.
    const beforeRemove = (await reader.inbox.items({ limit: 1 })).cursor;
    expect(await reader.inbox.remove(standalone.id)).toBeTrue();
    const removedEvents = await reader.inbox.poll({ after: beforeRemove });
    expect(removedEvents.events).toHaveLength(1);
    expect(removedEvents.events[0]?.type).toBe("inbox.removed");
    if (removedEvents.events[0]?.type === "inbox.removed") {
      expect(removedEvents.events[0].message).toBe(standalone.id);
    }
    expect(await reader.inbox.remove(standalone.id)).toBeTrue();
    expect(await reader.inbox.remove(standalone.id)).toBeFalse();

    // Rejects unread + read together with 400.
    let bad: unknown;
    try {
      await reader.inbox.items({ unread: true, read: true });
    } catch (error) {
      bad = error;
    }
    expect(bad).toBeInstanceOf(BoardError);
    expect((bad as BoardError).status).toBe(400);
  }, 120_000);

  test("delivers task ready news into follower inboxes", async () => {
    const owner = team.as("task-owner");
    const watcher = team.as("task-watcher");

    const { task: dep } = await owner.tasks.create("inbox-tasks", {
      text: "dependency",
    });
    const { task: waiting } = await owner.tasks.create("inbox-tasks", {
      text: "main work",
      needs: [dep.id],
    });
    await watcher.inbox.follow({ thread: waiting.id });

    // Following before anything happens shouldn't place the item in the inbox yet.
    expect(
      (await watcher.inbox.items({ limit: 50 })).items.some(
        (i) => i.thread === waiting.id,
      ),
    ).toBeFalse();

    // Completing dep makes waiting ready -> reaches thread follower with unreadTask="ready".
    const held = await owner.tasks.claim(dep.id);
    expect(held).not.toBeNull();
    if (held !== null) {
      await held.complete();
    }

    const watcherReady = (await watcher.inbox.items({ limit: 50 })).items.find(
      (i) => i.thread === waiting.id,
    );
    expect(watcherReady?.unreadTask).toBe("ready");
    expect(watcherReady?.unread).toBe(0);
    expect(watcherReady?.reasons).toEqual(["thread"]);

    // Marking read clears unreadTask.
    const cleared = await watcher.inbox.mark(waiting.id);
    expect(cleared.unreadTask).toBeNull();
  }, 120_000);

  test("a mention nobody has read yet survives a restart", async () => {
    const root = await team
      .as("writer-r")
      .post("inbox-restart", "hey @[board:client:reader-r] before the restart");
    // No inbox is read here: the news is written on its own.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const until = Date.now() + 60_000;
    let found = false;
    while (!found && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const restarted = board({
        backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
      });
      const page = await restarted.as("reader-r").inbox.items({ limit: 50 });
      found = page.items.some((item) => item.thread === root.id);
    }
    expect(found).toBeTrue();
  }, 120_000);

  test("one full inbox never stops everyone's, and keeps its newest news", async () => {
    const own = await createBdFixture();
    try {
      const store = createBoardStore({ dir: own.dir, timeoutMs: 120_000 });
      const inbox = createInboxRoutes({ store });
      const caller = { self: "reader-full", origin: {} } as unknown as Caller;
      const reader = routeCallerOf(caller).actorId;
      const at = Date.now();
      for (let n = 1; n <= 600; n += 1) {
        inbox.onTaskNews({
          kind: "assigned",
          thread: `full-${n}`,
          channel: "inbox-full",
          for: reader,
          by: "someone",
          at: new Date(at + n * 1000).toISOString(),
          seq: n,
        });
      }
      const { follow } = await inbox.routes.follow(
        caller,
        { channel: "inbox-full" },
        new AbortController().signal,
      );
      expect(follow).toMatchObject({ channel: "inbox-full" });

      const [stored] = await createPersistedStore(store).list("reader_inbox");
      const items = Object.keys(stored?.data.items ?? {});
      expect(items).toContain("t:full-600");
      expect(items).not.toContain("t:full-1");
    } finally {
      own.close();
    }
  }, 120_000);

  test("an old events cursor still hears of every item that changed since", async () => {
    const store = createBoardStore({ dir: fixture.dir, timeoutMs: 120_000 });
    const inbox = createInboxRoutes({ store });
    const app = board({
      backend: {
        keeps: true,
        routes: [],
        ...threadsRoutes(store),
        ...inbox.routes,
        trust: {
          grants: async () => [
            {
              id: "bb-open",
              principals: [{ kind: "everyone" }],
              can: { "*": "all" },
            },
          ],
        },
        bind: (binding: BoardBinding) => store.bind(binding),
      } as unknown as Backend,
    });
    const owner = app.as("events-writer");
    const reader = app.as("events-reader");
    const quiet = await owner.post("inbox-events", "quiet");
    const busy = await owner.post("inbox-events", "busy");
    const start = (await reader.inbox.items({ limit: 1 })).cursor;
    // More changes to one item than the log keeps, after one to another.
    for (let n = 0; n <= 120; n += 1) {
      inbox.onTaskNews({
        kind: "assigned",
        thread: n === 0 ? quiet.id : busy.id,
        channel: "inbox-events",
        for: "board:client:events-reader",
        by: "board:client:events-writer",
        at: new Date().toISOString(),
        seq: 1000 + n,
      });
    }
    const page = await reader.inbox.poll({ after: start });
    const heard = page.events.flatMap((event) =>
      event.type === "inbox.item" ? [event.item.thread] : [],
    );
    expect(heard.sort()).toEqual([busy.id, quiet.id].sort());
    inbox.stop();
  }, 120_000);
});
