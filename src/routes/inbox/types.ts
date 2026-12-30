import type {
  InboxChange,
  InboxReason,
  InboxTaskNews,
  ProtocolMethods,
} from "@vercel/board";
import type { TaskNewsEvent } from "../tasks.ts";
import type { BoardStore } from "../threads.ts";

export const INBOX_LIMIT_DEFAULT = 50;
export const INBOX_LIMIT_MAX = 500;
export const INBOX_LOOK_MAX = 500;
export const UNREAD_CAP = 1000;
export const LOG_CAP = 100;
export const MENTIONS_PER_POST_MAX = 50;
export const ACTOR_ID_SHAPE: RegExp = /^[a-z][a-z0-9_-]*:[^\s]{1,200}$/i;
export const WAIT_CAP_S = 300;
export const TIMER_MAX_MS: number = 2 ** 31 - 1;
/**
 * How long the news must be quiet before it is written to the tracker unasked,
 * and the longest any of it waits: a write in the middle of a busy spell holds
 * up whoever is reading or posting then.
 */
export const SETTLE_MS = 10_000;
export const SETTLE_MAX_MS = 30_000;
/**
 * What all readers' inboxes, or all readers' follows, may take together. Each
 * kind is one state document, which refuses to grow past 56,000: over this,
 * the oldest entries go, so one full inbox never stops everyone's.
 */
export const DOCUMENT_BUDGET = 50_000;
/** Trimming goes this far under the budget, so it isn't every write's work. */
export const DOCUMENT_TRIMMED = 45_000;
/** What a full document keeps of each reader's log, and of each item's unread messages. */
export const TRIMMED_LOG = 10;
export const TRIMMED_UNREAD = 100;

export const REASONS: readonly InboxReason[] = [
  "mention",
  "task",
  "thread",
  "channel",
  "added",
];

export type InboxRouteTable = Pick<
  ProtocolMethods,
  | "inboxItems"
  | "inboxEvents"
  | "addInboxItem"
  | "removeInboxItem"
  | "markInboxItem"
  | "snoozeInboxItem"
  | "follow"
  | "unfollow"
  | "follows"
>;

export interface InboxRouteDeps {
  store: BoardStore;
}

export interface InboxRoutes {
  routes: InboxRouteTable;
  /** Handle a task `assigned` or `ready` notification. */
  onTaskNews: (event: TaskNewsEvent) => void;
  /**
   * Write the news still held in memory to the tracker now. With nothing
   * held, it makes no tracker call.
   */
  flush: () => Promise<void>;
  /** Detach listeners when closing. Writes nothing: `flush` first. */
  stop: () => void;
}

export interface UnreadRef {
  id: string;
  seq: number;
}

export interface StoredTaskNews {
  news: InboxTaskNews;
  atSeq: number;
}

export interface StoredInboxItem {
  reader: string;
  thread: string;
  message: string | null;
  channel: string;
  reasons: InboxReason[];
  readSeq: number;
  unread: UnreadRef[];
  task: StoredTaskNews | null;
  snoozed: number | null;
  at: number;
  order: number;
  version: number;
  change: InboxChange;
  came: { version: number; change: "arrived" | "woke" } | null;
}

export interface StoredLogEntry {
  version: number;
  type: "item" | "removed";
  thread: string;
  message: string | null;
  channel: string;
  change?: InboxChange;
}

export interface ReaderInboxState {
  version: number;
  items: Record<string, StoredInboxItem>;
  log: StoredLogEntry[];
}

export interface ChannelFollow {
  at: number;
  order: number;
}

export interface ThreadFollow {
  by: "asked" | "posted" | "mentioned";
  at: number;
  order: number;
}

export interface ReaderFollowState {
  orderSeq: number;
  channels: Record<string, ChannelFollow>;
  threads: Record<string, ThreadFollow>;
  left: Record<string, true>;
}
