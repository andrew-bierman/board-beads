import { describe, expect, test } from "bun:test";
import type { MessageView } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import {
  createMetadataCodec,
  initialMessageMeta,
} from "../../model/metadata.ts";
import type { JsonValue } from "../../model/types.ts";
import {
  encodeTaskRecord,
  mvKeyOf,
  TASK_LABEL,
  type TaskRecord,
  type TaskState,
} from "../../tasks/record.ts";
import type { BoardStore } from "../threads.ts";
import { createTaskWriteOps } from "./context-writes.ts";
import { assertBatchAcyclic } from "./create-batch.ts";
import type { RouteIdentity, TaskEntry } from "./types.ts";

function makeEntry(
  id: string,
  state: TaskState,
  needs: string[],
  seq: number,
  channel = "eng",
): TaskEntry {
  const codec = createMetadataCodec({ namespace: "bb" });
  const meta = initialMessageMeta({ channel, thread: id });
  const encoded = codec.encodeMessage(meta);
  if (!encoded.ok) throw new Error("encode failed");
  const task: TaskRecord = {
    state,
    owner: "board:client",
    by: "board:client",
    for: null,
    assignedBy: {
      actor: "board:client",
      principal: "board:client",
      profile: null,
    },
    needs,
    needsBy:
      needs.length > 0
        ? { actor: "board:client", principal: "board:client", profile: null }
        : null,
    blocked: null,
    result: null,
    reason: null,
    seq,
  };
  return {
    row: {
      id,
      title: id,
      description: id,
      status: state === "completed" ? "closed" : "open",
      assignee: null,
      createdBy: "slug-1",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
      labels: [`bb.channel=${channel}`, "bb.root", `${TASK_LABEL}=${state}`],
      metadata: {
        ...encoded.value,
        "bb.seq": seq,
        "bb.task": encodeTaskRecord(task),
      },
      seq,
    },
    meta,
    task,
  };
}

function makeView(entry: TaskEntry): MessageView {
  return {
    id: entry.row.id,
    channel: entry.meta.channel,
    text: entry.row.description,
    re: null,
    replyTo: null,
    thread: entry.row.id,
    labels: {},
    reactions: {},
    by: { actor: "board:client", principal: "board:client", profile: null },
    noSync: false,
    origin: null,
    from: null,
    createdAt: entry.row.createdAt,
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    blocks: [],
    version: 1,
    revision: 1,
    task: {
      state: entry.task.state,
      owner: entry.task.owner,
      by: entry.task.by,
      for: entry.task.for,
      needs: [...entry.task.needs],
      blocked: null,
      result: null,
      reason: null,
      epoch: entry.meta.epoch,
      claim: null,
    },
  } as unknown as MessageView;
}

describe("tasks/create-batch assertBatchAcyclic", () => {
  test("accepts empty graphs, chains, and DAG diamonds", () => {
    expect(() => assertBatchAcyclic([], [])).not.toThrow();
    expect(() =>
      assertBatchAcyclic(
        [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }],
        [[], [0], [0], [1, 2]],
      ),
    ).not.toThrow();
  });

  test("rejects 2-cycles, 3-cycles, and cycles reachable from acyclic roots", () => {
    expect(() =>
      assertBatchAcyclic([{ key: "a" }, { key: "b" }], [[1], [0]]),
    ).toThrow(/a.*waits for itself/);

    expect(() =>
      assertBatchAcyclic(
        [{ key: "root" }, { key: "x" }, { key: "y" }, { key: "z" }],
        [[1], [2], [3], [1]],
      ),
    ).toThrow(/x.*waits for itself/);

    expect(() => assertBatchAcyclic([{}, {}], [[1], [0]])).toThrow(
      /task 1.*waits for itself/,
    );
  });
});

describe("tasks/context-writes waiter & claimNext hot paths", () => {
  test("settledView reuses stamped TaskEntry from readyWaiter without trailing taskEntryById", async () => {
    const codec = createMetadataCodec({ namespace: "bb" });
    const waiting = makeEntry("t-wait", "waiting", ["t-done"], 2);
    let current = waiting;
    let entryReads = 0;
    let seqCounter = 10;

    const store = {
      codec,
      systemActor: "sys",
      transport: { engine: "bd" as const },
      gate: {
        async run<T>(_k: string, fn: () => Promise<T>): Promise<T> {
          return fn();
        },
      },
      async nextSeq() {
        return ++seqCounter;
      },
      async run(args: readonly string[]) {
        if (args[0] === "update") {
          const metaIndex = args.indexOf("--metadata");
          const patch =
            metaIndex >= 0
              ? (JSON.parse(args[metaIndex + 1]!) as Record<string, JsonValue>)
              : {};
          const mergedMeta = {
            ...(current.row.metadata as Record<string, JsonValue>),
            ...patch,
          };
          const nextState =
            patch["bb.task"] !== undefined
              ? ((patch["bb.task"] as Record<string, JsonValue>)
                  .state as TaskState)
              : current.task.state;
          current = {
            ...current,
            row: {
              ...current.row,
              labels: current.row.labels.map((l) =>
                l.startsWith(`${TASK_LABEL}=`)
                  ? `${TASK_LABEL}=${nextState}`
                  : l,
              ),
              metadata: mergedMeta,
            },
            task: { ...current.task, state: nextState },
          };
          return {
            data: [
              {
                id: current.row.id,
                labels: current.row.labels,
                metadata: mergedMeta,
              },
            ],
          };
        }
        return { data: [] };
      },
    } as unknown as BoardStore;

    const ops = createTaskWriteOps({
      store,
      onTaskNews: undefined,
      ns: "bb",
      taskKey: "bb.task",
      timers: {
        size: 0,
        arm() {},
        cancel() {},
        stop() {},
      },
      isStopped: () => false,
      measuredTtlMs: () => null,
      startKeepAlive() {},
      stopKeepAlive() {},
      rowsOf: async () => [],
      taskEntryById: async () => {
        entryReads += 1;
        return current;
      },
      scanTaskEntries: async () => [current],
      entryOfRow: () => current,
      entryFromUpdatePayload: (data) => {
        const raw = Array.isArray(data) ? data[0] : data;
        const meta = (raw as { metadata?: Record<string, unknown> })?.metadata;
        return meta !== undefined && mvKeyOf("bb") in meta ? current : null;
      },
      viewOf: makeView,
      needsSatisfied: async () => true,
      claimable() {},
    });

    const settled = await ops.settledView(makeView(waiting));
    expect(settled.task?.state).toBe("ready");
    // Only 1 read inside readyWaiterEntry's gate; 0 trailing reads after stampMove!
    expect(entryReads).toBe(1);
  });

  test("claimNext updates readied waiters in-place without a second full scanTaskEntries", async () => {
    const codec = createMetadataCodec({ namespace: "bb" });
    const done = makeEntry("t-done", "completed", [], 1);
    const waiting = makeEntry("t-wait", "waiting", ["t-done"], 2);
    const entries = new Map<string, TaskEntry>([
      [done.row.id, done],
      [waiting.row.id, waiting],
    ]);
    let scans = 0;
    let seqCounter = 20;

    const store = {
      codec,
      systemActor: "sys",
      transport: { engine: "bd" as const },
      gate: {
        async run<T>(_k: string, fn: () => Promise<T>): Promise<T> {
          return fn();
        },
      },
      async nextSeq() {
        return ++seqCounter;
      },
      authorForSlug: () => null,
      async run(args: readonly string[]) {
        if (args[0] === "update") {
          const id = args[1]!;
          const existing = entries.get(id)!;
          const metaIndex = args.indexOf("--metadata");
          const patch =
            metaIndex >= 0
              ? (JSON.parse(args[metaIndex + 1]!) as Record<string, JsonValue>)
              : {};
          const mergedMeta = {
            ...(existing.row.metadata as Record<string, JsonValue>),
            ...patch,
          };
          const nextState =
            patch["bb.task"] !== undefined
              ? ((patch["bb.task"] as Record<string, JsonValue>)
                  .state as TaskState)
              : existing.task.state;
          const updated: TaskEntry = {
            ...existing,
            row: {
              ...existing.row,
              labels: existing.row.labels.map((l) =>
                l.startsWith(`${TASK_LABEL}=`)
                  ? `${TASK_LABEL}=${nextState}`
                  : l,
              ),
              metadata: mergedMeta,
            },
            task: { ...existing.task, state: nextState },
          };
          entries.set(id, updated);
          return {
            data: [
              {
                id: updated.row.id,
                labels: updated.row.labels,
                metadata: mergedMeta,
              },
            ],
          };
        }
        return { data: [] };
      },
    } as unknown as BoardStore;

    const ops = createTaskWriteOps({
      store,
      onTaskNews: undefined,
      ns: "bb",
      taskKey: "bb.task",
      timers: {
        size: 0,
        arm() {},
        cancel() {},
        stop() {},
      },
      isStopped: () => false,
      measuredTtlMs: () => null,
      startKeepAlive() {},
      stopKeepAlive() {},
      rowsOf: async () => [],
      taskEntryById: async (id) => entries.get(id) ?? null,
      scanTaskEntries: async () => {
        scans += 1;
        return [...entries.values()];
      },
      entryOfRow: (row) => entries.get(row.id) ?? null,
      entryFromUpdatePayload: (data) => {
        const raw = Array.isArray(data) ? data[0] : data;
        const id = (raw as { id?: string })?.id;
        return id !== undefined ? (entries.get(id) ?? null) : null;
      },
      viewOf: makeView,
      needsSatisfied: async (needs) =>
        needs.every((need) => entries.get(need)?.task.state === "completed"),
      claimable() {},
    });

    const identity: RouteIdentity = {
      actorId: "board:client",
      principalId: "board:client",
      profile: null,
      handle: "client",
      resolved: false,
      access: FULL_ACCESS,
      card: {
        actor: "board:client",
        principal: "board:client",
        profile: null,
        kind: "deployment",
        handle: "client",
        name: "client",
        avatar: null,
      },
      expiresAt: null,
    };

    const claimed = await ops.claimNext({
      identity,
      slug: "slug-1",
      channel: "eng",
      label: undefined,
      from: undefined,
      leaseSeconds: 60,
      token: "tok-1",
    });
    expect(claimed?.task.id).toBe("t-wait");
    expect(claimed?.task.task?.state).toBe("claimed");
    // Only 1 full scanTaskEntries() call — in-place replacement avoided the 2nd scan!
    expect(scans).toBe(1);
  });

  test("readyWaiters returns immediately without entering gates when no task waits on id", async () => {
    const codec = createMetadataCodec({ namespace: "bb" });
    const ready = makeEntry("t-ready", "ready", [], 1);
    let gateCalls = 0;
    const ops = createTaskWriteOps({
      store: {
        codec,
        systemActor: "sys",
        transport: { engine: "bd" as const },
        gate: {
          async run<T>(_k: string, fn: () => Promise<T>): Promise<T> {
            gateCalls += 1;
            return fn();
          },
        },
      } as unknown as BoardStore,
      onTaskNews: undefined,
      ns: "bb",
      taskKey: "bb.task",
      timers: { size: 0, arm() {}, cancel() {}, stop() {} },
      isStopped: () => false,
      measuredTtlMs: () => null,
      startKeepAlive() {},
      stopKeepAlive() {},
      rowsOf: async () => [],
      taskEntryById: async () => null,
      scanTaskEntries: async () => [ready],
      entryOfRow: () => null,
      entryFromUpdatePayload: () => null,
      viewOf: makeView,
      needsSatisfied: async () => true,
      claimable() {},
    });

    await ops.readyWaiters("t-other");
    expect(gateCalls).toBe(0);
  });
});
