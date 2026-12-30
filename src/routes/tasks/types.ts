import type { Caller, MessageView } from "@vercel/board";
import type { Access } from "@vercel/board/access";
import type { EventPoller } from "../../events/poller.ts";
import type { BdIssue, MessageMeta } from "../../model/types.ts";
import type { AttachmentResolver } from "../files.ts";
import type { BoardStore } from "../threads.ts";
import type { TaskRecord, TaskState } from "../../tasks/record.ts";

/** The protocol's long-poll ceiling, in seconds, and the safety re-poll. */
export const WAIT_CAP_SECONDS = 300;
export const SAFETY_REPOLL_MS = 30_000;

/**
 * A move stamp's delivery: how many bounded attempts the trailing write
 * gets (the transport's own lock retries ride inside each), how long the
 * retries space themselves (× the attempt number), and the typed loss that
 * answers when none lands.
 */
export const STAMP_ATTEMPTS = 3;
export const STAMP_RETRY_BACKOFF_MS = 250;

/** Leases: what a claim gets without asking. The accepted band lives with the record. */
export const LEASE_DEFAULT_S = 900;

/** A task's own bounds, matching the protocol's reference board. */
export const TASK_NEEDS_MAX = 20;
export const TASK_BATCH_MAX = 100;
export const NEEDS_WALK_MAX = 500;
export const FROM_MAX = 32;
export const TASK_NOTE_MAX = 1000;
export const TASK_KIND_MAX = 64;
export const TASK_KEY_MAX = 200;
export const TASK_TEXT_MAX = 10_000;

/** An actor id is `<where it's from>:<who>`; a handle is anything else. */
export const ACTOR_ID_PATTERN: RegExp = /^[^\s:]+:\S+$/;

/** The open states a plain list answers; a lapsed claim reads as ready. */
export const OPEN_STATES: readonly TaskState[] = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
];

/** One bd list row, decoded tolerantly, with what tasks read. */
export interface TaskRow {
  id: string;
  title: string;
  description: string | undefined;
  status: string;
  assignee: string | null;
  labels: string[];
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  seq: number;
}

/** A row that decodes as a task: its message metadata and its task record. */
export interface TaskEntry {
  row: TaskRow;
  meta: MessageMeta;
  task: TaskRecord;
}

/** A task row as the threads routes build them, so views build from either. */
export interface TaskIssueRow {
  issue: BdIssue;
  labels: string[];
  seq: number;
  assignee: string | null;
}

/** Who a caller is, normalized across board()'s two caller shapes. */
export interface RouteIdentity {
  actorId: string;
  principalId: string;
  /** The profile it writes through, or null for itself. */
  profile: string | null;
  access: Access;
  handle: string;
  /**
   * Whether the board resolved this caller itself (a verified principal
   * with grants), as opposed to a deployment profile naming itself: only
   * the former's `manage` reaches past task ownership.
   */
  resolved: boolean;
  /** When its credential expires, for the author cards writes carry. */
  expiresAt: string | null;
  card: {
    actor: string;
    actorId?: string;
    principal: string;
    profile: string | null;
    kind: string;
    handle: string;
    name: string;
    avatar: string | null;
    via?: { name: string; environment: string | null };
    platform?: string;
    person?: string;
  };
}

/** What one claim answers, once. */
export interface TaskClaim {
  epoch: number;
  token: string;
  until: string;
}

/** The batch a request made before it, when the id names one. */
export interface BatchRecord {
  owner: string;
  request: string | null;
  channel: string;
  fingerprint: string;
  ids: string[];
}

/** A task event that can reach actor inboxes (`assigned` or `ready`). */
export interface TaskNewsEvent {
  kind: "assigned" | "ready";
  thread: string;
  channel: string;
  /** Who the task was assigned to at the moment of the event, or null. */
  for: string | null;
  /** The actor whose write triggered the news. */
  by: string;
  at: string;
  /** Strictly monotonic board sequence allocated via `store.nextSeq()`. */
  seq: number;
}

export interface TaskRoutesDeps {
  /** The board store: transport, codec, write gate, persisted state. */
  store: BoardStore;
  /**
   * The journal poller, for waking claim scans: any journaled write moves
   * its head, and a waiting claim rescans as soon as it does. Without it
   * the safety re-poll still bounds the wait.
   */
  poller?: Pick<EventPoller, "waitBeyond" | "head">;
  /** Optional listener for task inbox news (`assigned` / `ready`). */
  onTaskNews?: (event: TaskNewsEvent) => void;
  /** Turns a new task's attachment IDs into the files its root carries. */
  attachments?: AttachmentResolver;
  /**
   * Handed the routes' teardown once, as they are built: it ends the lease
   * timers, the heartbeats, and the waiting claims. For the backend's close.
   */
  registerStop?: (stop: () => void) => void;
}

/** The wake surface a waiting claim scan uses. */
export type Wake = NonNullable<TaskRoutesDeps["poller"]>;

export type TaskCaller = Caller;
export type TaskMessageView = MessageView;
