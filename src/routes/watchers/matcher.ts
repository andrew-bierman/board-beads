import { HttpError, type BoardEventView } from "@vercel/board";
import type { BdJournalRecord } from "../../bd/transport.ts";
import {
  createEventTranslator,
  createMessageHistory,
  createMessageLoader,
  postedEvent,
  type AuthorLookup,
} from "../../events/poller.ts";
import { createLabels } from "../../model/labels.ts";
import type { JsonValue } from "../../model/types.ts";
import type { PersistedStore } from "../../state/persisted.ts";
import type { BoardStore } from "../threads.ts";
import {
  hasActiveWatchers,
  isOwnWrite,
  isStateDocRow,
  MATCHER_HOLD_MS,
  matchEntry,
  MESSAGE_EVENT_TYPES,
  minActiveSince,
  OWED_MAX,
  PENDING_MAX,
  PENDING_WINDOW_MS,
  POLL_CADENCE_MS,
  type RegistrationData,
} from "./codec.ts";
import { tailMatches } from "./tails.ts";
import type { WakeDispatcher } from "./wake-url.ts";

export interface WatcherMatcherDeps {
  store: BoardStore;
  state: PersistedStore;
  wakeDispatcher: WakeDispatcher | null;
  cadenceMs?: number;
  getRegistrations: () => Promise<{ data: RegistrationData }[]>;
  peekRegistrations: () => readonly { data: RegistrationData }[] | null;
}

export interface WatcherMatcher {
  readonly cadenceMs: number;
  ensureStarted: () => Promise<void>;
  trueHead: () => Promise<string>;
  runCycle: () => Promise<void>;
  waitForWake: (ms: number, signal?: AbortSignal) => Promise<void>;
  stop: () => void;
}

/**
 * The watcher matcher: its own consumer over the journal the feed reads.
 *
 * It starts at the head (a restart drops what the previous process hadn't
 * matched, as the watchers doc says), so a fresh backend is matching within
 * a cadence instead of replaying every historical create.
 */
export function createWatcherMatcher(deps: WatcherMatcherDeps): WatcherMatcher {
  const { store, state, wakeDispatcher, getRegistrations, peekRegistrations } =
    deps;
  const cadenceMs = deps.cadenceMs ?? POLL_CADENCE_MS;

  /** Matches already created, per (owner|watcher|event cursor): one per event per watcher. */
  const issuedKeys = new Set<string>();
  let keysLoaded = false;
  const loadIssuedKeys = async (): Promise<void> => {
    if (keysLoaded) return;
    for (const record of await state.list("match")) {
      const key = record.data.dedupe;
      if (typeof key === "string") issuedKeys.add(key);
    }
    keysLoaded = true;
  };

  const labels = createLabels({ namespace: store.codec.namespace });
  const loader = createMessageLoader({
    transport: store.transport,
    codec: store.codec,
    labels,
    authorFor: (slug) => store.authorForSlug(slug),
  });
  // What each message was before a row, from the rows before it: those a
  // previous process matched included, so a change reads as what it changed.
  const history = createMessageHistory({ codec: store.codec, labels });
  const translator = createEventTranslator({
    history,
    loadMessage: loader,
    authorFor: (slug) => store.authorForSlug(slug),
    holdMs: MATCHER_HOLD_MS,
  });

  /** The classified checkpoint; null until the start-at-head probe ran. */
  let checkpoint: number | null = null;
  let started: Promise<void> | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let stopOnWrite: (() => void) | null = null;
  /** The matcher cycle in flight, if any: at most one runs at a time. */
  let pending: Promise<void> | null = null;
  /** Waiters a fresh match releases, for the long-poll. */
  const wakers = new Set<() => void>();
  /**
   * Bare creates waiting for their metadata, each with the row that named
   * it and when the matcher first pended it: a create the translator holds
   * no longer pins the checkpoint — later rows classify while it settles,
   * and each cycle gives it one as-now read until it reads as a message.
   */
  const pendingCreates = new Map<
    string,
    { row: BdJournalRecord; sinceMs: number }
  >();
  const authorFor: AuthorLookup = (slug) => store.authorForSlug(slug);

  /** Events whose matches didn't all land, for the next cycle to try again. */
  const owedEvents: BoardEventView[] = [];

  const wake = (): void => {
    for (const fn of [...wakers]) fn();
    wakers.clear();
  };

  const hasKnownActiveWatchers = (): boolean => {
    const cached = peekRegistrations();
    return cached !== null && hasActiveWatchers(cached);
  };

  const canSkipIdleTick = (): boolean => {
    const cached = peekRegistrations();
    return (
      cached !== null &&
      !hasActiveWatchers(cached) &&
      wakers.size === 0 &&
      pendingCreates.size === 0 &&
      owedEvents.length === 0
    );
  };

  /**
   * The journal's true head, freshly read: the newest seq anything has
   * written, above whatever this matcher has chewed to. A registration
   * starts matching from here — "from now on" is the journal's now, not a
   * backlog this process hasn't caught up with.
   */
  const trueHead = async (): Promise<string> => {
    let cursor = String(checkpoint ?? 0);
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await store.transport.tailEvents(cursor);
      if (page.kind === "truncated") {
        // Read on from the oldest row left, for the history it holds.
        const next = Math.max(0, page.floor - 1);
        if (next <= Number(cursor)) return String(page.head ?? cursor);
        cursor = String(next);
        continue;
      }
      if (page.kind === "disabled") return cursor;
      for (const row of page.events) history.observe(row);
      if (page.events.length === 0 || page.cursor === cursor) {
        return page.cursor;
      }
      cursor = page.cursor;
    }
    return cursor;
  };

  /** Match every live registration's tails; what fails to land is owed. */
  const matchAll = async (event: BoardEventView): Promise<void> => {
    let owed = false;
    try {
      const seq = Number(event.cursor);
      if (!Number.isSafeInteger(seq)) {
        wake();
        return;
      }
      const liveRegistrations = await getRegistrations();
      const minSince = minActiveSince(liveRegistrations);
      if (seq <= minSince) {
        wake();
        return;
      }
      await loadIssuedKeys();
      const message = event.message;
      let rootLabels: Readonly<Record<string, string>> | null = null;
      const pendingBatch: {
        dedupe: string;
        registration: RegistrationData;
        entry: { key: string; data: Record<string, JsonValue> };
      }[] = [];
      for (let i = 0; i < liveRegistrations.length; i += 1) {
        const { data } = liveRegistrations[i]!;
        if (seq <= data.sinceNum) continue;
        const matched: string[] = [];
        for (let j = 0; j < data.compiledEntries.length; j += 1) {
          const [id, tail] = data.compiledEntries[j]!;
          if (isOwnWrite(data.owner, id, event)) continue;
          if (
            rootLabels === null &&
            tail.labels.length > 0 &&
            message !== undefined &&
            message.thread !== message.id
          ) {
            rootLabels = (await loader(message.thread))?.labels ?? {};
          }
          if (tailMatches(tail, event, rootLabels ?? {})) matched.push(id);
        }
        if (data.sync.length > 0 && MESSAGE_EVENT_TYPES.has(event.type)) {
          matched.push("@sync");
        }
        for (let j = 0; j < matched.length; j += 1) {
          const id = matched[j]!;
          const dedupe = `${data.owner}|${id}|${event.cursor}`;
          if (issuedKeys.has(dedupe)) continue;
          pendingBatch.push({
            dedupe,
            registration: data,
            entry: matchEntry(data.owner, id, event, dedupe),
          });
        }
      }
      const wakeCounts = new Map<
        string,
        { registration: RegistrationData; count: number }
      >();
      const noteLanded = (registration: RegistrationData): void => {
        if (wakeDispatcher === null || registration.url === null) return;
        const existing = wakeCounts.get(registration.owner);
        if (existing === undefined) {
          wakeCounts.set(registration.owner, { registration, count: 1 });
        } else {
          existing.count += 1;
        }
      };
      if (pendingBatch.length === 1) {
        const only = pendingBatch[0]!;
        try {
          await state.put("match", only.entry.key, only.entry.data);
          issuedKeys.add(only.dedupe);
          noteLanded(only.registration);
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 400)) {
            owed = true;
          } else {
            issuedKeys.add(only.dedupe);
          }
        }
      } else if (pendingBatch.length > 1) {
        // Persist all matches for this event in one batched document write;
        // fall back individually on error so one oversized match doesn't block others.
        try {
          await state.putAll(
            "match",
            pendingBatch.map((one) => one.entry),
          );
          for (const one of pendingBatch) {
            issuedKeys.add(one.dedupe);
            noteLanded(one.registration);
          }
        } catch {
          for (const one of pendingBatch) {
            try {
              await state.put("match", one.entry.key, one.entry.data);
              issuedKeys.add(one.dedupe);
              noteLanded(one.registration);
            } catch (error) {
              if (!(error instanceof HttpError && error.status === 400)) {
                owed = true;
                continue;
              }
              issuedKeys.add(one.dedupe);
            }
          }
        }
      }
      if (wakeDispatcher !== null && wakeCounts.size > 0) {
        for (const { registration, count } of wakeCounts.values()) {
          if (registration.url !== null) {
            wakeDispatcher.notify({
              owner: registration.owner,
              url: registration.url,
              hash: registration.hash,
              matches: count,
            });
          }
        }
      }
    } catch {
      owed = true;
    }
    // The consumer never crashes on one bad write, nor forgets it.
    if (owed) {
      owedEvents.push(event);
      if (owedEvents.length > OWED_MAX) owedEvents.shift();
    }
    wake();
  };

  const cycle = async (): Promise<void> => {
    if (checkpoint === null) {
      // Start at the head: one probe read places the checkpoint past
      // everything that happened before this process existed.
      checkpoint = Number(await trueHead());
      return;
    }
    for (const event of owedEvents.splice(0)) await matchAll(event);
    const page = await store.transport.tailEvents(String(checkpoint));
    if (page.kind === "truncated") {
      // The floor is the oldest row left: read on from just below it.
      checkpoint = Math.max(checkpoint, page.floor - 1);
      return;
    }
    if (page.kind === "disabled") return;
    if (page.events.length > 0) {
      const live = await getRegistrations();
      const minSince = minActiveSince(live);
      if (minSince === Number.POSITIVE_INFINITY) {
        // No active watcher exists: keep message history current and advance
        // the checkpoint without spending `bd show` enrichment spawns.
        for (let i = 0; i < page.events.length; i += 1) {
          const row = page.events[i]!;
          if (row.seq <= checkpoint) continue;
          history.observe(row);
          checkpoint = row.seq;
        }
        pendingCreates.clear();
        return;
      }
      for (let i = 0; i < page.events.length; i += 1) {
        const row = page.events[i]!;
        if (row.seq <= checkpoint) continue;
        history.observe(row);
        // Rows at or below every live registration's `since` cannot match any
        // watcher; observing them in `history` suffices without `bd show`.
        if (row.seq <= minSince) {
          checkpoint = row.seq;
          continue;
        }
        // This backend's own state documents are creates that will never be
        // messages: skip them on the spot instead of spending the hold — and
        // the checkpoint — on each one.
        if (row.op === "create" && isStateDocRow(row, store.codec.namespace)) {
          checkpoint = row.seq;
          continue;
        }
        const outcome = await translator.translate(row);
        if (outcome.kind === "hold") {
          // A bare create whose message isn't readable yet: keep it pending
          // and move the checkpoint past it. Holding the checkpoint here
          // would stall every match behind this one write; the probe below
          // settles the create the moment its metadata lands instead.
          pendingCreates.set(row.issueId, { row, sinceMs: Date.now() });
          checkpoint = Math.max(checkpoint, row.seq);
          continue;
        }
        checkpoint = Math.max(checkpoint, row.seq);
        if (outcome.kind === "event") {
          await matchAll(outcome.view);
        }
      }
    }
    // Settle pending creates, oldest first: one as-now read each, until
    // the issue reads as a message (its posted event, at its create row's
    // cursor) or its window runs out. The window outlives the translator's
    // hold many times over so a slow write is never mistaken for a
    // non-message, and never grows without bound.
    if (pendingCreates.size === 0 || stopped) return;
    const owed = [...pendingCreates.values()].sort(
      (a, b) => a.row.seq - b.row.seq,
    );
    for (const one of owed) {
      if (stopped) return;
      const view = await loader(one.row.issueId);
      if (view !== null) {
        pendingCreates.delete(one.row.issueId);
        await matchAll(postedEvent(one.row, view, authorFor));
      } else if (
        Date.now() - one.sinceMs > PENDING_WINDOW_MS ||
        pendingCreates.size > PENDING_MAX
      ) {
        pendingCreates.delete(one.row.issueId);
      }
    }
  };

  /** One matcher cycle, serialized: a call while one is in flight rides it. */
  const runCycle = (): Promise<void> => {
    if (pending !== null) return pending;
    pending = cycle().finally(() => {
      pending = null;
    });
    return pending;
  };

  const ensureStarted = (): Promise<void> => {
    if (started === null) {
      started = (async () => {
        // A failed first read is the next tick's to repeat: the matcher
        // serves registrations no one may touch again.
        await runCycle().catch(() => undefined);
        if (stopped) return;
        // Wake long-polling `matches` callers immediately on journaled writes
        // without adding extra tail spawns when no watcher/waiter is active.
        stopOnWrite = store.transport.onWrite(() => {
          if (
            stopped ||
            pending !== null ||
            checkpoint === null ||
            (wakers.size === 0 && !hasKnownActiveWatchers())
          ) {
            return;
          }
          queueMicrotask(() => {
            if (
              !stopped &&
              pending === null &&
              (wakers.size > 0 || hasKnownActiveWatchers())
            ) {
              void runCycle().catch(() => undefined);
            }
          });
        });
        timer = setInterval(() => {
          if (canSkipIdleTick()) return;
          void runCycle().catch(() => undefined);
        }, cadenceMs);
        timer.unref?.();
      })();
    }
    return started;
  };

  const waitForWake = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      const release = () => {
        clearTimeout(waitTimer);
        signal?.removeEventListener("abort", release);
        wakers.delete(release);
        resolve();
      };
      // A caller waits on this, bounded: it holds the process open.
      const waitTimer = setTimeout(release, ms);
      signal?.addEventListener("abort", release, { once: true });
      wakers.add(release);
    });

  const stop = (): void => {
    stopped = true;
    stopOnWrite?.();
    stopOnWrite = null;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    wake();
  };

  return {
    cadenceMs,
    ensureStarted,
    trueHead,
    runCycle,
    waitForWake,
    stop,
  };
}
