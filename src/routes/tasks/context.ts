import { HttpError, type MessageView, type Protocol } from "@vercel/board";
import type { Permission } from "@vercel/board/access";
import { wholeList } from "../../bd/transport.ts";
import { createLabels } from "../../model/labels.ts";
import { actorParts, wroteAsAuthor } from "../../model/profiles.ts";
import type { JsonValue, LabelsApi, MessageMeta } from "../../model/types.ts";
import {
  createLeaseTimers,
  probeLeaseTtl,
  type LeaseTimers,
} from "../../tasks/leases.ts";
import {
  decodeTaskRecord,
  projectTaskView,
  TASK_LABEL,
  type TaskMove,
  type TaskRecord,
  type TaskState,
} from "../../tasks/record.ts";
import type { BoardStore } from "../threads.ts";
import { createTaskWriteOps } from "./context-writes.ts";
import {
  asRecord,
  assignedTo,
  badRequest,
  channelOf,
  conflict,
  decodeTaskRow,
  internalAt,
  invalidNeed,
  lapsed,
  newToken,
  taskClaimed,
  taskFinished,
  taskNotOwned,
  toIssueRow,
} from "./helpers.ts";
import {
  NEEDS_WALK_MAX,
  TASK_NEEDS_MAX,
  type BatchRecord,
  type RouteIdentity,
  type TaskClaim,
  type TaskEntry,
  type TaskNewsEvent,
  type TaskRoutesDeps,
  type TaskRow,
  type Wake,
} from "./types.ts";

interface KeepAlive {
  slug: string;
  untilMs: number;
  ttlMs: number;
  timer: NodeJS.Timeout | undefined;
}

const INVALID_LABEL_SHAPE = /^-|[,\p{Cc}]/u;

/** Shared task runtime state and bd/br read-write operations across task route modules. */
export interface TaskContext {
  readonly store: BoardStore;
  readonly wake: Wake | null;
  readonly onTaskNews: ((event: TaskNewsEvent) => void) | undefined;
  readonly attachments: TaskRoutesDeps["attachments"];
  readonly ns: string;
  readonly taskKey: string;
  readonly timers: LeaseTimers;
  readonly isStopped: () => boolean;
  readonly measuredTtlMs: () => number | null;
  ensureTtlProbed(): void;
  keepAliveTtl(id: string, epoch: number): number | undefined;
  startKeepAlive(
    id: string,
    epoch: number,
    slug: string,
    ttlMs: number,
    untilMs: number,
  ): void;
  stopKeepAlive(id: string, epoch: number): void;
  rowsOf(args: string[]): Promise<TaskRow[]>;
  taskRowById(id: string): Promise<TaskRow | null>;
  taskEntryById(id: string): Promise<TaskEntry | null>;
  scanTaskEntries(): Promise<TaskEntry[]>;
  taskEntriesByIds(ids: readonly string[]): Promise<(TaskEntry | null)[]>;
  entryOfRow(row: TaskRow): TaskEntry | null;
  channelOf(row: TaskRow): string;
  viewOf(entry: TaskEntry): MessageView;
  needsSatisfied(needs: readonly string[]): Promise<boolean>;
  updateTask(
    id: string,
    actor: string,
    patch: Record<string, JsonValue>,
    moves?: { add?: string[]; remove?: string[] },
  ): Promise<void>;
  writeTaskState(input: {
    id: string;
    actor: string;
    task: TaskRecord;
    claim?: MessageMeta["claim"] | null;
    epoch?: number;
    mv?: string;
    moves?: { add?: string[]; remove?: string[] };
  }): Promise<void>;
  clearDeps(
    id: string,
    others: readonly string[],
    actor: string,
  ): Promise<void>;
  stampMove(
    id: string,
    actor: string,
    move: TaskMove,
  ): Promise<TaskEntry | null>;
  expireClaim(entry: TaskEntry, holderSlug: string | null): Promise<TaskEntry>;
  ensureReadable(identity: RouteIdentity, entry: TaskEntry): void;
  claimWriteFailed(id: string, slug: string, error: unknown): Promise<unknown>;
  closeIssue(
    entry: TaskEntry,
    slug: string,
    reason: string | undefined,
  ): Promise<void>;
  owns(identity: RouteIdentity, entry: TaskEntry): void;
  claimable(entry: TaskEntry, identity: RouteIdentity, now: number): void;
  claimOne(input: {
    identity: RouteIdentity;
    slug: string;
    entry: TaskEntry;
    leaseSeconds: number | undefined;
    token: string;
    refusalsRace?: boolean;
  }): Promise<
    { ok: true; entry: TaskEntry; claim: TaskClaim } | { ok: false; race: true }
  >;
  resolveNeeds(
    identity: RouteIdentity,
    refs: readonly string[] | undefined,
    self: string | null,
  ): Promise<{ ids: string[]; completed: boolean }>;
  ensureAcyclic(
    identity: RouteIdentity,
    id: string,
    added: readonly string[],
  ): Promise<void>;
  settleState(needs: readonly string[], blocked: boolean): Promise<TaskState>;
  findOwnTaskWrite(
    identity: RouteIdentity,
    clientId: string,
  ): Promise<{ task: MessageView } | { conflict: true } | null>;
  guardLabels(input: Record<string, string> | undefined): void;
  readBatchRecord(id: string): Promise<BatchRecord | null>;
  saveBatchRecord(id: string, record: BatchRecord): Promise<void>;
  claimNext(input: {
    identity: RouteIdentity;
    slug: string;
    channel: string;
    label: Record<string, string> | undefined;
    from: string[] | undefined;
    leaseSeconds: number | undefined;
    token: string;
  }): Promise<{ task: MessageView; claim: TaskClaim } | null>;
  readyWaiters(id: string): Promise<void>;
  readyWaiter(id: string, byActor?: string): Promise<boolean>;
  settledView(view: MessageView): Promise<MessageView>;
  freshOrFallback(
    id: string,
    stamped: TaskEntry | null,
    errorMessage: string,
  ): Promise<TaskEntry>;
}

export function createTaskContext(deps: TaskRoutesDeps): TaskContext {
  const { store, onTaskNews, attachments } = deps;
  const wake: Wake | null = deps.poller ?? null;
  const codec = store.codec;
  const ns = codec.namespace;
  const labels: LabelsApi = createLabels({ namespace: ns });
  const taskKey = `${ns}.task`;
  const channelPrefix = `${ns}.channel=`;

  /** Set once the backend closes: nothing here writes on its own after that. */
  let stopped = false;

  let expireByTimerRef: ((id: string, epoch: number) => Promise<void>) | null =
    null;

  /** Board-side expiry timers, one per live claim. */
  const timers: LeaseTimers = createLeaseTimers((id, epoch) => {
    if (expireByTimerRef !== null) {
      void expireByTimerRef(id, epoch).catch(() => undefined);
    }
  });

  /** bd heartbeat keep-alives, at a third of the TTL each claim measured. */
  const keepAlives = new Map<string, KeepAlive>();

  function keepAliveKey(id: string, epoch: number): string {
    return `${id}:${epoch}`;
  }

  function keepAliveTtl(id: string, epoch: number): number | undefined {
    return keepAlives.get(keepAliveKey(id, epoch))?.ttlMs;
  }

  function stopKeepAlive(id: string, epoch: number): void {
    const alive = keepAlives.get(keepAliveKey(id, epoch));
    if (alive === undefined) return;
    if (alive.timer !== undefined) clearTimeout(alive.timer);
    keepAlives.delete(keepAliveKey(id, epoch));
  }

  /**
   * Keep bd's lease alive at a third of its observed TTL while the Board
   * lease outruns it. A heartbeat loss stops the chain quietly: the Board
   * fence still answers until its own end, and the claim's bd half lapses
   * on bd's clock — the documented weakness under out-of-band writers.
   */
  function startKeepAlive(
    id: string,
    epoch: number,
    slug: string,
    ttlMs: number,
    untilMs: number,
  ): void {
    stopKeepAlive(id, epoch);
    if (stopped) return;
    const alive: KeepAlive = { slug, untilMs, ttlMs, timer: undefined };
    keepAlives.set(keepAliveKey(id, epoch), alive);
    const beat = (): void => {
      if (Date.now() >= alive.untilMs - 1_000) {
        stopKeepAlive(id, epoch);
        return;
      }
      void store
        .run(["heartbeat", id, "--json"], alive.slug)
        .then(() => {
          if (keepAlives.get(keepAliveKey(id, epoch)) !== alive) return;
          alive.timer = setTimeout(beat, Math.max(250, alive.ttlMs / 3));
          alive.timer.unref?.();
        })
        .catch(() => {
          stopKeepAlive(id, epoch);
        });
    };
    alive.timer = setTimeout(beat, Math.max(250, alive.ttlMs / 3));
    alive.timer.unref?.();
  }

  // Claims stay as the tracker has them: the next claim expires a lapsed one.
  deps.registerStop?.(() => {
    stopped = true;
    timers.stop();
    for (const alive of keepAlives.values()) {
      if (alive.timer !== undefined) clearTimeout(alive.timer);
    }
    // A heartbeat in flight finds itself gone from here, and doesn't re-arm.
    keepAlives.clear();
  });

  /** The bd lease TTL this backend measures, probed at first use. */
  let measuredTtlMs: number | null = null;
  let ttlProbe: Promise<void> | null = null;
  function ensureTtlProbed(): void {
    if (ttlProbe === null) {
      ttlProbe = probeLeaseTtl({
        // The probe's throwaway issues never journal: their bare creates
        // would hold every feed read that walks over them (the journal
        // consumer pins an unclassifiable create), the same contract the
        // store's own probe runner keeps.
        run: (args) =>
          store.transport.run(args, { omitEnv: ["BD_EVENTS_JOURNAL"] }),
      })
        .then((result) => {
          if (result.ok) measuredTtlMs = result.value.ttlMs;
        })
        .catch(() => undefined);
    }
  }

  // -- reads ----------------------------------------------------------------

  async function rowsOf(args: string[]): Promise<TaskRow[]> {
    const result = await store.run([...wholeList(args), "--json"]);
    const raws = Array.isArray(result.data)
      ? result.data
      : result.data === undefined || result.data === null
        ? []
        : [result.data];
    const decoded: TaskRow[] = [];
    for (const raw of raws) {
      const row = decodeTaskRow(codec, raw);
      if (row !== null) decoded.push(row);
    }
    return decoded;
  }

  /** Decode one row into a task entry, or null (absent, foreign, corrupt). */
  function entryOfRow(row: TaskRow): TaskEntry | null {
    const decoded = codec.decode(row.metadata);
    if (!decoded.ok || decoded.value.role !== "message") return null;
    const blob = asRecord(row.metadata);
    const rawTask = blob === null ? undefined : blob[taskKey];
    const record = decodeTaskRecord(rawTask);
    if (!record.ok) return null;
    return { row, meta: decoded.value, task: record.value };
  }

  /** The raw row an id names, or null when absent (avoids duplicate list calls). */
  async function taskRowById(id: string): Promise<TaskRow | null> {
    const found = await rowsOf(["list", "--all", "--id", id]);
    for (const row of found) {
      // bd splits the flag on commas: only the row the whole id names counts.
      if (row.id === id) return row;
    }
    return null;
  }

  /** The entry an id names, or null when it isn't a readable task. */
  async function taskEntryById(id: string): Promise<TaskEntry | null> {
    const row = await taskRowById(id);
    return row === null ? null : entryOfRow(row);
  }

  /** Every task on the board, corrupt records skipped (typed degradation). */
  async function scanTaskEntries(): Promise<TaskEntry[]> {
    const found = await rowsOf([
      "list",
      "--all",
      "--has-metadata-key",
      taskKey,
    ]);
    const entries: TaskEntry[] = [];
    for (const row of found) {
      const entry = entryOfRow(row);
      if (entry !== null) entries.push(entry);
    }
    return entries;
  }

  /** The entries a set of ids names, in the ids' order; misses are null. */
  async function taskEntriesByIds(
    ids: readonly string[],
  ): Promise<(TaskEntry | null)[]> {
    if (ids.length === 0) return [];
    if (ids.length === 1) return [await taskEntryById(ids[0]!)];
    const found = await rowsOf([
      "list",
      "--all",
      "--id",
      [...new Set(ids)].join(","),
    ]);
    const byId = new Map<string, TaskEntry>();
    for (const row of found) {
      const entry = entryOfRow(row);
      if (entry !== null) byId.set(entry.row.id, entry);
    }
    return ids.map((id) => byId.get(id) ?? null);
  }

  /**
   * Extract a complete `TaskEntry` directly from a `bd update --json` answer
   * when the payload carries full labels (including `<ns>.channel=`) and
   * metadata, saving a trailing `taskEntryById` subprocess. Returns null when
   * the engine omits labels from `update --json` so callers fall back safely.
   */
  function entryFromUpdatePayload(data: unknown): TaskEntry | null {
    const raw = Array.isArray(data) ? data[0] : data;
    const row = decodeTaskRow(codec, raw);
    if (row === null) return null;
    if (!row.labels.some((label) => label.startsWith(channelPrefix))) {
      return null;
    }
    return entryOfRow(row);
  }

  async function freshOrFallback(
    id: string,
    stamped: TaskEntry | null,
    errorMessage: string,
  ): Promise<TaskEntry> {
    if (stamped !== null) return stamped;
    const fresh = await taskEntryById(id);
    if (fresh === null) throw internalAt(errorMessage);
    return fresh;
  }

  // -- views & guards -------------------------------------------------------

  function actorForSlug(slug: string | null): string {
    if (slug === null) return "";
    return store.authorForSlug(slug)?.by.actor ?? slug;
  }

  /** The message view of a task's root, with the task attached. */
  function viewOf(entry: TaskEntry): MessageView {
    const view = store.view({ row: toIssueRow(entry.row), meta: entry.meta });
    if (!view.ok) {
      throw internalAt(
        `the task at ${entry.row.id} stopped reading back as a message`,
      );
    }
    const task = projectTaskView(
      entry.meta,
      entry.task,
      actorForSlug(entry.row.assignee) || null,
    );
    if (task !== null) view.value.task = task;
    return view.value;
  }

  /** Whether every task a record waits for has completed. */
  async function needsSatisfied(needs: readonly string[]): Promise<boolean> {
    if (needs.length === 0) return true;
    const found = await taskEntriesByIds(needs);
    return found.every((entry) => entry?.task.state === "completed");
  }

  function ensureReadable(identity: RouteIdentity, entry: TaskEntry): void {
    if (identity.access.readable(channelOf(ns, entry.row))) return;
    throw new HttpError(
      404,
      "message_not_found",
      `message not found: ${entry.row.id}`,
    );
  }

  function owns(identity: RouteIdentity, entry: TaskEntry): void {
    const channel = channelOf(ns, entry.row);
    ensureReadable(identity, entry);
    if (
      identity.resolved &&
      identity.access.can("manage" as Permission, channel)
    ) {
      return;
    }
    const taskParts = actorParts(entry.task.by);
    const madeIt = wroteAsAuthor(
      {
        actor: entry.task.by,
        principal: entry.task.owner,
        profile: taskParts.profile,
      },
      identity,
    );
    const mayWrite =
      identity.access.can("post", channel) ||
      identity.access.can("label", channel);
    if (madeIt && mayWrite) return;
    throw taskNotOwned(entry.row.id, channel);
  }

  function claimable(
    entry: TaskEntry,
    identity: RouteIdentity,
    now: number,
  ): void {
    const id = entry.row.id;
    if (entry.task.state === "waiting") {
      throw conflict(
        "task_waiting",
        `${id} waits for ${entry.task.needs.map((need) => JSON.stringify(need)).join(", ") || "nothing"}`,
      );
    }
    if (entry.task.state === "blocked") {
      throw conflict(
        "task_blocked",
        `${id} is held for a person: ${entry.task.blocked?.reason ?? "no reason given"}`,
      );
    }
    if (
      entry.task.state === "completed" ||
      entry.task.state === "failed" ||
      entry.task.state === "canceled"
    ) {
      throw taskFinished(id, entry.task.state);
    }
    if (entry.row.status === "closed" && entry.task.state === "ready") {
      throw taskFinished(id, "closed");
    }
    if (entry.task.for !== null && !assignedTo(entry.task, identity)) {
      throw conflict("task_assigned", `${id} is assigned to ${entry.task.for}`);
    }
    if (entry.task.state === "claimed" && !lapsed(entry, now)) {
      throw taskClaimed(id, entry.meta.claim?.until ?? null);
    }
  }

  async function resolveNeeds(
    identity: RouteIdentity,
    refs: readonly string[] | undefined,
    self: string | null,
  ): Promise<{ ids: string[]; completed: boolean }> {
    if ((refs?.length ?? 0) > TASK_NEEDS_MAX) {
      throw badRequest(
        `needs: a task waits for at most ${TASK_NEEDS_MAX} tasks`,
        "invalid_needs",
      );
    }
    const named = new Map<string, string>();
    for (const value of refs ?? []) {
      if (typeof value !== "string" || value === "" || value.length > 200) {
        throw invalidNeed(String(value), "isn't a task");
      }
      if (self !== null && value === self) {
        throw invalidNeed(
          value,
          "is the task itself: it can't wait for itself",
        );
      }
      named.set(value, value);
    }
    if (named.size === 0) return { ids: [], completed: true };
    const found = await taskEntriesByIds([...named.keys()]);
    const byId = new Map<string, TaskEntry>();
    for (const one of found) {
      if (one !== null) byId.set(one.row.id, one);
    }
    for (const [id, ref] of named) {
      const entry = byId.get(id) ?? null;
      if (
        entry === null ||
        !identity.access.readable(channelOf(ns, entry.row))
      ) {
        throw invalidNeed(ref, "isn't a task");
      }
      if (entry.task.state === "canceled") {
        throw invalidNeed(ref, "was canceled: it can never complete");
      }
    }
    const ids = [...named.keys()];
    const completed = found.every(
      (entry) => entry !== null && entry.task.state === "completed",
    );
    return { ids, completed };
  }

  async function ensureAcyclic(
    identity: RouteIdentity,
    id: string,
    added: readonly string[],
  ): Promise<void> {
    const from = new Map<string, string>(added.map((need) => [need, need]));
    let level = [...added];
    while (level.length > 0) {
      const found = await taskEntriesByIds(level);
      const next: string[] = [];
      for (const entry of found) {
        if (entry === null) continue;
        if (
          entry.task.state === "completed" &&
          identity.access.readable(channelOf(ns, entry.row))
        ) {
          continue;
        }
        for (const need of entry.task.needs) {
          if (need === id) {
            throw invalidNeed(
              from.get(entry.row.id) ?? entry.row.id,
              `waits for ${JSON.stringify(id)} already: they would wait for each other`,
            );
          }
          if (from.has(need)) continue;
          from.set(need, from.get(entry.row.id) ?? entry.row.id);
          next.push(need);
        }
      }
      if (from.size > NEEDS_WALK_MAX) {
        throw invalidNeed(
          added[0] ?? "",
          `has more than ${NEEDS_WALK_MAX} tasks behind it and the others: too many to check that none waits for ${JSON.stringify(id)}`,
        );
      }
      level = next;
    }
  }

  async function settleState(
    needs: readonly string[],
    blocked: boolean,
  ): Promise<TaskState> {
    if (blocked) return "blocked";
    return (await needsSatisfied(needs)) ? "ready" : "waiting";
  }

  /**
   * Look up a prior write under `clientId`: returns `{ task }` when it is
   * this caller's own task, `{ conflict: true }` when another caller or a
   * plain message owns the id, and `null` when unused. (Decodes returned
   * rows directly in memory instead of spawning `entryById` per matching row).
   */
  async function findOwnTaskWrite(
    identity: RouteIdentity,
    clientId: string,
  ): Promise<{ task: MessageView } | { conflict: true } | null> {
    const found = await store.rows([
      "list",
      "--all",
      "--has-metadata-key",
      `${ns}.client`,
    ]);
    for (const row of found) {
      const decoded = codec.decode(row.issue.metadata);
      if (
        !decoded.ok ||
        decoded.value.role !== "message" ||
        decoded.value.client !== clientId
      ) {
        continue;
      }
      const taskRow = decodeTaskRow(codec, row.issue);
      const entry = taskRow === null ? null : entryOfRow(taskRow);
      if (entry === null) return { conflict: true };
      const author = store.authorForSlug(entry.row.createdBy)?.by;
      if (author === undefined || !wroteAsAuthor(author, identity)) {
        return { conflict: true };
      }
      return { task: viewOf(entry) };
    }
    return null;
  }

  function guardLabels(input: Record<string, string> | undefined): void {
    if (input === undefined) return;
    const checked = labels.guardCallerLabels(input);
    if (!checked.ok) {
      throw badRequest(
        checked.error.code === "reserved_label"
          ? `${checked.error.label} is a reserved label`
          : `${JSON.stringify(checked.error.label)} isn't a valid label`,
        checked.error.code,
      );
    }
    for (const name in input) {
      if (!Object.hasOwn(input, name)) continue;
      const value = input[name]!;
      const encoded = value === "" ? name : `${name}=${value}`;
      if (name === "__proto__" || INVALID_LABEL_SHAPE.test(encoded)) {
        throw badRequest(
          `${JSON.stringify(encoded)} isn't a label this board can store`,
          "invalid_label",
        );
      }
    }
  }

  const writes = createTaskWriteOps({
    store,
    onTaskNews,
    ns,
    taskKey,
    timers,
    isStopped: () => stopped,
    measuredTtlMs: () => measuredTtlMs,
    startKeepAlive,
    stopKeepAlive,
    rowsOf,
    taskEntryById,
    scanTaskEntries,
    entryOfRow,
    entryFromUpdatePayload,
    viewOf,
    needsSatisfied,
    claimable,
  });
  expireByTimerRef = writes.expireByTimer;

  return {
    store,
    wake,
    onTaskNews,
    attachments,
    ns,
    taskKey,
    timers,
    isStopped: () => stopped,
    measuredTtlMs: () => measuredTtlMs,
    ensureTtlProbed,
    keepAliveTtl,
    startKeepAlive,
    stopKeepAlive,
    rowsOf,
    taskRowById,
    taskEntryById,
    scanTaskEntries,
    taskEntriesByIds,
    entryOfRow,
    channelOf: (row) => channelOf(ns, row),
    viewOf,
    needsSatisfied,
    updateTask: writes.updateTask,
    writeTaskState: writes.writeTaskState,
    clearDeps: writes.clearDeps,
    stampMove: writes.stampMove,
    expireClaim: writes.expireClaim,
    ensureReadable,
    claimWriteFailed: writes.claimWriteFailed,
    closeIssue: writes.closeIssue,
    owns,
    claimable,
    claimOne: writes.claimOne,
    resolveNeeds,
    ensureAcyclic,
    settleState,
    findOwnTaskWrite,
    guardLabels,
    readBatchRecord: writes.readBatchRecord,
    saveBatchRecord: writes.saveBatchRecord,
    claimNext: writes.claimNext,
    readyWaiters: writes.readyWaiters,
    readyWaiter: writes.readyWaiter,
    settledView: writes.settledView,
    freshOrFallback,
  };
}

export type TaskListOutput = Protocol["tasks"]["output"];
export type TaskSummary = TaskListOutput["tasks"][number];
export { TASK_LABEL, newToken };
