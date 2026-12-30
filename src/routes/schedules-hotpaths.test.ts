import { describe, expect, test } from "bun:test";
import type { SelfCaller } from "@vercel/board";
import { createMetadataCodec } from "../model/metadata.ts";
import { createScheduleRoutes } from "./schedules.ts";
import {
  decodeScheduleRecord,
  nextSend,
  scheduleNumber,
  type ScheduleRecord,
} from "./schedules/codec.ts";
import type { BoardStore, IssueRow } from "./threads.ts";

const signal = new AbortController().signal;
const CALLER: SelfCaller = { self: "alice", origin: {} };

function makeScheduleRecord(
  overrides: Partial<ScheduleRecord> = {},
): ScheduleRecord {
  const now = Date.now();
  return {
    n: 1,
    channel: "ops",
    re: null,
    labels: {},
    noSync: false,
    attachments: [],
    first: now + 60_000,
    every: null,
    until: null,
    times: null,
    sent: 0,
    next: now + 60_000,
    last: null,
    canceled: null,
    createdAt: new Date(now).toISOString(),
    by: { actor: "board:alice", principal: "board:alice", profile: null },
    author: { kind: "person", handle: "alice", name: "alice", avatar: null },
    as: { kind: "self", self: "alice", can: null, profile: null },
    ...overrides,
  };
}

function makeIssueRow(issueId: string, record: ScheduleRecord): IssueRow {
  return {
    issue: {
      id: issueId,
      title: `scheduled: item ${record.n}`,
      description: `body ${record.n}`,
      status: record.next === null ? "closed" : "open",
      created_at: record.createdAt,
      updated_at: record.createdAt,
      created_by: "board-beads",
      metadata: {
        "bb.v": 1,
        "bb.role": "schedule",
        "bb.schedule": record,
      },
    },
    labels: ["bb.schedule"],
    seq: 0,
    assignee: null,
  };
}

describe("schedule codec and route hot paths", () => {
  test("scheduleNumber and nextSend handle boundaries and skip missed slots", () => {
    expect(scheduleNumber("s12")).toBe(12);
    expect(scheduleNumber("ss42")).toBe(42);
    expect(scheduleNumber("7")).toBe(7);
    expect(scheduleNumber("s0")).toBeNull();
    expect(scheduleNumber("bad")).toBeNull();

    const rec = makeScheduleRecord({ every: 60_000, times: 5 });
    expect(decodeScheduleRecord(rec)).not.toBeNull();
    expect(decodeScheduleRecord({ ...rec, n: 0 })).toBeNull();
    expect(decodeScheduleRecord({ ...rec, channel: "" })).toBeNull();

    // Skips 3 missed 60s slots cleanly.
    const t0 = 1_700_000_000_000;
    expect(nextSend(rec, 0, t0, t0 + 185_000)).toBe(t0 + 240_000);
    // Stops once `times` is reached.
    expect(nextSend(rec, 4, t0, t0 + 1_000)).toBeNull();
    // Stops past `until`.
    expect(
      nextSend({ ...rec, until: t0 + 100_000 }, 0, t0, t0 + 120_000),
    ).toBeNull();
  });

  test("cancelSchedule short-circuits already-terminal schedules without a redundant gated reload", async () => {
    const codec = createMetadataCodec();
    const terminal = makeScheduleRecord({
      n: 3,
      next: null,
      canceled: {
        by: { actor: "board:alice", principal: "board:alice", profile: null },
        reason: "canceled",
      },
    });
    const row = makeIssueRow("bd-sched-3", terminal);

    let rowByIdCalls = 0;
    let rowsCalls = 0;
    let transportRunCalls = 0;
    const fakeStore = {
      codec,
      systemActor: "board-beads",
      ensureReady: async () => undefined,
      binding: () => null,
      gate: {
        run: async <T>(_key: string, fn: () => Promise<T>): Promise<T> => fn(),
      },
      rows: async () => {
        rowsCalls += 1;
        return [row];
      },
      rowById: async () => {
        rowByIdCalls += 1;
        return row;
      },
      entriesByIds: async () => new Map(),
      transport: {
        run: async () => {
          transportRunCalls += 1;
          return { data: {}, raw: "{}" };
        },
      },
    } as unknown as BoardStore;

    const { routes } = createScheduleRoutes({ store: fakeStore });

    // First cancel discovers via load(true) and short-circuits without invoking change()/rowById()/transport.run().
    const first = await routes.cancelSchedule(CALLER, { id: "s3" }, signal);
    expect(first.canceled).toBe(false);
    expect(first.schedule.state).toBe("canceled");
    expect(rowsCalls).toBe(1);
    expect(rowByIdCalls).toBe(0);
    expect(transportRunCalls).toBe(0);

    // Repeat cancel hits cached issueIdByNumber (1 direct rowById, still 0 gated reloads and 0 writes).
    const second = await routes.cancelSchedule(CALLER, { id: "s3" }, signal);
    expect(second.canceled).toBe(false);
    expect(rowsCalls).toBe(1);
    expect(rowByIdCalls).toBe(1);
    expect(transportRunCalls).toBe(0);
  });

  test("schedules() deduplicates reply root lookups and filters non-reply channels up front", async () => {
    const codec = createMetadataCodec();
    const s1 = makeIssueRow(
      "bd-s1",
      makeScheduleRecord({ n: 1, channel: "other", re: null }),
    );
    const s2 = makeIssueRow(
      "bd-s2",
      makeScheduleRecord({ n: 2, channel: "ops", re: "bd-root-1" }),
    );
    const s3 = makeIssueRow(
      "bd-s3",
      makeScheduleRecord({ n: 3, channel: "ops", re: "bd-root-1" }),
    );

    const requestedRootBatches: string[][] = [];
    const fakeStore = {
      codec,
      systemActor: "board-beads",
      ensureReady: async () => undefined,
      binding: () => null,
      rows: async () => [s1, s2, s3],
      entriesByIds: async (ids: readonly string[]) => {
        requestedRootBatches.push([...ids]);
        return new Map([
          ["bd-root-1", { meta: { channel: "ops", deleted: false } }],
        ]);
      },
    } as unknown as BoardStore;

    const { routes } = createScheduleRoutes({ store: fakeStore });
    const listed = await routes.schedules(CALLER, { channel: "ops" }, signal);
    expect(listed.schedules.map((s) => s.id)).toEqual(["s2", "s3"]);
    // Both reply schedules share bd-root-1 -> deduplicated into one unique id lookup!
    expect(requestedRootBatches).toEqual([["bd-root-1"]]);
  });
});
