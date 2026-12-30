import type { BoardBinding, Caller, MessageView } from "@vercel/board";
import type { Access } from "@vercel/board/access";
import type { EngineChoice } from "../../bd/engine.ts";
import type {
  BdTransportClient,
  ServerTransportOptions,
} from "../../bd/server/transport.ts";
import type { BdResult } from "../../bd/transport.ts";
import type { WriteGate } from "../../model/metadata.ts";
import type {
  ActorAssignments,
  BdIssue,
  BdRunResult,
  LabelsApi,
  MessageAuthorIdentity,
  MessageMeta,
  MetadataCodec,
} from "../../model/types.ts";
import type { AttachmentResolver } from "../files.ts";

/**
 * A message's text bound, as Board holds it. Long text belongs in a file with
 * a short summary as the text; this backend keeps no files, so the long part
 * has nowhere to land.
 */
export const MESSAGE_TEXT_MAX = 10_000;

/** Protocol page sizes: what a read answers without a limit, and at most. */
export const CHANNELS_LIMIT_DEFAULT = 100;
export const CHANNELS_LIMIT_MAX = 500;
export const ACTORS_LIMIT_DEFAULT = 100;
export const ACTORS_LIMIT_MAX = 500;
export const THREADS_LIMIT_DEFAULT = 50;
export const THREADS_LIMIT_MAX = 500;
/** At most this many label conditions one label write may check. */
export const LABEL_CONDITIONS_MAX = 16;

/** The backend's own version, as discovery answers it. */
export const BACKEND_VERSION = "0.1.0";

/** The issue title a deleted message keeps: bd takes no empty one. */
export const DELETED_TITLE = "(deleted message)";

/** Where a board reached in-process answers as its URL when nothing else says. */
export const IN_PROCESS_URL = "http://in-process.board";

/**
 * A channel path: lowercase segments joined by `/`. Commas are excluded
 * because bd splits label arguments on commas, and the channel label carries
 * the whole path as its value.
 */
export const CHANNEL_PATTERN: RegExp =
  /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

export const SELF_ID_PATTERN: RegExp = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** An author record, exactly as views and writes carry it. */
export interface AuthorRecord {
  actor: string;
  principal: string;
  profile: string | null;
}

/** Who a caller is, normalized across board()'s two caller shapes. */
export interface RouteIdentity {
  /** The writing actor's id: the author record its writes carry. */
  actorId: string;
  /** The principal behind it: a profile and its principal-as-itself differ here. */
  principalId: string;
  /** The profile it writes through, or null for itself. */
  profile: string | null;
  /** What it may do now, already narrowed by its scope. */
  access: Access;
  /** When its credential expires, for `me`. */
  expiresAt: string | null;
  /** The display card its writes record, for the actors list and author views. */
  card: ActorCard;
}

/** An actor's display card, persisted beside its slug mapping. */
export interface ActorCard {
  actor: string;
  /** The canonical actor ID, preserved when `actor` is a sanitized slug. */
  actorId?: string;
  principal: string;
  profile: string | null;
  kind: string;
  handle: string;
  name: string;
  avatar: string | null;
  /** Who the actor acts through (a sync import's platform user speaks via its importer). */
  via?: { name: string; environment: string | null };
  /** The platform a platform user came in from, as their sync key names it. */
  platform?: string;
  /** The board person a sync import said this platform user is. */
  person?: string;
}

/** One bd issue row, as `bd list --json` carries it, read tolerantly. */
export interface IssueRow {
  issue: BdIssue;
  labels: string[];
  /** The backend-assigned sequence from the metadata blob, 0 when absent. */
  seq: number;
  /** bd's assignee slug (a task's live claim holder), null when unassigned. */
  assignee: string | null;
}

/** A row that decodes as a readable message: the issue, its labels, its metadata. */
export interface MessageEntry {
  row: IssueRow;
  meta: MessageMeta;
}

/** Options for the store every route group shares. */
export interface BoardStoreOptions {
  /**
   * Tracker workspace directory (bd's cwd for every local subprocess call).
   * Required for local mode; optional when `server` is configured.
   */
  dir?: string;
  /** Explicit bd binary path. Defaults to `bd` on PATH. */
  bdPath?: string;
  /** Explicit br (beads_rust) binary path, for a br tracker. Defaults to `br` on PATH. */
  brPath?: string;
  /**
   * Which CLI keeps the tracker: `bd`, `br`, or `auto` (the default), which
   * reads it off the tracker's `.beads/metadata.json`.
   */
  engine?: EngineChoice;
  /**
   * Opt-in Server-Authority HTTP/JSON transport configuration (or pre-built
   * `BdTransportClient`), routing tracker calls to a shared `bd serve` or
   * proxied Beads server instead of spawning local `bd` subprocesses.
   */
  server?: Omit<ServerTransportOptions, "actor"> & { actor?: string };
  /** Actor slug for writes made outside any caller's identity (probes, markers). */
  systemActor?: string;
  /** Label and metadata namespace override (several boards over one tracker). */
  namespace?: string;
  /**
   * Per-invocation bd bound, in ms. The sweep suite drives hung-bd
   * scenarios with a short one; production takes the transport's default.
   */
  timeoutMs?: number;
}

/** The persisted state: the actor map with cards, and the message sequence. */
export interface PersistedState {
  assignments: ActorAssignments;
  seq: number;
  stateIssueId: string | null;
  repliesTo: boolean;
}

/** What the thread routes call out to beside the store: the grants' half of a rename, and a post's files. */
export interface ThreadsHooks {
  /** Turns a post's attachment IDs into its files; without one, posts carry none. */
  attachments?: AttachmentResolver;
  /**
   * Called once a rename has checked its channel can move, before anything moves: judges the
   * grants' change and writes what changes no access, and answers the step to run after the move.
   */
  renameGrants?: (
    caller: Caller,
    rename: { from: string; to: string },
  ) => Promise<() => Promise<void>>;
}

/**
 * Everything the route groups share: the transport, the model pieces bound to
 * one namespace, the write gate, and the persisted state. Construction does no
 * I/O; the first route call initializes. Route groups for the event feed,
 * tasks, watchers, and sync records plug into this same store.
 */
export interface BoardStore {
  readonly transport: BdTransportClient;
  readonly codec: MetadataCodec;
  /** The caller-label API bound to this board's namespace. */
  readonly labels: LabelsApi;
  readonly gate: WriteGate;
  readonly systemActor: string;
  /** The board binding, once board() hands it over. */
  bind(binding: BoardBinding): void;
  binding(): BoardBinding | null;
  /** Version sanity, the replies-to capability probe, and the persisted state. */
  ensureReady(): Promise<void>;
  /** Run one bd invocation, optionally as a caller's mapped slug. */
  run(args: string[], actor?: string): Promise<BdResult>;
  /** Never-throwing runner shaped for capability probes. */
  probeRun(args: string[]): Promise<BdRunResult>;
  /**
   * bd issue rows for one list query (already JSON-decoded): closed issues
   * included and unlimited, unless `open` asks for the unclosed ones only.
   */
  rows(args: string[], options?: { open?: boolean }): Promise<IssueRow[]>;
  /** One issue row by id, or null when bd has none. */
  rowById(id: string): Promise<IssueRow | null>;
  /** The row decoded as a message, or null (absent, foreign, corrupt). */
  entryById(id: string): Promise<MessageEntry | null>;
  /** Batch lookup of message entries by id in one `bd list --id` spawn. */
  entriesByIds(ids: readonly string[]): Promise<Map<string, MessageEntry>>;
  /** Every message entry in one channel, in creation order. */
  channelEntries(channel: string): Promise<MessageEntry[]>;
  /** A message view for an entry, its author resolved from the persisted cards. */
  view(
    entry: MessageEntry,
  ): { ok: true; value: MessageView } | { ok: false; code: "not_found" };
  /** The persisted state (actor map, sequence counter, capability flags). */
  state(): PersistedState;
  /** Every persisted actor card on the board. */
  actorCards(): ActorCard[];
  /** Decode one persisted display card, or null when it is corrupt. */
  parseCard(raw: string | null): ActorCard | null;
  /** Map a caller to its slug, persisting the assignment and its display card. */
  mapIdentity(identity: RouteIdentity): Promise<string>;
  /** The author identity a bd actor slug belongs to, or null for an unmapped one. */
  authorForSlug(slug: string | null): MessageAuthorIdentity | null;
  /** Next message sequence: assigned in memory, persisted behind the state gate. */
  nextSeq(): Promise<number>;
  /**
   * Allocate `count` consecutive message sequences in a single state write;
   * returns the first sequence allocated (the caller owns `[first, first + count - 1]`).
   */
  nextSeqBatch(count: number): Promise<number>;
  /** Subscribe to channel renames (for typing/inbox synchronization). */
  onChannelRenamed(
    listener: (event: { from: string; to: string }) => void,
  ): () => void;
  /** Subscribe to new messages posted (for clearing typing and waking inboxes). */
  onMessagePosted(
    listener: (event: {
      message: MessageView;
      actorId: string;
      seq: number;
    }) => void,
  ): () => void;
  /** Emit a posted-message notification to registered in-process listeners. */
  notifyMessagePosted(event: {
    message: MessageView;
    actorId: string;
    seq: number;
  }): void;
}
