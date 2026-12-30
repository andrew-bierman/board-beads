import type { BoardEventView, MessageView } from "@vercel/board";
import type {
  BdEventsPage,
  BdJournalRecord,
  BdResult,
} from "../../bd/transport.ts";
import type {
  LabelsApi,
  MessageAuthorIdentity,
  MetadataCodec,
} from "../../model/types.ts";

/** Why the journal cannot currently serve a faithful feed. */
export interface JournalWarning {
  code: "journal_disabled" | "journal_unreadable";
  message: string;
  /** The operator fix, naming the flag that turns journaling on. */
  fix: string;
}

/** The poller's lifecycle state. */
export type PollerStatus =
  "idle" | "live" | "disabled" | "truncated" | "stopped";

/** The raw wake signal one journal row fans out to subscribers. */
export interface JournalSignal {
  seq: number;
  op: string;
  issueId: string;
  actor: string;
  /** The issue as the row's write left it (bd's own snapshot), when it carries one. */
  issue?: unknown;
}

/** What one journal row classifies as. */
export interface TranslatedEvent {
  view: BoardEventView;
  /**
   * Task-state events ride the feed only: watchers and syncs hear message
   * changes, and a task's state moves are the feed's to carry.
   */
  feedOnly?: boolean;
  /**
   * The message's labels as this row found them, when the event is a task's
   * state move: the feed matches a label filter on the labels before the
   * event or after it, so a `board.task=ready` feed still shows the claim
   * whose message left `ready`.
   */
  priorLabels?: MessageView["labels"];
}

export type RowOutcome =
  | {
      kind: "event";
      /** The row's message event, or — on a task-only row — its first task event. */
      view: BoardEventView;
      /**
       * True when `view` IS the first of `taskEvents` (a task-only row): the
       * feed serves it from `taskEvents` alone, or it would answer twice.
       */
      viewIsTaskEvent?: boolean;
      /**
       * The task-state events the row's diff carries (created, ready,
       * claimed, blocked, unblocked, needs_changed, expired, …), beside the
       * message event. The feed serves them; nothing else consumes them.
       */
      taskEvents?: TranslatedEvent[];
    }
  | { kind: "noop" }
  | { kind: "skip" }
  | { kind: "hold" };

/** How the translator resolves a bd actor slug to the writer's identity. */
export type AuthorLookup = (
  slug: string | null,
) => MessageAuthorIdentity | null;

export interface TranslatorDeps {
  /**
   * The issue a row names, as the row's own snapshot when it carries one
   * (the write's exact truth, no spawns), else as it stands now — or null
   * when it is gone or not a message.
   */
  loadMessage: (
    issueId: string,
    row?: BdJournalRecord,
  ) => Promise<MessageView | null>;
  authorFor?: AuthorLookup;
  /**
   * The label decoder, for reading a row's own snapshot: bd attaches the
   * labels a write left behind, and replayed walks classify from them
   * instead of the issue's present. Without it, every row reads as-now.
   */
  labels?: LabelsApi;
  /**
   * The metadata codec, for reading a task write's own stamped move (the
   * events the feed carries for it). Without it, a row carries no task
   * events.
   */
  codec?: MetadataCodec;
  /**
   * The move ledger (see `createMoveLedger`): what decides which row of the
   * journal speaks a stamped move. Without it, every nonce-paired row
   * speaks — the cold walk's own first sights decide.
   */
  ledger?: MoveLedger;
  /**
   * What each issue looked like before a row (see `createMessageHistory`).
   * Without it, a row is diffed against the last one this consumer read.
   */
  history?: MessageHistory;
  /** How long a bare create may wait for its metadata to land (ms). */
  holdMs?: number;
}

export interface EventTranslator {
  /**
   * Classifies one journal row at the reader's cursor. Rows are handed in
   * in journal order per read; a row's answer is its own word, with no
   * page-relative state — which row speaks a stamped move is the ledger's
   * journal-absolute fact, not this page's.
   */
  translate(row: BdJournalRecord): Promise<RowOutcome>;
}

/** The transport surface enrichment reads through: the bd module's own. */
export interface BdReadTransport {
  run(
    args: readonly string[],
    options?: {
      extraEnv?: Readonly<Record<string, string>>;
      omitEnv?: readonly string[];
    },
  ): Promise<BdResult>;
}

export interface EnrichmentDeps {
  transport: BdReadTransport;
  codec: MetadataCodec;
  labels: LabelsApi;
  authorFor?: AuthorLookup;
}

/**
 * The move ledger: where each stamped move's nonce was first seen, per
 * issue, so the journal's own rows decide who speaks a move — not the page
 * a reader happens to walk.
 */
export interface MoveLedger {
  /**
   * Record `seq` as where `nonce` was first seen on `issueId`, and answer
   * whether this seq IS that first sighting: true for the row that
   * introduced the move, false for any later row wearing it. Concurrent
   * readers of one row both get true.
   */
  claim(issueId: string, nonce: string, seq: number): boolean;
  /** Record every stamped move a journal row's snapshot carries. */
  observe(row: BdJournalRecord): void;
}

/** What a diff needs of the message as it stood before a row. */
export type PriorState = Pick<
  MessageView,
  "id" | "thread" | "deleted" | "revision" | "labels" | "reactions"
> & {
  /** The text, fingerprinted: a diff only asks whether it changed. */
  text: string;
};

/** One issue as a journal row left it. */
export interface HistoryEntry {
  seq: number;
  /**
   * True while the write that made the message is still landing: its bare
   * create, and a task's rows before its first stamped move. What those rows
   * change was already said by `message.posted`.
   */
  setup: boolean;
  /** The message, or null while the issue is a bare create. */
  state: PriorState | null;
}

/**
 * Each message's states in journal order, so a row is diffed against the
 * row before it and not against whatever some reader classified last. Every
 * reader, retry, and restarted process then hears the same event for a row.
 *
 * Rows go in by journal order: the poller reads the journal from its start,
 * and a page read past the poller adds its own rows. A row already in is
 * ignored, and one that leaves the state as it was takes no memory.
 */
export interface MessageHistory {
  observe(row: BdJournalRecord): void;
  /** The issue as it stood before the row at `seq`, or null when unknown. */
  before(issueId: string, seq: number): HistoryEntry | null;
  /** The newest seq observed: 0 before any. */
  readonly through: number;
}

/** A channel rename record stamped onto the backend state issue's metadata. */
export interface ChannelRenameRecord {
  n: string;
  from: string;
  to: string;
  by: MessageView["by"];
}

export interface EventPollerDeps extends TranslatorDeps {
  /** The typed journal read (the transport's tailEvents). */
  tail: (cursor: string) => Promise<BdEventsPage>;
  /** How often a running poller re-tails (ms). */
  cadenceMs?: number;
  /**
   * The move ledger, fed every row this loop tails — so a stamped move is
   * known to the journal's readers before any page of theirs asks after
   * it, whatever cursor they read from.
   */
  ledger?: MoveLedger;
  /**
   * Optional subscription for in-process journaled writes (e.g.
   * `transport.onWrite`), used to nudge a started poller immediately instead
   * of waiting for the next cadence timer tick.
   */
  subscribeWrite?: (fn: () => void) => () => void;
}

export interface EventPoller {
  readonly status: PollerStatus;
  /** Warnings observed so far, newest last; the disabled fix names the flag. */
  readonly warnings: readonly JournalWarning[];
  /** Whether the newest tail cycle failed to read the journal. */
  readonly failing: boolean;
  /** How many `waitBeyond` calls are still waiting on the head. */
  readonly waiting: number;
  /** The newest journal seq seen raw, as a cursor string; "0" before any. */
  head(): string;
  /**
   * Return the contiguous raw journal records strictly after `cursor` already
   * held in the poller's bounded ring buffer, or null when the cursor is not
   * covered (or no newer rows are buffered yet). Lets woken SSE/long-poll
   * readers consume freshly-polled rows without spawning duplicate `events tail`
   * subprocesses.
   */
  recordsAfter(
    cursor: string,
  ): { events: BdJournalRecord[]; cursor: string } | null;
  /**
   * Hint that a journaled write just landed in-process: if the poller is
   * running and at least one waiter or subscriber is listening, triggers an
   * immediate tail cycle instead of waiting out the cadence timer.
   */
  nudge(): void;
  /** Begin the background tail loop. Nothing runs before this. */
  start(): void;
  /**
   * One tail cycle, synchronously awaited: the deterministic probe. A cycle
   * already running when this is called is waited out first, so the call
   * ends with a full cycle that read the journal no earlier than the call —
   * never a silent no-op.
   */
  tick(): Promise<void>;
  /** Stop the loop, release every waiter, and settle as stopped. */
  stop(): Promise<void>;
  onRecord(fn: (signal: JournalSignal) => void): () => void;
  onEvent(fn: (view: BoardEventView) => void): () => void;
  onTruncated(
    fn: (info: { floor: number; head: number | null }) => void,
  ): () => void;
  /**
   * Resolves true once the journal head has moved past `cursor`, false on
   * timeout, abort, or stop. This is the long-poll's early release.
   */
  waitBeyond(
    cursor: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Records that the journal has ANSWERED a read (a records page, empty
   * included). The feed's reads tail the journal independently of this
   * loop, so a successful read is proof the workspace records, and a
   * loop still saying `disabled` is behind the facts. Only a tail that
   * names itself disabled, with no answering read ever seen, means that.
   */
  noteAnswered(): void;
}
