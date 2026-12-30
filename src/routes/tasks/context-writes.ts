import { HttpError, type MessageView } from "@vercel/board";
import type { BdResult } from "../../bd/transport.ts";
import { METADATA_BYTE_LIMIT } from "../../model/metadata.ts";
import type { JsonValue, MessageMeta } from "../../model/types.ts";
import { ttlFromIssuePayload, type LeaseTimers } from "../../tasks/leases.ts";
import {
  encodeTaskRecord,
  movePatch,
  mvKeyOf,
  newMoveNonce,
  readMove,
  readMv,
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
  hashToken,
  internalAt,
  isClaimRefusal,
  labelsMatch,
  lapsed,
  leaseMs,
  notATask,
  stateMoves,
  stateNow,
  taskClaimed,
  trackerFrozen,
} from "./helpers.ts";
import {
  STAMP_ATTEMPTS,
  STAMP_RETRY_BACKOFF_MS,
  type BatchRecord,
  type RouteIdentity,
  type TaskClaim,
  type TaskEntry,
  type TaskNewsEvent,
  type TaskRow,
} from "./types.ts";

export interface TaskWriteDeps {
  readonly store: BoardStore;
  readonly onTaskNews: ((event: TaskNewsEvent) => void) | undefined;
  readonly ns: string;
  readonly taskKey: string;
  readonly timers: LeaseTimers;
  readonly isStopped: () => boolean;
  readonly measuredTtlMs: () => number | null;
  readonly startKeepAlive: (
    id: string,
    epoch: number,
    slug: string,
    ttlMs: number,
    untilMs: number,
  ) => void;
  readonly stopKeepAlive: (id: string, epoch: number) => void;
  readonly rowsOf: (args: string[]) => Promise<TaskRow[]>;
  readonly taskEntryById: (id: string) => Promise<TaskEntry | null>;
  readonly scanTaskEntries: () => Promise<TaskEntry[]>;
  readonly entryOfRow: (row: TaskRow) => TaskEntry | null;
  readonly entryFromUpdatePayload: (data: unknown) => TaskEntry | null;
  readonly viewOf: (entry: TaskEntry) => MessageView;
  readonly needsSatisfied: (needs: readonly string[]) => Promise<boolean>;
  readonly claimable: (
    entry: TaskEntry,
    identity: RouteIdentity,
    now: number,
  ) => void;
}

export interface TaskWriteOps {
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
  expireByTimer(id: string, epoch: number): Promise<void>;
  claimWriteFailed(id: string, slug: string, error: unknown): Promise<unknown>;
  closeIssue(
    entry: TaskEntry,
    slug: string,
    reason: string | undefined,
  ): Promise<void>;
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
}

export function createTaskWriteOps(deps: TaskWriteDeps): TaskWriteOps {
  const {
    store,
    onTaskNews,
    ns,
    taskKey,
    timers,
    isStopped,
    measuredTtlMs,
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
  } = deps;
  const codec = store.codec;
  const batchKeyOf = (id: string): string => `${ns}.batch.${id}`;

  /** One bd update carrying a metadata patch and label moves together. */
  async function updateTask(
    id: string,
    actor: string,
    patch: Record<string, JsonValue>,
    moves?: { add?: string[]; remove?: string[] },
  ): Promise<void> {
    const serialized = JSON.stringify(patch);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > METADATA_BYTE_LIMIT) {
      throw badRequest(
        `the task's metadata is too large to store (${bytes} > ${METADATA_BYTE_LIMIT} bytes)`,
        "metadata_too_large",
      );
    }
    const args = ["update", id, "--metadata", serialized];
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
      if (isStopped()) return;
      const entry = await taskEntryById(id);
      // The close may have come during the read.
      if (entry === null || isStopped()) return;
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
        const measured = ttl.ok ? ttl.value.ttlMs : measuredTtlMs();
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

  async function readBatchRecord(id: string): Promise<BatchRecord | null> {
    const stateId = store.state().stateIssueId;
    if (stateId === null) return null;
    const row = await store.rowById(stateId);
    const blob = asRecord(row?.issue.metadata);
    const raw = asRecord(blob?.[batchKeyOf(id)]);
    if (raw === null) return null;
    if (
      typeof raw.owner !== "string" ||
      typeof raw.channel !== "string" ||
      typeof raw.fingerprint !== "string" ||
      !Array.isArray(raw.ids) ||
      raw.ids.some((one) => typeof one !== "string")
    ) {
      return null;
    }
    return {
      owner: raw.owner,
      request: typeof raw.request === "string" ? raw.request : null,
      channel: raw.channel,
      fingerprint: raw.fingerprint,
      ids: [...(raw.ids as string[])],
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
    let hasWaitingInChannel = false;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (
        entry.task.state === "waiting" &&
        inChannel(channelOf(ns, entry.row))
      ) {
        hasWaitingInChannel = true;
        break;
      }
    }
    if (hasWaitingInChannel) {
      const completed = new Set<string>();
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.task.state === "completed") completed.add(entry.row.id);
      }
      const missed: TaskEntry[] = [];
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (
          entry.task.state === "waiting" &&
          inChannel(channelOf(ns, entry.row)) &&
          entry.task.needs.every((need) => completed.has(need))
        ) {
          missed.push(entry);
        }
      }
      if (missed.length > 0) {
        const updatedById = new Map<string, TaskEntry>();
        let needsRescan = false;
        for (const entry of missed) {
          const outcome = await readyWaiterEntry(entry.row.id).catch(() => ({
            readied: false as const,
          }));
          if (!outcome.readied) continue;
          if (outcome.entry !== null) {
            updatedById.set(entry.row.id, outcome.entry);
          } else {
            needsRescan = true;
          }
        }
        if (needsRescan) {
          entries = await scanTaskEntries();
        } else if (updatedById.size > 0) {
          entries = entries.map(
            (entry) => updatedById.get(entry.row.id) ?? entry,
          );
        }
      }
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
    const waiters: TaskEntry[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.task.state === "waiting" && entry.task.needs.includes(id)) {
        waiters.push(entry);
      }
    }
    if (waiters.length === 0) return;
    const completed = new Set<string>([id]);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.task.state === "completed") completed.add(entry.row.id);
    }
    for (let i = 0; i < waiters.length; i += 1) {
      const entry = waiters[i]!;
      if (!entry.task.needs.every((need) => completed.has(need))) continue;
      await readyWaiterEntry(entry.row.id).catch(() => undefined);
    }
  }

  async function readyWaiterEntry(
    id: string,
    byActor = "",
  ): Promise<{ readied: true; entry: TaskEntry | null } | { readied: false }> {
    return store.gate.run(
      `issue:${id}`,
      async (): Promise<
        { readied: true; entry: TaskEntry | null } | { readied: false }
      > => {
        const fresh = await taskEntryById(id);
        if (fresh === null || fresh.task.state !== "waiting") {
          return { readied: false };
        }
        if (!(await needsSatisfied(fresh.task.needs))) {
          return { readied: false };
        }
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
        const stamped = await stampMove(id, store.systemActor, move);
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
        return { readied: true, entry: stamped };
      },
    );
  }

  async function readyWaiter(id: string, byActor = ""): Promise<boolean> {
    return (await readyWaiterEntry(id, byActor)).readied;
  }

  async function settledView(view: MessageView): Promise<MessageView> {
    if (view.task?.state !== "waiting") return view;
    const outcome = await readyWaiterEntry(view.id).catch(() => ({
      readied: false as const,
    }));
    if (!outcome.readied) return view;
    const entry = outcome.entry ?? (await taskEntryById(view.id));
    return entry === null ? view : viewOf(entry);
  }

  return {
    updateTask,
    writeTaskState,
    clearDeps,
    stampMove,
    expireClaim,
    expireByTimer,
    claimWriteFailed,
    closeIssue,
    claimOne,
    readBatchRecord,
    saveBatchRecord,
    claimNext,
    readyWaiters,
    readyWaiter,
    settledView,
  };
}
