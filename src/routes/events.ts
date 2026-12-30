/**
 * The `events` route: the long-poll the board serves its SSE feed from.
 *
 * Contract (the protocol's event feed, served method-by-method):
 *   - `after` is a journal seq as a decimal string, or a message cursor: a
 *     message ID anchors the feed after that message's own post, and an
 *     empty messages page's composite boundary starts the feed. A page
 *     answers at once when records exist past it, otherwise it waits up to
 *     `wait` seconds (capped at the protocol's 300) and answers an empty
 *     page, releasing early the moment the journal head moves.
 *   - The page's `cursor` is the last journal seq examined, matched or not,
 *     so reading on from it never repeats and never rescans. Each event's
 *     own `cursor` is the seq it sits at.
 *   - Omitted `after` follows from the journal's true head at the read: the
 *     page answers the events that land from the call onward, never the
 *     history a lagging checkpoint would replay.
 *   - Hostile cursors are 400 `invalid_cursor`; a journal whose retention
 *     has cut below the requested cursor answers 400 `invalid_cursor` with
 *     a re-baseline hint — mid-poll included, never a hang; a journal that
 *     has never recorded answers an empty feed, and the poller carries the
 *     bind warning naming the fix.
 *   - `last` is refused as 501 `not_supported`: this feed reads forward
 *     only.
 *
 * Export shape: `createEventRoutes(deps)` builds the route bundle with zero
 * side effects — the orchestrator wires `events` into the backend's method
 * table and starts/stops `poller` with the backend's lifecycle.
 */
import {
  HttpError,
  type Backend,
  type BoardEventView,
  type Caller,
  type EventsPage,
} from "@vercel/board";
import type { BdEventsPage, BdJournalRecord } from "../bd/transport.ts";
import {
  createEventPoller,
  createEventTranslator,
  createMessageHistory,
  createMessageLoader,
  createMoveLedger,
  type AuthorLookup,
  type BdReadTransport,
  type EventPoller,
} from "../events/poller.ts";
import { decodeEventCursor } from "../model/cursors.ts";
import type { LabelsApi, MetadataCodec } from "../model/types.ts";
import {
  aheadOfJournal,
  createAnchorResolver,
  invalidAfter,
  truncatedAnswer,
} from "./events/anchors.ts";
import {
  callerContextOf,
  compileEventFilter,
  inputNeedsActorCards,
  type CompiledEventMatcher,
} from "./events/filters.ts";
import type { ActorCard } from "./threads.ts";
import { guardBdRoute } from "./unavailable.ts";

export { createAnchorResolver } from "./events/anchors.ts";
export {
  compileByFilter,
  compileMentionsFilter,
  matchesByFilter,
  matchesMentionsFilter,
  type CallerFilterContext,
} from "./events/filters.ts";

/** The protocol's long-poll ceiling, in seconds. */
const WAIT_CAP_SECONDS = 300;
/**
 * The quiet wait's re-poll cadence, and how a held row's re-read spaces
 * itself. The running poller is the wake source for a waiting read, so
 * this bounds idle latency, not throughput — and every tick is a bd spawn
 * against the tracker's lock, so it stays at a spawn rate the full suite's
 * many live backends can sustain (the watchers matcher idles at 1s).
 */
const DEFAULT_CADENCE_MS = 1_000;
/**
 * The quiet wait's safety re-poll, for out-of-band journal mutation. The
 * poller only wakes a reader when rows are APPENDED; retention pruning cuts
 * rows away silently, and a reader parked past the cut would otherwise
 * lapse quiet instead of answering its re-baseline error. Once per wait
 * window (not once per cadence) — this bounds detection, not latency.
 */
const SAFETY_QUIET_REPOLL_MS = 30_000;

/** The parsed events query board() hands the backend, exactly as served. */
export type EventsInput = Parameters<Backend["events"]>[1];

export interface EventRouteTransport extends BdReadTransport {
  /** The typed journal read after an opaque seq cursor. */
  tailEvents(cursor: string): Promise<BdEventsPage>;
  /** Optional hook notified when a journaled write lands in-process. */
  onWrite?(listener: () => void): () => void;
}

export interface EventRouteDeps {
  /** The bd transport: the only bd access this route gets. */
  transport: EventRouteTransport;
  codec: MetadataCodec;
  labels: LabelsApi;
  /** bd actor slug → the writer's identity card (the actor map). */
  authorFor?: AuthorLookup;
  /** Known actor cards, for expanding handles/IDs in `by` and `mentions` filters. */
  actorCards?: () => readonly ActorCard[];
  /** Journal re-read cadence while a long-poll waits (ms). */
  cadenceMs?: number;
  /** How long a bare create may wait for its metadata (ms). */
  holdMs?: number;
}

/** The route bundle: the protocol method plus the consumer behind it. */
export interface EventRoutes {
  events: (
    caller: Caller,
    input: EventsInput,
    signal: AbortSignal,
  ) => Promise<EventsPage>;
  poller: EventPoller;
}

const EMPTY_CARDS: readonly ActorCard[] = [];

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createEventRoutes(deps: EventRouteDeps): EventRoutes {
  const cadenceMs = deps.cadenceMs ?? DEFAULT_CADENCE_MS;
  const loader = createMessageLoader(deps);
  // The move ledger: which journal row speaks a stamped move. The poller
  // feeds it from its own tails (one synchronous tick also places it at
  // the anchor's service below), and every page this route walks claims
  // what it reads, so a cold walk's answers are its own first sights.
  const ledger = createMoveLedger(deps.codec);
  // What each message looked like before a row: a row is diffed against the
  // journal's own past, whoever reads it and however often.
  const rawHistory = createMessageHistory(deps);
  /** Shared create-row index fed by both poller ticks and page reads. */
  const postSeqs = new Map<string, number>();
  const history = {
    get through() {
      return rawHistory.through;
    },
    observe(row: BdJournalRecord) {
      if (row.op === "create" && !postSeqs.has(row.issueId)) {
        postSeqs.set(row.issueId, row.seq);
      }
      rawHistory.observe(row);
    },
    before(issueId: string, seq: number) {
      return rawHistory.before(issueId, seq);
    },
  };
  const subscribeWrite =
    typeof deps.transport.onWrite === "function"
      ? (fn: () => void) => deps.transport.onWrite!(fn)
      : undefined;
  const poller = createEventPoller({
    tail: (cursor) => deps.transport.tailEvents(cursor),
    loadMessage: loader,
    authorFor: deps.authorFor,
    labels: deps.labels,
    ledger,
    history,
    cadenceMs,
    holdMs: deps.holdMs,
    subscribeWrite,
  });
  // The route classifies rows at the reading caller's own cursor, so it
  // keeps its own diff state; the poller keeps the backend's.
  const translator = createEventTranslator({
    loadMessage: loader,
    authorFor: deps.authorFor,
    labels: deps.labels,
    codec: deps.codec,
    ledger,
    history,
    holdMs: deps.holdMs,
  });
  const resolveAnchor = createAnchorResolver(deps.transport, loader, postSeqs);

  /** A timeout that can be taken back: `lapsed` answers false once `ms` pass. */
  const lapseAfter = (
    ms: number,
  ): { lapsed: Promise<false>; cancel: () => void } => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lapsed = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    return { lapsed, cancel: () => clearTimeout(timer) };
  };

  /**
   * Makes the rows up to `cursor` known before a page past it is read. A
   * resume that beats the poller's first read would otherwise meet a move's
   * repeat before the row that made it, and changes with nothing to diff
   * against. After that read, a cursor still past the head is no cursor of
   * this journal's: following it would answer empty pages until the journal
   * grew that far. Returns true when a fresh `poller.tick()` ran.
   */
  async function catchUp(cursor: string): Promise<boolean> {
    const at = Number(cursor);
    if (at <= history.through) return false;
    await poller.tick();
    const head = Math.max(history.through, Number(poller.head()));
    if (poller.status === "live" && !poller.failing && at > head) {
      throw aheadOfJournal(cursor, head);
    }
    return true;
  }

  /** One journal read, classified and filtered at the caller's cursor. */
  async function readPage(
    cursor: string,
    getMatcher: () => CompiledEventMatcher,
    preferBuffer = false,
  ): Promise<
    | { kind: "page"; events: BoardEventView[]; cursor: string; held: boolean }
    | { kind: "truncated"; floor: number; head: number | null }
    | { kind: "disabled" }
  > {
    const base = decodeEventCursor(cursor);
    if (!base.ok) throw invalidAfter(cursor);
    const buffered = preferBuffer ? poller.recordsAfter(cursor) : null;
    let eventsList: BdJournalRecord[];
    if (buffered !== null) {
      eventsList = buffered.events;
    } else {
      const page = await deps.transport.tailEvents(cursor);
      // This read just proved the journal answers (a records page — an empty
      // one included). The loop tails independently and may still be saying
      // `disabled` off its own empty probe, so the fact travels: the status
      // is decided by what the journal has answered, not by who asked first.
      if (page.kind === "records") poller.noteAnswered();
      if (page.kind === "truncated") {
        return { kind: "truncated", floor: page.floor, head: page.head };
      }
      if (page.kind === "disabled") return { kind: "disabled" };
      for (const row of page.events) {
        ledger.observe(row);
        history.observe(row);
      }
      eventsList = page.events;
    }
    if (eventsList.length === 0) {
      return {
        kind: "page",
        events: [],
        cursor: String(base.value),
        held: false,
      };
    }
    const matches = getMatcher();
    const matched: BoardEventView[] = [];
    let advanced = base.value;
    let held = false;
    for (const row of eventsList) {
      if (row.seq <= advanced) continue;
      const outcome = await translator.translate(row);
      // A held row pins the cursor: a bare create may still become a post,
      // and the consumer must not skip past what it cannot yet classify.
      if (outcome.kind === "hold") {
        held = true;
        break;
      }
      advanced = row.seq;
      if (outcome.kind !== "event") continue;
      // A task-only row's view IS its first task event: the feed serves it
      // from `taskEvents`, or the event would land on the page twice.
      if (
        outcome.viewIsTaskEvent !== true &&
        matches(outcome.view, outcome.taskEvents?.[0]?.priorLabels)
      ) {
        matched.push(outcome.view);
      }
      for (const one of outcome.taskEvents ?? []) {
        if (matches(one.view, one.priorLabels)) {
          matched.push(one.view);
        }
      }
    }
    return { kind: "page", events: matched, cursor: String(advanced), held };
  }

  const events = async (
    caller: Caller,
    input: EventsInput,
    signal: AbortSignal,
  ): Promise<EventsPage> => {
    if (input.last !== undefined) {
      throw new HttpError(
        501,
        "not_supported",
        "this feed cannot be read from its end",
        { hint: "poll with `after` to follow the feed" },
      );
    }
    const requested = input.wait ?? 0;
    const waitMs =
      Math.min(Math.max(Math.floor(requested), 0), WAIT_CAP_SECONDS) * 1000;
    const deadline = Date.now() + waitMs;
    const needsCards = inputNeedsActorCards(input);
    let cachedCards: readonly ActorCard[] | null = null;
    let cachedMatcher: CompiledEventMatcher | null = null;
    const getMatcher = (): CompiledEventMatcher => {
      const cards = needsCards
        ? (deps.actorCards?.() ?? EMPTY_CARDS)
        : EMPTY_CARDS;
      if (cachedMatcher !== null && cachedCards === cards) {
        return cachedMatcher;
      }
      cachedCards = cards;
      cachedMatcher = compileEventFilter(input, callerContextOf(caller, cards));
      return cachedMatcher;
    };

    // Resolved lazily inside the loop so a bd hiccup during anchor
    // resolution retries on cadence like any other read; a hostile cursor
    // (an HttpError) throws at once and never waits.
    let cursor: string | null = null;
    /** The caller's own anchor, once resolved: what the probe re-checks. */
    let anchor: string | null = null;
    /** True immediately after a poller wake or catch-up tick so buffered rows are reused. */
    let preferPollerBuffer = false;
    /** True right after an after-less head tick confirmed 0 rows sit past `cursor`. */
    let skipInitialRead = false;

    for (;;) {
      const status = poller.status;
      if (signal.aborted || status === "stopped") {
        return { events: [], cursor: cursor ?? input.after ?? poller.head() };
      }
      if (cursor === null) {
        try {
          if (input.after === undefined) {
            // An after-less read follows from the journal's own head right
            // now — not from wherever this consumer's checkpoint happens to
            // sit. A synchronous tick places both the move ledger and the
            // poller's head at the current journal head in one read; since we
            // literally just read to that head, skip the redundant immediate
            // tailEvents(cursor) spawn and park directly on waitBeyond().
            await poller.tick();
            if (poller.status === "live" && !poller.failing) {
              cursor = poller.head();
              skipInitialRead = true;
            } else {
              const headPage = await deps.transport.tailEvents(poller.head());
              if (headPage.kind === "records") {
                poller.noteAnswered();
                for (const row of headPage.events) {
                  ledger.observe(row);
                  history.observe(row);
                }
                cursor = headPage.cursor;
                skipInitialRead = true;
              } else {
                cursor = poller.head();
              }
            }
          } else {
            const access = callerContextOf(caller, EMPTY_CARDS).access;
            const resolved = await resolveAnchor(input.after, access);
            const ticked = await catchUp(resolved);
            cursor = resolved;
            preferPollerBuffer = ticked;
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (Date.now() >= deadline) throw error;
          await sleepAbortable(
            Math.min(cadenceMs, deadline - Date.now()),
            signal,
          );
          continue;
        }
        anchor = cursor;
      }
      let page: Awaited<ReturnType<typeof readPage>>;
      if (skipInitialRead) {
        skipInitialRead = false;
        page = { kind: "page", events: [], cursor, held: false };
      } else {
        try {
          page = await readPage(cursor, getMatcher, preferPollerBuffer);
          preferPollerBuffer = false;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          // A failed read retries on cadence until the wait runs out: bd
          // pays engine startup per call, and one refusal is not fatal.
          if (Date.now() >= deadline) throw error;
          await sleepAbortable(
            Math.min(cadenceMs, deadline - Date.now()),
            signal,
          );
          continue;
        }
      }
      if (page.kind === "truncated") {
        throw truncatedAnswer(cursor, page.floor, page.head);
      }
      if (page.kind === "disabled") {
        // A never-enabled journal is an empty feed, not an error, and the
        // poller carries the bind warning naming the fix. The read itself
        // behaves like an empty page, so a from-the-start long-poll still
        // waits for the first journaled write instead of answering early.
        page = { kind: "page", events: [], cursor, held: false };
      }
      if (page.events.length > 0) {
        return { events: page.events, cursor: page.cursor };
      }
      // A held row keeps the caller anchored: the page it belongs to is
      // decidable on a later read, so the wait continues from the same
      // cursor instead of skipping past it.
      cursor = page.cursor;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { events: [], cursor };
      // The running poller is the wake source: it tails the journal on its
      // own cadence and releases this read the moment the head moves past
      // the cursor, so a waiting read spends no bd reads of its own. The
      // cadence sleep is only the fallback — a poller that is not running
      // (or still placing its first checkpoint) — and the re-read a held
      // row wants stays on the cadence too, bounded by the hold window.
      // A quiet wait lapses on the slow safety re-poll instead: the poller
      // cannot wake anyone for a write that was PRUNED away, so the wait
      // must check for that out-of-band cut itself, once per window.
      const held = page.held || poller.status === "idle";
      // Whichever side loses the race is let go: a waiter left behind would
      // sit on the poller (and its timer on the process) until the whole
      // wait's deadline, once per pass through this loop.
      const done = new AbortController();
      const wake = poller.waitBeyond(
        cursor,
        remaining,
        AbortSignal.any([signal, done.signal]),
      );
      const lapse = lapseAfter(
        held
          ? Math.min(cadenceMs, remaining)
          : Math.min(SAFETY_QUIET_REPOLL_MS, remaining),
      );
      const woken = await Promise.race([wake, lapse.lapsed]);
      lapse.cancel();
      done.abort();
      // A real wake means the poller just tailed new rows past `cursor` into
      // its in-memory ring buffer; reuse them directly on the next readPage
      // unless a bare create is held (which needs a live as-now check).
      preferPollerBuffer = woken && !held;
      // The safety lapse (not a wake, not a stop) re-checks the caller's
      // own anchor: bd refuses a read below the retained window, and that
      // refusal is this poll's typed re-baseline answer. A real wake skips
      // it — the delivering read refuses on its own when the floor rose
      // past the cursor.
      if (
        !held &&
        !woken &&
        !signal.aborted &&
        poller.status !== "stopped" &&
        anchor !== null
      ) {
        try {
          const probed = await deps.transport.tailEvents(anchor);
          if (probed.kind === "truncated") {
            throw truncatedAnswer(anchor, probed.floor, probed.head);
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          // Any other probe failure is a bd hiccup the next read retries.
        }
      }
    }
  };

  return {
    // A bd failure the route itself declines to classify (journal truncation
    // is already a typed 400 above) answers typed 503 `unavailable` here,
    // naming the fix — never a raw transport error after the wait.
    events: guardBdRoute(events),
    poller,
  };
}
