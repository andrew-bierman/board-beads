import { afterAll, describe, expect, test } from "bun:test";
import {
  board,
  BoardError,
  type Backend,
  type Board,
  type BoardBinding,
} from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { type BeadsBackend, beads } from "../backend.ts";
import { createScheduleRoutes, type ScheduleRoutes } from "./schedules.ts";
import { createBoardStore, threadsRoutes } from "./threads.ts";

/**
 * The schedule routes against the real entry path: a fixture tracker and the
 * whole beads() backend behind board(), whose in-process sender posts each
 * due send back through board() as the schedule's creator. Mounting twice
 * over one fixture dir is a restart: schedules live in bd issues.
 */

async function errorOf(promise: Promise<unknown>): Promise<BoardError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BoardError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with a protocol error");
}

/** Waits for `check` to answer something, a second at a time. */
async function eventually<T>(
  check: () => Promise<T | null>,
  timeoutMs = 90_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found !== null) return found;
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** Threads and schedules over the fixture, with a sender that never starts: a process that died. */
function quietMount(dir: string): { board: Board; schedules: ScheduleRoutes } {
  const store = createBoardStore({ dir, timeoutMs: 120_000 });
  const schedules = createScheduleRoutes({ store });
  const backend = {
    keeps: true,
    routes: [],
    ...threadsRoutes(store),
    ...schedules.routes,
    trust: {
      grants: async () => [
        {
          id: "bb-open",
          principals: [{ kind: "everyone" }],
          can: { "*": "all" },
        },
      ],
    },
    bind(binding: BoardBinding) {
      store.bind(binding);
    },
  } as unknown as Backend;
  return { board: board({ backend }), schedules };
}

describe("schedule routes (real bd, mounted through board())", () => {
  let fixture: BdFixture;
  let teamBackend: BeadsBackend | undefined;
  let team: Board;
  let root: string;

  afterAll(async () => {
    await teamBackend?.close();
    fixture?.close();
  });

  test("schedules a reply, lists it, keeps noSync, and cancels it once", async () => {
    fixture = await createBdFixture();
    teamBackend = beads({ dir: fixture.dir, timeoutMs: 120_000 });
    team = board({ backend: teamBackend });
    root = (await team.post("sched", "the thread")).id;
    const reply = (await team.reply(root, "a reply in it")).id;

    // Any message of the thread names it; the schedule keeps its root.
    const schedule = await team.schedule(
      { re: reply },
      { text: "later", noSync: true, in: "1d" },
    );
    expect(schedule.id).toMatch(/^s[1-9][0-9]*$/);
    expect(schedule).toMatchObject({
      re: root,
      channel: "sched",
      text: "later",
      noSync: true,
      state: "pending",
      sent: 0,
      every: null,
      by: { actor: "board:client" },
    });
    expect(Date.parse(schedule.next ?? "")).toBeGreaterThan(Date.now());

    const listed = await team.schedules({ re: root });
    expect(listed.find((one) => one.id === schedule.id)?.noSync).toBe(true);

    const first = await team.cancelSchedule(schedule.id);
    expect(first.canceled).toBe(true);
    expect(first.schedule.state).toBe("canceled");
    expect(first.schedule.canceled?.reason).toBe("canceled");
    expect(first.schedule.next).toBeNull();

    const twice = await team.cancelSchedule(schedule.id);
    expect(twice.canceled).toBe(false);

    // Pending reads drop it; `all` still has it.
    expect(
      (await team.schedules({ re: root })).some(
        (one) => one.id === schedule.id,
      ),
    ).toBe(false);
    expect(
      (await team.schedules({ re: root, all: true })).find(
        (one) => one.id === schedule.id,
      )?.state,
    ).toBe("canceled");
  }, 240_000);

  test("refuses timing Board's scheduler refuses, and unknown schedules", async () => {
    const often = await errorOf(
      team.schedule("sched", { text: "spam", every: "30s" }),
    );
    expect(often.status).toBe(400);
    const past = await errorOf(
      team.schedule("sched", {
        text: "too late",
        at: new Date(Date.now() - 10 * 60_000).toISOString(),
      }),
    );
    expect(past.status).toBe(400);
    const far = await errorOf(
      team.schedule("sched", { text: "far", in: "400d" }),
    );
    expect(far.status).toBe(400);
    const missing = await errorOf(team.cancelSchedule("s99999"));
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("schedule_not_found");
  }, 120_000);

  test("sends a due reply as its creator, then is done", async () => {
    const schedule = await team.schedule(
      { re: root },
      { text: "sent by the scheduler", in: "1s" },
    );
    const sent = await eventually(async () => {
      const all = await team.schedules({ re: root, all: true });
      const now = all.find((one) => one.id === schedule.id);
      return now?.state === "done" ? now : null;
    });
    expect(sent.sent).toBe(1);
    expect(sent.next).toBeNull();
    expect(sent.last).not.toBeNull();
    const thread = await team.thread(root);
    const posted = thread.replies.find((one) => one.id === sent.last);
    expect(posted?.text).toBe("sent by the scheduler");
    expect(posted?.by.actor).toBe("board:client");
    expect(posted?.schedule).toEqual({ id: schedule.id, n: 0 });
    // One send, once.
    expect(
      thread.replies.filter((one) => one.text === "sent by the scheduler"),
    ).toHaveLength(1);
  }, 240_000);

  test("a schedule whose thread is gone cancels itself at its send", async () => {
    const doomed = (await team.post("sched", "a thread to delete")).id;
    const schedule = await team.schedule(
      { re: doomed },
      { text: "never sent", in: "30s" },
    );
    await team.delete(doomed);
    const deletedAt = Date.now();
    // Deleted before its send is due.
    expect(Date.parse(schedule.next ?? "")).toBeGreaterThan(deletedAt);
    const ended = await eventually(async () => {
      const all = await team.schedules({ all: true });
      const now = all.find((one) => one.id === schedule.id);
      return now?.state === "canceled" ? now : null;
    });
    expect(ended.canceled?.reason).toBe("thread_deleted");
    expect(ended.sent).toBe(0);
  }, 240_000);

  test("a pending schedule survives a restart, and the next process sends it", async () => {
    // A process that schedules and dies before the send.
    const dead = quietMount(fixture.dir);
    const thread = (await dead.board.post("sched-restart", "before")).id;
    const schedule = await dead.board.schedule(
      { re: thread },
      { text: "after the restart", in: "1s" },
    );
    expect(
      (await dead.board.schedules({ re: thread })).map((one) => one.id),
    ).toContain(schedule.id);
    dead.schedules.stop();

    // The next process reads it back from the tracker, and sends it.
    // Its startup tick can fire an already-due schedule immediately, so check
    // `all: true` to confirm the restarted process sees it whether still
    // pending or already transitioned to done.
    const nextBackend = beads({ dir: fixture.dir, timeoutMs: 120_000 });
    const next = board({ backend: nextBackend });
    try {
      expect(
        (await next.schedules({ re: thread, all: true })).map((one) => one.id),
      ).toContain(schedule.id);
      const sent = await eventually(async () => {
        const all = await next.schedules({ re: thread, all: true });
        const now = all.find((one) => one.id === schedule.id);
        return now?.state === "done" ? now : null;
      });
      const read = await next.thread(thread);
      const posted = read.replies.find((one) => one.id === sent.last);
      expect(posted?.text).toBe("after the restart");
      expect(posted?.schedule).toEqual({ id: schedule.id, n: 0 });
    } finally {
      await nextBackend.close();
    }
  }, 300_000);

  test("refuses a label no send could carry, instead of failing every send", async () => {
    const error = await errorOf(
      team.schedule("sched-label", {
        text: "later",
        in: "1h",
        labels: { area: "a,b" },
      }),
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_label");
  }, 120_000);

  test("one schedule that doesn't decode hides only itself", async () => {
    const good = await team.schedule("sched-bad-row", {
      text: "good",
      in: "1h",
    });
    const bad = await team.schedule("sched-bad-row", { text: "bad", in: "1h" });
    const list = await fixture.run([
      "list",
      "--label",
      "bb.schedule",
      "--limit",
      "0",
      "--json",
    ]);
    const rows = JSON.parse(list.stdout) as unknown;
    const issues = (
      Array.isArray(rows)
        ? rows
        : ((rows as Record<string, unknown>).data ??
          (rows as Record<string, unknown>).issues)
    ) as { id: string; metadata: Record<string, Record<string, unknown>> }[];
    const row = issues.find(
      (one) => `s${String(one.metadata["bb.schedule"]?.n)}` === bad.id,
    );
    if (row === undefined) throw new Error("no issue for the schedule");
    const record = { ...row.metadata["bb.schedule"], first: 1e17 };
    const wrote = await fixture.run([
      "update",
      row.id,
      `--metadata=${JSON.stringify({ "bb.schedule": record })}`,
      "--json",
    ]);
    expect(wrote.code).toBe(0);
    const left = await team.schedules({ channel: "sched-bad-row" });
    expect(left.map((one) => one.id)).toEqual([good.id]);
  }, 120_000);

  test("beads().close() stops the schedule sender before a due send fires", async () => {
    await teamBackend?.close();
    const backend = beads({ dir: fixture.dir, timeoutMs: 120_000 });
    const app = board({ backend });
    try {
      const thread = (await app.post("sched-close", "before close")).id;
      const pending = await app.schedule(
        { re: thread },
        { text: "must not fire after close", in: "2s" },
      );
      await backend.close();
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const reader = quietMount(fixture.dir);
      try {
        const current = (
          await reader.board.schedules({ re: thread, all: true })
        ).find((one) => one.id === pending.id);
        expect(current?.state).toBe("pending");
        expect(current?.sent).toBe(0);
      } finally {
        reader.schedules.stop();
      }
    } finally {
      await backend.close();
    }
  }, 240_000);
});
