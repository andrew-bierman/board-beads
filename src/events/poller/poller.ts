import type { BoardEventView } from "@vercel/board";
import type { BdJournalRecord } from "../../bd/transport.ts";
import { createEventTranslator } from "./translator.ts";
import type {
  EventPoller,
  EventPollerDeps,
  JournalSignal,
  JournalWarning,
  PollerStatus,
} from "./types.ts";

interface Waiter {
  cursor: number;
  settle: (ok: boolean) => void;
  timer: NodeJS.Timeout;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

export function createEventPoller(deps: EventPollerDeps): EventPoller {
  const cadenceMs = deps.cadenceMs ?? 250;
  /**
   * The idle floor: how slow a quiet, unheard journal may tick. Nobody
   * waiting on the head and nobody classifying rows means the loop only
   * keeps its checkpoint fresh out of politeness, and a second between
   * reads costs nothing but that.
   */
  const IDLE_CADENCE_FLOOR_MS = 1_000;
  /** The longest a journal that keeps failing waits between reads. */
  const FAILURE_CADENCE_CAP_MS = 15_000;
  /** Recent raw journal rows retained in memory for zero-spawn woken reads. */
  const ROW_BUFFER_MAX = 2_000;
  const ROW_BUFFER_SLACK = 256;
  const translator = createEventTranslator(deps);
  /** Tail cycles failed in a row. */
  let failures = 0;
  let status: PollerStatus = "idle";
  let rawHead = "0";
  /**
   * Contiguous raw row buffer covering `(bufferBase, bufferHead]`. Cleared on
   * truncation so pruned cursors always fall through to the tracker for typed
   * truncation errors.
   */
  let bufferBase: number | null = null;
  let bufferHead = 0;
  let rowBuffer: BdJournalRecord[] = [];
  /**
   * The classified checkpoint: rows past a held row are never skipped.
   * Null until the start probe ran: the loop begins at the journal head, not
   * at zero — every row before this process existed is served by reads that
   * anchor below the head (a read tails from its caller's own cursor), and
   * translating all of history here would only spend bd invocations that no
   * consumer waits on.
   */
  let checkpoint: number | null = null;
  /**
   * Whether the journal has ever ANSWERED a tail here (a records page —
   * empty counts: an enabled-but-empty journal answers records with a "0"
   * cursor). Only a tail that names itself disabled may say this workspace
   * never recorded; once the journal has answered, its empty reads are a
   * caught-up consumer, and the status stays live.
   */
  let journalEnabledSeen = false;
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let stopped = false;
  let nudged = false;
  let unsubWrite: (() => void) | null = null;
  /** The tail cycle in flight, if any; set at its start, cleared at its end. */
  let pending: Promise<void> | null = null;
  const warnings: JournalWarning[] = [];
  const recordSubs = new Set<(signal: JournalSignal) => void>();
  const eventSubs = new Set<(view: BoardEventView) => void>();
  const truncatedSubs = new Set<
    (info: { floor: number; head: number | null }) => void
  >();
  const waiters = new Set<Waiter>();
  /** Whether the next cycle runs on the tight cadence or the idle one. */
  let tightScheduled = true;
  /**
   * The idle cadence: what a quiet journal costs between reads when nobody
   * waits on the head and nobody classifies rows. Every waiting long-poll
   * (and every subscriber) drops the loop back to the tight cadence at
   * once, so wake latency never absorbs the stretch.
   */
  const idleCadenceMs = Math.max(cadenceMs, IDLE_CADENCE_FLOOR_MS);

  /** Schedule the loop's next cycle at the tight or the idle cadence. */
  function scheduleNext(tight: boolean): void {
    if (timer !== undefined) clearTimeout(timer);
    tightScheduled = tight;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (!stopped && pending === null) void runCycle();
      },
      failures > 0
        ? Math.max(
            cadenceMs,
            Math.min(FAILURE_CADENCE_CAP_MS, cadenceMs * 2 ** failures),
          )
        : tight
          ? cadenceMs
          : idleCadenceMs,
    );
    timer.unref?.();
  }

  /** Whether anyone consumes what a cycle produces beyond the raw head. */
  function someoneListening(): boolean {
    return waiters.size > 0 || eventSubs.size > 0 || truncatedSubs.size > 0;
  }

  function rawHeadNumber(): number {
    const value = Number(rawHead);
    return Number.isSafeInteger(value) ? value : 0;
  }

  function release(waiter: Waiter, ok: boolean): void {
    if (!waiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    waiter.settle(ok);
  }

  /** Resolve every waiter past the raw head; called when the head moves. */
  function wakeWaiters(): void {
    if (waiters.size === 0) return;
    const head = rawHeadNumber();
    for (const waiter of [...waiters]) {
      if (head > waiter.cursor) release(waiter, true);
    }
  }

  function observe(row: BdJournalRecord): void {
    deps.ledger?.observe(row);
    deps.history?.observe(row);
  }

  function recordBufferedRows(
    baseSeq: number,
    rows: readonly BdJournalRecord[],
    headSeq: number,
  ): void {
    if (!Number.isSafeInteger(headSeq) || headSeq < 0) return;
    if (bufferBase === null || baseSeq > bufferHead) {
      bufferBase = baseSeq;
      rowBuffer = rows.length > 0 ? [...rows] : [];
      bufferHead = Math.max(baseSeq, headSeq);
    } else {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row.seq > bufferHead) rowBuffer.push(row);
      }
      bufferHead = Math.max(bufferHead, headSeq);
    }
    if (rowBuffer.length > ROW_BUFFER_MAX + ROW_BUFFER_SLACK) {
      rowBuffer = rowBuffer.slice(-ROW_BUFFER_MAX);
      const first = rowBuffer[0];
      bufferBase =
        first !== undefined ? Math.max(0, first.seq - 1) : bufferHead;
    }
  }

  function resetBufferedRows(floor?: number): void {
    bufferBase = floor === undefined ? null : Math.max(0, floor - 1);
    rowBuffer = [];
    bufferHead = bufferBase ?? 0;
  }

  function recordsAfter(
    cursor: string,
  ): { events: BdJournalRecord[]; cursor: string } | null {
    if (status !== "live" || failures > 0 || bufferBase === null) return null;
    const since = Number(cursor);
    if (!Number.isSafeInteger(since) || since < 0) return null;
    if (since < bufferBase || since >= bufferHead) return null;
    let lo = 0;
    let hi = rowBuffer.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rowBuffer[mid]!.seq <= since) lo = mid + 1;
      else hi = mid;
    }
    return {
      events: lo === 0 ? rowBuffer.slice() : rowBuffer.slice(lo),
      cursor: String(bufferHead),
    };
  }

  function nudge(): void {
    if (stopped || !started) return;
    if (!someoneListening() && recordSubs.size === 0) return;
    if (pending !== null) {
      nudged = true;
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    void runCycle();
  }

  function markJournalDisabled(): void {
    if (journalEnabledSeen) return;
    status = "disabled";
    checkpoint = 0;
    if (!warnings.some((entry) => entry.code === "journal_disabled")) {
      warnings.push({
        code: "journal_disabled",
        message:
          "the events journal has never recorded on this workspace: writes made without the journal flag (and out-of-band writers) are invisible to the feed",
        fix: "set BD_EVENTS_JOURNAL=1 on the backend's bd invocations, or enable the workspace with `bd config set events-journal true`",
      });
    }
  }

  /**
   * One tail cycle. At most one runs at a time: a call while one is in
   * flight rides the in-flight promise instead of stacking a new cycle, so
   * the cadence can never queue work up behind a slow journal.
   */
  function runCycle(): Promise<void> {
    if (pending !== null) return pending;
    pending = (async () => {
      /** Whether the cycle read rows: the tight cadence follows movement. */
      let moved = false;
      let failed = false;
      try {
        if (checkpoint === null) {
          // Start at the head: one probe read places the checkpoint past
          // everything that happened before this process existed. History
          // stays servable — a read anchors on its own cursor and tails the
          // journal directly — so the rows below the head are skipped here
          // rather than translated one spawn at a time.
          let probeFrom = 0;
          let probe = await deps.tail("0");
          if (stopped) return;
          if (probe.kind === "truncated") {
            // Retention cut the journal's start: say so, then read what it
            // still holds, or the rows below the head would stay unknown to
            // the ledger and the history.
            resetBufferedRows(probe.floor);
            for (const fn of truncatedSubs)
              fn({ floor: probe.floor, head: probe.head });
            probeFrom = Math.max(0, probe.floor - 1);
            probe = await deps.tail(String(probeFrom));
            if (stopped) return;
          }
          if (probe.kind === "records") {
            status = "live";
            // An empty records page still says the journal is enabled: it
            // answered the tail, it just has no rows yet. Only a tail that
            // names itself disabled may.
            journalEnabledSeen = true;
            // The probe read the journal whole: everything it saw is the
            // ledger's to know, whatever cursors readers bring later.
            for (const row of probe.events) observe(row);
            rawHead = probe.cursor;
            const head = Number(probe.cursor);
            recordBufferedRows(
              probeFrom,
              probe.events,
              Number.isSafeInteger(head) && head > 0 ? head : probeFrom,
            );
            checkpoint = Number.isSafeInteger(head) && head > 0 ? head : 0;
            moved = true;
            wakeWaiters();
            return;
          }
          if (probe.kind === "truncated") {
            status = "truncated";
            resetBufferedRows(probe.floor);
            rawHead = String(probe.head ?? probe.floor);
            checkpoint = Math.max(0, probe.floor - 1);
            moved = true;
            for (const fn of truncatedSubs)
              fn({ floor: probe.floor, head: probe.head });
            wakeWaiters();
            return;
          }
          markJournalDisabled();
          return;
        }
        const tailFrom = checkpoint;
        const page = await deps.tail(String(tailFrom));
        if (stopped) return;
        if (page.kind === "records") {
          status = "live";
          // A caught-up read is the journal answering, not the journal
          // being absent: only a tail that names itself disabled may say
          // this workspace never recorded.
          journalEnabledSeen = true;
          rawHead = page.cursor;
          const head = Number(page.cursor);
          recordBufferedRows(
            tailFrom,
            page.events,
            Number.isSafeInteger(head) && head >= 0 ? head : tailFrom,
          );
          moved = page.events.length > 0;
          // Every row feeds the move ledger first, whatever anyone listens
          // for: a stamped move must be known before a page of a reader
          // whose cursor sits above it asks whether that row spoke it. The
          // ledger read is metadata alone — no bd spawns — and the hold
          // below must not pin it: a held bare create waits on its
          // classification, not on the journal's word about the rows after
          // it.
          for (const row of page.events) observe(row);
          // Row classification serves this poller's own subscribers; the
          // feed's readers and the claim scans consume only the raw head.
          // With nobody listening, translating rows — and the enrichment
          // spawns a held bare create drags per cycle — is work nobody
          // asked for, so the loop just advances its checkpoint.
          const classify = eventSubs.size > 0;
          const hasRecordSubs = recordSubs.size > 0;
          for (const row of page.events) {
            if (hasRecordSubs) {
              const signal: JournalSignal = {
                seq: row.seq,
                op: row.op,
                issueId: row.issueId,
                actor: row.actor,
                issue: row.issue,
              };
              for (const fn of recordSubs) fn(signal);
            }
            if (!classify) {
              checkpoint = Math.max(checkpoint, row.seq);
              continue;
            }
            const outcome = await translator.translate(row);
            // A held row pins the checkpoint: its classification (a post, or
            // a plain issue) is decided on a later cycle, never skipped.
            if (outcome.kind === "hold") break;
            if (outcome.kind === "event") {
              for (const fn of eventSubs) fn(outcome.view);
            }
            checkpoint = Math.max(checkpoint, row.seq);
          }
          wakeWaiters();
          return;
        }
        if (page.kind === "truncated") {
          status = "truncated";
          resetBufferedRows(page.floor);
          rawHead = String(page.head ?? page.floor);
          checkpoint = Math.max(0, Math.max(checkpoint, page.floor - 1));
          moved = true;
          for (const fn of truncatedSubs)
            fn({ floor: page.floor, head: page.head });
          wakeWaiters();
          return;
        }
        markJournalDisabled();
        return;
      } catch (error) {
        // A failed read keeps the checkpoint and retries, further apart each
        // time; the consumer never crashes on one bad invocation. A second
        // failure in a row is no hiccup, and is said once.
        failed = true;
        if (
          failures > 0 &&
          !warnings.some((entry) => entry.code === "journal_unreadable")
        ) {
          warnings.push({
            code: "journal_unreadable",
            message: `the events journal could not be read: ${error instanceof Error ? error.message : String(error)}`,
            fix: "run `bd events tail --since 0 --json` in the tracker directory and fix what it reports",
          });
        }
      } finally {
        failures = failed ? failures + 1 : 0;
        pending = null;
        // If an in-process write landed while this cycle was running, coalesce
        // all writes during the cycle into one immediate follow-up tail instead
        // of sleeping out a full cadence interval (except after a failure,
        // where exponential backoff still applies).
        if (!stopped && !failed && nudged) {
          nudged = false;
          void runCycle();
        } else {
          nudged = false;
          // The loop self-schedules: a cycle that saw movement — or that has
          // anyone waiting on it — is followed by the tight cadence; a quiet
          // one nobody waits on drops to the idle cadence until a waiter or
          // a subscriber asks for freshness again.
          if (!stopped && started) scheduleNext(moved || someoneListening());
        }
      }
    })();
    return pending;
  }

  async function tick(): Promise<void> {
    while (pending !== null) await pending;
    if (!stopped) await runCycle();
  }

  function start(): void {
    if (stopped || started) return;
    started = true;
    if (deps.subscribeWrite !== undefined && unsubWrite === null) {
      unsubWrite = deps.subscribeWrite(() => nudge());
    }
    void runCycle();
    scheduleNext(true);
  }

  async function stop(): Promise<void> {
    stopped = true;
    nudged = false;
    unsubWrite?.();
    unsubWrite = null;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    for (const waiter of [...waiters]) release(waiter, false);
    status = "stopped";
  }

  function head(): string {
    return rawHead;
  }

  function noteAnswered(): void {
    journalEnabledSeen = true;
    if (!stopped) {
      status = "live";
    }
  }

  function waitBeyond(
    cursor: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const base = Number(cursor);
    const from = Number.isSafeInteger(base) ? base : 0;
    if (signal?.aborted || stopped || waitMs <= 0)
      return Promise.resolve(false);
    if (rawHeadNumber() > from) return Promise.resolve(true);
    // A waiter asks for freshness: the loop runs at the tight cadence again.
    if (!tightScheduled) scheduleNext(true);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        cursor: from,
        settle: resolve,
        timer: setTimeout(() => release(waiter, false), waitMs),
        signal,
        onAbort: () => release(waiter, false),
      };
      // A caller waits on this: it holds the process open until it settles,
      // which its wait bounds. Only the poll loop's own timer is unref'd.
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      // The head may have moved while the waiter was being built. It joins
      // the set first: release settles only the waiters it holds.
      waiters.add(waiter);
      if (rawHeadNumber() > from || stopped)
        release(waiter, rawHeadNumber() > from);
    });
  }

  function onRecord(fn: (signal: JournalSignal) => void): () => void {
    recordSubs.add(fn);
    if (!tightScheduled) scheduleNext(true);
    return () => recordSubs.delete(fn);
  }

  function onEvent(fn: (view: BoardEventView) => void): () => void {
    eventSubs.add(fn);
    if (!tightScheduled) scheduleNext(true);
    return () => eventSubs.delete(fn);
  }

  function onTruncated(
    fn: (info: { floor: number; head: number | null }) => void,
  ): () => void {
    truncatedSubs.add(fn);
    if (!tightScheduled) scheduleNext(true);
    return () => truncatedSubs.delete(fn);
  }

  return {
    get status() {
      return status;
    },
    get warnings() {
      return warnings;
    },
    get failing() {
      return failures > 0;
    },
    get waiting() {
      return waiters.size;
    },
    head,
    recordsAfter,
    nudge,
    noteAnswered,
    start,
    tick,
    stop,
    onRecord,
    onEvent,
    onTruncated,
    waitBeyond,
  };
}
