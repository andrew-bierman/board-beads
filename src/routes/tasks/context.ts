import { HttpError, type MessageView, type Protocol } from "@vercel/board";
import type { Permission } from "@vercel/board/access";
import { wholeList, type BdResult } from "../../bd/transport.ts";
import { createLabels } from "../../model/labels.ts";
import { METADATA_BYTE_LIMIT } from "../../model/metadata.ts";
import { actorParts, wroteAsAuthor } from "../../model/profiles.ts";
import type { JsonValue, LabelsApi, MessageMeta } from "../../model/types.ts";
import {
  createLeaseTimers,
  probeLeaseTtl,
  ttlFromIssuePayload,
  type LeaseTimers,
} from "../../tasks/leases.ts";
import {
  decodeTaskRecord,
  encodeTaskRecord,
  movePatch,
  mvKeyOf,
  newMoveNonce,
  projectTaskView,
  readMove,
  readMv,
  TASK_LABEL,
  type TaskMove,
  type TaskRecord,
  type TaskState,
} from "../../tasks/record.ts";
import type { BoardStore } from "../threads.ts";
import {
  asRecord,
  assignedTo,
  badRequest,
  channelOf,
  claimLost,
  conflict,
  decodeTaskRow,
  hashToken,
  internalAt,
  invalidNeed,
  isClaimRefusal,
  labelsMatch,
  lapsed,
  leaseMs,
  newToken,
  notATask,
  stateMoves,
  stateNow,
  taskClaimed,
  taskFinished,
  taskNotOwned,
  toIssueRow,
  trackerFrozen,
} from "./helpers.ts";
import {
  NEEDS_WALK_MAX,
  STAMP_ATTEMPTS,
  STAMP_RETRY_BACKOFF_MS,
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
  const batchKeyOf = (id: string): string => `${ns}.batch.${id}`;
  const channelPrefix = `${ns}.channel=`;

  /** Set once the backend closes: nothing here writes on its own after that. */
  let stopped = false;

  /** Board-side expiry timers, one per live claim. */
  const timers: LeaseTimers = createLeaseTimers((id, epoch) => {
    void expireByTimer(id, epoch).catch(() => undefined);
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

  // -- views ----------------------------------------------------------------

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

  // -- writes ---------------------------------------------------------------

  /** One bd update carrying a metadata patch and label moves together. */
  async function updateTask(
    id: string,
    actor: string,
    patch: Record<string, JsonValue>,
    moves?: { add?: string[]; remove?: string[] },
  ): Promise<void> {
    const bytes = Buffer.byteLength(JSON.stringify(patch), "utf8");
    if (bytes > METADATA_BYTE_LIMIT) {
      throw badRequest(
        `the task's metadata is too large to store (${bytes} > ${METADATA_BYTE_LIMIT} bytes)`,
        "metadata_too_large",
      );
    }
    const args = ["update", id, "--metadata", JSON.stringify(patch)];
    for (const label of moves?.add ?? []) args.push("--add-label", label);
    for (const label of moves?.remove ?? []) args.push("--remove-label", label);
    args.push("--json");
    await store.run(args, actor);
  }

  async function writeTaskState(input: {
    id: string;
    actor: string;
    task: TaskRecord;
    claim?: MessageMeta["claim"] | null;
    epoch?: number;
    mv?: string;
    moves?: { add?: string[]; remove?: string[] };
  }): Promise<void> {
    const patch: Record<string, JsonValue> = {
      [taskKey]: encodeTaskRecord(input.task),
    };
    if (input.claim !== undefined) patch[`${ns}.claim`] = input.claim;
    if (input.mv !== undefined) patch[mvKeyOf(ns)] = input.mv;
    if (input.epoch !== undefined) patch[`${ns}.epoch`] = input.epoch;
    await updateTask(input.id, input.actor, patch, input.moves);
  }

  async function clearDeps(
    id: string,
    others: readonly string[],
    actor: string,
  ): Promise<void> {
    if (others.length === 0) return;
    // On bd, batch multiple dep removals into one transaction; fall back
    // individually on failure so a missing edge never blocks clearing the rest.
    if (others.length > 1 && store.transport.engine === "bd") {
      try {
        await store.transport.batch(
          others.map((to) => ({ op: "dep-remove" as const, from: id, to })),
          { extraEnv: { BEADS_ACTOR: actor } },
        );
        return;
      } catch {
        // Fall back to best-effort per-edge removal.
      }
    }
    for (const other of others) {
      await store
        .run(["dep", "remove", id, other, "--json"], actor)
        .catch(() => undefined);
    }
  }

  /**
   * Stamp a write's move in a trailing bd write of its own. Returns the
   * decoded updated `TaskEntry` when the update response carries complete
   * labels and metadata, allowing callers to skip a trailing `taskEntryById`.
   */
  async function stampMove(
    id: string,
    actor: string,
    move: TaskMove,
  ): Promise<TaskEntry | null> {
    let nonce = move.n;
    let lastWord = "the stamp write never answered";
    for (let attempt = 0; attempt < STAMP_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, STAMP_RETRY_BACKOFF_MS * attempt),
        );
      }
      const wearing: TaskMove = { n: nonce, events: move.events };
      const patch = JSON.stringify({
        ...movePatch(codec, wearing),
        [mvKeyOf(ns)]: nonce,
      });
      let answered: BdResult | null = null;
      try {
        answered = await store.run(
          ["update", id, "--metadata", patch, "--json"],
          actor,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === "BdFrozenError" ||
            error.name === "BdClaimRaceError" ||
            error.name === "BdLostGuardError" ||
            error.name === "BdNotHolderError")
        ) {
          throw error;
        }
        lastWord = error instanceof Error ? error.message : String(error);
        continue;
      }
      const blob = asRecord(
        (() => {
          const row = Array.isArray(answered.data)
            ? asRecord(answered.data[0])
            : asRecord(answered.data);
          const metadata = row?.metadata;
          if (typeof metadata === "string" && metadata !== "") {
            try {
              return JSON.parse(metadata) as unknown;
            } catch {
              return undefined;
            }
          }
          return metadata;
        })(),
      );
      const stamped = blob === null ? null : readMove(codec, blob);
      if (
        stamped !== null &&
        stamped.n === nonce &&
        readMv(codec, blob) === nonce
      ) {
        return entryFromUpdatePayload(answered.data);
      }
      if (stamped === null) {
        const found = await rowsOf(["list", "--all", "--id", id]);
        const blobNow = asRecord(found[0]?.metadata);
        const now = blobNow === null ? null : readMove(codec, blobNow);
        if (
          now !== null &&
          now.n === nonce &&
          readMv(codec, blobNow) === nonce
        ) {
          return found[0] !== undefined ? entryOfRow(found[0]) : null;
        }
        lastWord = "the stamped write's answer did not read back";
        continue;
      }
      lastWord = `the stamp landed unpaired (mv ${JSON.stringify(readMv(codec, blob))} beside move ${JSON.stringify(stamped.n)})`;
      nonce = newMoveNonce();
    }
    throw new HttpError(
      503,
      "move_not_stamped",
      `the task write on ${id} landed, but its move (${JSON.stringify(move.events.map((entry) => entry.type))}) could not be stamped after ${STAMP_ATTEMPTS} attempts, so the feed will not carry it: ${lastWord}`,
    );
  }

  /**
   * Flip a lapsed claim: the task says ready (or waiting, behind needs), its
   * label follows, and bd's half of the claim is released by its guarded
   * unclaim. The journal rows the flip writes are the task.expired emission.
   */
  async function expireClaim(
    entry: TaskEntry,
    holderSlug: string | null,
  ): Promise<TaskEntry> {
    const id = entry.row.id;
    const epoch = entry.meta.claim?.epoch ?? 0;
    const satisfied = await needsSatisfied(entry.task.needs);
    const state: TaskState = satisfied ? "ready" : "waiting";
    if (entry.row.status === "closed") {
      await store.run(
        ["update", id, "--status", "open", "--json"],
        store.systemActor,
      );
    }
    if (holderSlug !== null) {
      await store
        .run(["unclaim", id, "--if-assignee", holderSlug, "--json"], holderSlug)
        .catch(() => undefined);
    }
    const move: TaskMove = {
      n: newMoveNonce(),
      events: [{ type: "task.expired", state, from: "claimed" }],
    };
    await writeTaskState({
      id,
      actor: store.systemActor,
      task: { ...entry.task, state },
      claim: null,
      epoch: entry.meta.epoch,
      mv: move.n,
      moves: stateMoves(entry.row, state),
    });
    const stamped = await stampMove(id, store.systemActor, move);
    timers.cancel(id, epoch);
    stopKeepAlive(id, epoch);
    return stamped ?? (await taskEntryById(id)) ?? entry;
  }

  /** The timer's arm: flip a claim that is still lapsed at its end. */
  async function expireByTimer(id: string, epoch: number): Promise<void> {
    await store.gate.run(`issue:${id}`, async () => {
      // A write in flight at the close can still arm a timer after it.
      if (stopped) return;
      const entry = await taskEntryById(id);
      // The close may have come during the read.
      if (entry === null || stopped) return;
      const claim = entry.meta.claim;
      if (
        entry.task.state !== "claimed" ||
        claim === null ||
        claim.epoch !== epoch
      ) {
        return;
      }
      if (!lapsed(entry, Date.now())) {
        timers.arm(id, epoch, Date.parse(claim.until));
        return;
      }
      await expireClaim(entry, entry.row.assignee);
    });
  }

  function ensureReadable(identity: RouteIdentity, entry: TaskEntry): void {
    if (identity.access.readable(channelOf(ns, entry.row))) return;
    throw new HttpError(
      404,
      "message_not_found",
      `message not found: ${entry.row.id}`,
    );
  }

  async function claimWriteFailed(
    id: string,
    slug: string,
    error: unknown,
  ): Promise<unknown> {
    if (error instanceof Error && error.name === "BdFrozenError") {
      return trackerFrozen(error);
    }
    if (isClaimRefusal(error)) return claimLost(id);
    const now = await taskEntryById(id).catch(() => null);
    if (now !== null && now.row.assignee !== slug) return claimLost(id);
    return error;
  }

  async function closeIssue(
    entry: TaskEntry,
    slug: string,
    reason: string | undefined,
  ): Promise<void> {
    if (entry.row.status === "closed") return;
    const id = entry.row.id;
    await clearDeps(id, entry.task.needs, slug);
    const args = ["close", id, "--json"];
    if (reason !== undefined) args.push("--reason", reason);
    try {
      await store.run(args, slug);
    } catch (error) {
      throw await claimWriteFailed(id, slug, error);
    }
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

  /**
   * One claim of one task: expires any lapsed lease and claims under one
   * issue gate (eliminating redundant re-reads and closing the expiry/claim
   * race window).
   */
  async function claimOne(input: {
    identity: RouteIdentity;
    slug: string;
    entry: TaskEntry;
    leaseSeconds: number | undefined;
    token: string;
    refusalsRace?: boolean;
  }): Promise<
    { ok: true; entry: TaskEntry; claim: TaskClaim } | { ok: false; race: true }
  > {
    const { identity, slug } = input;
    const id = input.entry.row.id;
    try {
      return await store.gate.run(`issue:${id}`, async () => {
        let fresh = await taskEntryById(id);
        if (fresh === null) throw notATask(id);
        if (fresh.task.state === "claimed" && lapsed(fresh, Date.now())) {
          fresh = await expireClaim(fresh, fresh.row.assignee);
        }
        claimable(fresh, identity, Date.now());

        const stranded = fresh.row.assignee;
        if (stranded !== null && stranded !== slug) {
          if (store.authorForSlug(stranded) === null) {
            throw taskClaimed(id, null);
          }
          await store.run(
            ["unclaim", id, "--if-assignee", stranded, "--json"],
            stranded,
          );
        }

        let claimed: BdResult;
        try {
          claimed = await store.run(["update", id, "--claim", "--json"], slug);
        } catch (error) {
          if (error instanceof Error && error.name === "BdFrozenError") {
            throw trackerFrozen(error);
          }
          if (
            error instanceof Error &&
            (error.name === "BdClaimRaceError" ||
              error.name === "BdLostGuardError")
          ) {
            return { ok: false as const, race: true as const };
          }
          throw error;
        }
        const ttl = ttlFromIssuePayload(claimed.data);
        const epoch = fresh.meta.epoch + 1;
        const until = new Date(
          Date.now() + leaseMs(input.leaseSeconds),
        ).toISOString();
        const claim: TaskClaim = { epoch, token: input.token, until };
        const state: TaskState = "claimed";
        const move: TaskMove = {
          n: newMoveNonce(),
          events: [
            { type: "task.claimed", state: "claimed", from: fresh.task.state },
          ],
        };
        try {
          await updateTask(
            id,
            slug,
            {
              [`${ns}.epoch`]: epoch,
              [`${ns}.claim`]: { epoch, token: hashToken(input.token), until },
              [taskKey]: encodeTaskRecord({ ...fresh.task, state }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(fresh.row, state),
          );
        } catch (error) {
          const left = await taskEntryById(id).catch(() => null);
          if (left !== null && left.meta.claim?.epoch !== epoch) {
            await store
              .run(["unclaim", id, "--if-assignee", slug, "--json"], slug)
              .catch(() => undefined);
          }
          throw error;
        }
        timers.arm(id, epoch, Date.parse(until));
        const measured = ttl.ok ? ttl.value.ttlMs : measuredTtlMs;
        if (measured !== null && Date.parse(until) > Date.now() + measured) {
          startKeepAlive(id, epoch, slug, measured, Date.parse(until));
        }
        const stamped = await stampMove(id, slug, move);
        const updated = stamped ?? (await taskEntryById(id));
        return { ok: true as const, entry: updated ?? fresh, claim };
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        if (input.refusalsRace) return { ok: false, race: true };
        if (
          error.code === "task_waiting" ||
          error.code === "task_blocked" ||
          error.code === "task_finished" ||
          error.code === "task_assigned" ||
          error.code === "task_claimed"
        ) {
          throw error;
        }
        return { ok: false, race: true };
      }
      throw error;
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
   * Look up a caller's own write under a client id in one list query (decodes
   * rows directly in memory instead of spawning `entryById` per matching row).
   */
  async function findOwnTaskWrite(
    identity: RouteIdentity,
    clientId: string,
  ): Promise<{ task: MessageView } | { conflict: true } | null> {
    const found = await store.rows([
      "list",
      "--has-metadata-key",
      `${ns}.client`,
    ]);
    for (const row of found) {
      const decoded = codec.decode(row.issue.metadata);
      if (!decoded.ok || decoded.value.role !== "message") continue;
      if (decoded.value.client !== clientId) continue;
      const author =
        store.authorForSlug(row.issue.created_by ?? null)?.by ?? null;
      const wrote =
        author !== null &&
        author.principal === identity.principalId &&
        (identity.profile === null || author.actor === identity.actorId);
      if (!wrote) return { conflict: true };
      const record = decodeTaskRecord(asRecord(row.issue.metadata)?.[taskKey]);
      if (!record.ok) return { conflict: true };
      const view = store.view({ row, meta: decoded.value });
      if (!view.ok) return { conflict: true };
      return { task: view.value };
    }
    return null;
  }

  function guardLabels(input: Record<string, string> | undefined): void {
    const guard = labels.guardCallerLabels(input ?? {});
    if (!guard.ok) {
      throw badRequest(
        guard.error.code === "reserved_label"
          ? `${JSON.stringify(guard.error.label)} is a reserved prefix: board.* is Board's, and ${ns}.* is this backend's`
          : `${JSON.stringify(guard.error.label)} isn't a label this board can store`,
        guard.error.code,
      );
    }
    for (const [name, value] of Object.entries(input ?? {})) {
      if (name.includes(",") || value.includes(",")) {
        throw badRequest(
          `${JSON.stringify(name)} isn't a label this board can store: bd splits labels on commas`,
          "invalid_label",
        );
      }
    }
  }

  async function readBatchRecord(id: string): Promise<BatchRecord | null> {
    const stateId = store.state().stateIssueId;
    if (stateId === null) return null;
    const row = await store.rowById(stateId);
    if (row === null) return null;
    const blob = asRecord(row.issue.metadata);
    const raw = blob === null ? undefined : blob[batchKeyOf(id)];
    const record = asRecord(raw);
    if (record === null) return null;
    if (
      typeof record.owner !== "string" ||
      typeof record.channel !== "string" ||
      typeof record.fingerprint !== "string" ||
      !Array.isArray(record.ids)
    ) {
      return null;
    }
    return {
      owner: record.owner,
      request: typeof record.request === "string" ? record.request : null,
      channel: record.channel,
      fingerprint: record.fingerprint,
      ids: record.ids.filter(
        (entry): entry is string => typeof entry === "string",
      ),
    };
  }

  async function saveBatchRecord(
    id: string,
    record: BatchRecord,
  ): Promise<void> {
    const stateId = store.state().stateIssueId;
    if (stateId === null) {
      throw internalAt(
        "the backend state issue is missing, so no batch can be named",
      );
    }
    await store.gate.run("state", async () => {
      await updateTask(stateId, store.systemActor, {
        [batchKeyOf(id)]: {
          owner: record.owner,
          request: record.request,
          channel: record.channel,
          fingerprint: record.fingerprint,
          ids: [...record.ids],
        },
      });
    });
  }

  /** One claimReadyTask scan: claim the best candidate, or none. */
  async function claimNext(input: {
    identity: RouteIdentity;
    slug: string;
    channel: string;
    label: Record<string, string> | undefined;
    from: string[] | undefined;
    leaseSeconds: number | undefined;
    token: string;
  }): Promise<{ task: MessageView; claim: TaskClaim } | null> {
    const { identity } = input;
    const conditions: (readonly [string, string[]])[] = Object.entries(
      input.label ?? {},
    ).map(([name, value]) => [name, [value]]);
    const owners = new Set<string>([identity.principalId]);
    for (const value of input.from ?? []) {
      owners.add(value);
    }
    const subtree = input.channel.endsWith("/");
    const path = subtree ? input.channel.slice(0, -1) : input.channel;
    const inChannel = (channel: string): boolean =>
      subtree
        ? channel === path || channel.startsWith(`${path}/`)
        : channel === path;

    let entries = await scanTaskEntries();
    const completed = new Set(
      entries
        .filter((entry) => entry.task.state === "completed")
        .map((entry) => entry.row.id),
    );
    const missed = entries.filter(
      (entry) =>
        entry.task.state === "waiting" &&
        inChannel(channelOf(ns, entry.row)) &&
        entry.task.needs.every((need) => completed.has(need)),
    );
    if (missed.length > 0) {
      let readied = false;
      for (const entry of missed) {
        readied =
          (await readyWaiter(entry.row.id).catch(() => false)) || readied;
      }
      if (readied) entries = await scanTaskEntries();
    }
    const now = Date.now();
    const candidates: { entry: TaskEntry; assigned: boolean }[] = [];
    for (const entry of entries) {
      const channel = channelOf(ns, entry.row);
      if (!inChannel(channel)) continue;
      if (!identity.access.readable(channel)) continue;
      if (!identity.access.can("label", channel)) continue;
      if (!labelsMatch(entry.row, conditions)) continue;
      if (stateNow(entry, now) !== "ready") continue;
      const assignedToMe = assignedTo(entry.task, identity);
      const inPool =
        entry.task.for === null &&
        entry.task.state !== "completed" &&
        entry.task.state !== "failed" &&
        entry.task.state !== "canceled" &&
        owners.has(entry.task.owner);
      if (assignedToMe) candidates.push({ entry, assigned: true });
      else if (inPool) candidates.push({ entry, assigned: false });
    }
    candidates.sort((a, b) => {
      if (a.assigned !== b.assigned) return a.assigned ? -1 : 1;
      if (a.entry.task.seq !== b.entry.task.seq) {
        return a.entry.task.seq - b.entry.task.seq;
      }
      return a.entry.row.id < b.entry.row.id ? -1 : 1;
    });

    for (const candidate of candidates) {
      const outcome = await claimOne({
        identity,
        slug: input.slug,
        entry: candidate.entry,
        leaseSeconds: input.leaseSeconds,
        token: input.token,
        refusalsRace: true,
      });
      if (outcome.ok) {
        return { task: viewOf(outcome.entry), claim: outcome.claim };
      }
    }
    return null;
  }

  /**
   * Ready what waited only for `id`, in the completing call. Filters out
   * waiters that still have other incomplete needs using the already-scanned
   * task set before entering per-waiter gates and spawns.
   */
  async function readyWaiters(id: string): Promise<void> {
    const entries = await scanTaskEntries().catch(() => []);
    const completed = new Set(
      entries
        .filter((entry) => entry.task.state === "completed")
        .map((entry) => entry.row.id),
    );
    completed.add(id);
    for (const entry of entries) {
      if (entry.task.state !== "waiting" || !entry.task.needs.includes(id)) {
        continue;
      }
      if (!entry.task.needs.every((need) => completed.has(need))) continue;
      await readyWaiter(entry.row.id).catch(() => undefined);
    }
  }

  async function readyWaiter(id: string, byActor = ""): Promise<boolean> {
    return store.gate.run(`issue:${id}`, async (): Promise<boolean> => {
      const fresh = await taskEntryById(id);
      if (fresh === null || fresh.task.state !== "waiting") return false;
      if (!(await needsSatisfied(fresh.task.needs))) return false;
      const move: TaskMove = {
        n: newMoveNonce(),
        events: [
          {
            type: "task.ready",
            state: "ready",
            from: "waiting",
            for: fresh.task.for,
          },
        ],
      };
      await updateTask(
        id,
        store.systemActor,
        {
          [taskKey]: encodeTaskRecord({ ...fresh.task, state: "ready" }),
          [mvKeyOf(ns)]: move.n,
        },
        stateMoves(fresh.row, "ready"),
      );
      await stampMove(id, store.systemActor, move);
      await clearDeps(id, fresh.task.needs, store.systemActor);
      onTaskNews?.({
        kind: "ready",
        thread: id,
        channel: channelOf(ns, fresh.row),
        for: fresh.task.for,
        by: byActor,
        at: new Date().toISOString(),
        seq: await store.nextSeq(),
      });
      return true;
    });
  }

  async function settledView(view: MessageView): Promise<MessageView> {
    if (view.task?.state !== "waiting") return view;
    if (!(await readyWaiter(view.id).catch(() => false))) return view;
    const entry = await taskEntryById(view.id);
    return entry === null ? view : viewOf(entry);
  }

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
    updateTask,
    writeTaskState,
    clearDeps,
    stampMove,
    expireClaim,
    ensureReadable,
    claimWriteFailed,
    closeIssue,
    owns,
    claimable,
    claimOne,
    resolveNeeds,
    ensureAcyclic,
    settleState,
    findOwnTaskWrite,
    guardLabels,
    readBatchRecord,
    saveBatchRecord,
    claimNext,
    readyWaiters,
    readyWaiter,
    settledView,
    freshOrFallback,
  };
}

export type TaskListOutput = Protocol["tasks"]["output"];
export type TaskSummary = TaskListOutput["tasks"][number];
export { TASK_LABEL, newToken };
