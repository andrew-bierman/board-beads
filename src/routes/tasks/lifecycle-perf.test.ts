import { describe, expect, it } from "bun:test";
import type { Caller, MessageView } from "@vercel/board";
import type { TaskContext } from "./context.ts";
import { hashToken } from "./helpers.ts";
import { createTaskLifecycleRoutes } from "./lifecycle.ts";
import type { TaskEntry } from "./types.ts";

const CALLER: Caller = { self: "worker", origin: {} };
const SIGNAL = new AbortController().signal;

function makeEntry(
  overrides: {
    state?: TaskEntry["task"]["state"];
    needs?: string[];
    claim?: TaskEntry["meta"]["claim"];
    assignee?: string | null;
  } = {},
): TaskEntry {
  return {
    row: {
      id: "bd-1",
      title: "Task 1",
      description: "Body",
      status: "open",
      assignee: overrides.assignee ?? null,
      labels: ["board.channel=work", "board.task"],
      metadata: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      createdBy: "board:client:worker",
      seq: 1,
    },
    meta: {
      channel: "work",
      claim: overrides.claim ?? null,
    } as TaskEntry["meta"],
    task: {
      state: overrides.state ?? "ready",
      owner: "board:client:worker",
      by: "board:client:worker",
      for: null,
      needs: overrides.needs ?? [],
      assignedBy: null,
      needsBy: null,
      blocked: null,
      result: null,
      reason: null,
      seq: 1,
    },
  };
}

function makeStubView(id: string): MessageView {
  return { id } as unknown as MessageView;
}

function makeMockContext(
  opts: {
    entry?: TaskEntry;
    wake?: TaskContext["wake"];
    onClaimNext?: (input: Parameters<TaskContext["claimNext"]>[0]) => void;
    onEnsureAcyclic?: (added: readonly string[]) => void;
    onClearDeps?: (removed: readonly string[]) => void;
    onArm?: (id: string, epoch: number, untilMs: number) => void;
  } = {},
): {
  ctx: TaskContext;
  updates: Record<string, unknown>[];
  runs: string[][];
} {
  const entry = opts.entry ?? makeEntry();
  const updates: Record<string, unknown>[] = [];
  const runs: string[][] = [];

  const ctx = {
    store: {
      ensureReady: async () => undefined,
      mapIdentity: async () => "worker-slug",
      gate: {
        run: async <T>(_key: string, fn: () => Promise<T>) => fn(),
      },
      run: async (args: string[]) => {
        runs.push(args);
        return { stdout: "", stderr: "", code: 0 };
      },
      nextSeq: async () => 42,
      systemActor: "system",
    },
    wake: opts.wake ?? null,
    onTaskNews: undefined,
    attachments: undefined,
    ns: "board",
    taskKey: "board.task",
    timers: {
      arm: (id: string, epoch: number, untilMs: number) => {
        opts.onArm?.(id, epoch, untilMs);
      },
      cancel: () => undefined,
    },
    isStopped: () => false,
    measuredTtlMs: () => null,
    ensureTtlProbed: () => undefined,
    keepAliveTtl: () => undefined,
    startKeepAlive: () => undefined,
    stopKeepAlive: () => undefined,
    taskEntryById: async () => entry,
    channelOf: () => "work",
    viewOf: (e: TaskEntry) => makeStubView(e.row.id),
    updateTask: async (
      _id: string,
      _actor: string,
      patch: Record<string, unknown>,
    ) => {
      updates.push(patch);
    },
    clearDeps: async (_id: string, others: readonly string[]) => {
      opts.onClearDeps?.(others);
    },
    stampMove: async () => entry,
    ensureReadable: () => undefined,
    owns: () => undefined,
    resolveNeeds: async (
      _identity: unknown,
      refs: readonly string[] | undefined,
    ) => ({
      ids: [...new Set(refs ?? [])],
      completed: false,
    }),
    ensureAcyclic: async (
      _identity: unknown,
      _id: string,
      added: readonly string[],
    ) => {
      opts.onEnsureAcyclic?.(added);
    },
    settleState: async (needs: readonly string[]) =>
      needs.length > 0 ? "waiting" : "ready",
    claimNext: async (input: Parameters<TaskContext["claimNext"]>[0]) => {
      opts.onClaimNext?.(input);
      return null;
    },
    freshOrFallback: async () => entry,
    settledView: async (view: MessageView) => view,
  } as unknown as TaskContext;

  return { ctx, updates, runs };
}

describe("task lifecycle modular & hot-path regressions", () => {
  it("does not busy-spin claimReadyTask when poller is absent and honors AbortSignal", async () => {
    let scans = 0;
    const { ctx } = makeMockContext({
      wake: null,
      onClaimNext: () => {
        scans += 1;
      },
    });
    const routes = createTaskLifecycleRoutes(ctx);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 40);
    const start = Date.now();
    const result = await routes.claimReadyTask(
      CALLER,
      { channel: "work", wait: 5 },
      ac.signal,
    );
    clearTimeout(timer);
    const elapsed = Date.now() - start;

    expect(result).toEqual({ task: null });
    expect(scans).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("deduplicates `from` owner IDs while enforcing raw FROM_MAX limit", async () => {
    let receivedFrom: string[] | undefined;
    const { ctx } = makeMockContext({
      onClaimNext: (input) => {
        receivedFrom = input.from;
      },
    });
    const routes = createTaskLifecycleRoutes(ctx);

    await routes.claimReadyTask(
      CALLER,
      {
        channel: "work",
        from: ["org:alice", "org:bob", "org:alice", "org:bob"],
        wait: 0,
      },
      SIGNAL,
    );
    expect(receivedFrom).toEqual(["org:alice", "org:bob"]);

    const tooMany = Array.from({ length: 33 }, () => "org:alice");
    await expect(
      routes.claimReadyTask(
        CALLER,
        {
          channel: "work",
          from: tooMany,
          wait: 0,
        },
        SIGNAL,
      ),
    ).rejects.toThrow("at most 32 owners");
  });

  it("arms renewTask timer with exact integer timestamp matching returned until", async () => {
    const token = "secret-token";
    let armedUntilMs: number | null = null;
    const entry = makeEntry({
      state: "claimed",
      claim: {
        epoch: 3,
        token: hashToken(token),
        until: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const { ctx, updates } = makeMockContext({
      entry,
      onArm: (_id, _epoch, untilMs) => {
        armedUntilMs = untilMs;
      },
    });
    const routes = createTaskLifecycleRoutes(ctx);

    const out = await routes.renewTask(
      CALLER,
      {
        id: "bd-1",
        epoch: 3,
        token,
        lease: 120,
      },
      SIGNAL,
    );

    expect(armedUntilMs).not.toBeNull();
    expect(new Date(armedUntilMs ?? 0).toISOString()).toBe(out.until);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.["board.claim"]).toMatchObject({
      epoch: 3,
      until: out.until,
    });
  });

  it("diffs setTaskNeeds via Sets, skips writes on reordered identical sets, and skips empty clearDeps/ensureAcyclic", async () => {
    const acyclicCalls: string[][] = [];
    const clearCalls: string[][] = [];
    const entry = makeEntry({ state: "waiting", needs: ["bd-a", "bd-b"] });
    const { ctx, updates } = makeMockContext({
      entry,
      onEnsureAcyclic: (added) => acyclicCalls.push([...added]),
      onClearDeps: (removed) => clearCalls.push([...removed]),
    });
    const routes = createTaskLifecycleRoutes(ctx);

    // Reordered identical set: no-op
    await routes.setTaskNeeds(
      CALLER,
      {
        id: "bd-1",
        needs: ["bd-b", "bd-a"],
      },
      SIGNAL,
    );
    expect(updates).toHaveLength(0);
    expect(acyclicCalls).toHaveLength(0);
    expect(clearCalls).toHaveLength(0);

    // Pure removal: skips ensureAcyclic, clears only removed ID
    await routes.setTaskNeeds(
      CALLER,
      {
        id: "bd-1",
        needs: ["bd-a"],
      },
      SIGNAL,
    );
    expect(acyclicCalls).toHaveLength(0);
    expect(clearCalls).toEqual([["bd-b"]]);

    // Pure addition: passes only added ID to ensureAcyclic, skips clearDeps
    acyclicCalls.length = 0;
    clearCalls.length = 0;
    await routes.setTaskNeeds(
      CALLER,
      {
        id: "bd-1",
        needs: ["bd-a", "bd-b", "bd-c"],
      },
      SIGNAL,
    );
    expect(acyclicCalls).toEqual([["bd-c"]]);
    expect(clearCalls).toHaveLength(0);
  });

  it("skips clearDeps on reopenTask and cancelTask when a task has no dependencies", async () => {
    const clearCalls: string[][] = [];
    const failedEntry = makeEntry({ state: "failed", needs: [] });
    const { ctx: reopenCtx } = makeMockContext({
      entry: failedEntry,
      onClearDeps: (removed) => clearCalls.push([...removed]),
    });
    const reopenRoutes = createTaskLifecycleRoutes(reopenCtx);
    await reopenRoutes.reopenTask(CALLER, { id: "bd-1" }, SIGNAL);
    expect(clearCalls).toHaveLength(0);

    const readyEntry = makeEntry({ state: "ready", needs: [] });
    const { ctx: cancelCtx } = makeMockContext({
      entry: readyEntry,
      onClearDeps: (removed) => clearCalls.push([...removed]),
    });
    const cancelRoutes = createTaskLifecycleRoutes(cancelCtx);
    await cancelRoutes.cancelTask(
      CALLER,
      { id: "bd-1", reason: "no longer needed" },
      SIGNAL,
    );
    expect(clearCalls).toHaveLength(0);
  });
});
