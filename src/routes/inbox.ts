/**
 * Actor inboxes and follows: `inboxItems`, `inboxEvents`, `addInboxItem`,
 * `removeInboxItem`, `markInboxItem`, `snoozeInboxItem`, `follow`, `unfollow`,
 * `follows`.
 *
 * State persists in beads via `PersistedStore` (`reader_inbox` and
 * `reader_follows` state documents, keyed by reader actor ID) with an
 * in-memory cache and per-reader wakeups so long-polling `inboxEvents` wakes
 * immediately on arrivals, mutations, and snooze expiries without polling bd.
 */
import {
  HttpError,
  type Caller,
  type FollowView,
  type InboxChange,
  type InboxEventView,
  type InboxEventsPage,
  type InboxItemView,
  type InboxPage,
  type InboxReason,
  type InboxTaskNews,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import { mentionedActors } from "@vercel/board/schemas";
import type { Access } from "@vercel/board/access";
import type { JsonValue } from "../model/types.ts";
import {
  createPersistedStore,
  routeCallerOf,
  type PersistedStore,
  type RouteCaller,
} from "../state/persisted.ts";
import type { TaskNewsEvent } from "./tasks.ts";
import type { BoardStore, MessageEntry } from "./threads.ts";
import { guardBdRoutes } from "./unavailable.ts";

const INBOX_LIMIT_DEFAULT = 50;
const INBOX_LIMIT_MAX = 500;
const INBOX_LOOK_MAX = 500;
const UNREAD_CAP = 1000;
const LOG_CAP = 100;
const MENTIONS_PER_POST_MAX = 50;
const ACTOR_ID_SHAPE = /^[a-z][a-z0-9_-]*:[^\s]{1,200}$/i;
const WAIT_CAP_S = 300;
const TIMER_MAX_MS = 2 ** 31 - 1;
/**
 * How long the news must be quiet before it is written to the tracker unasked,
 * and the longest any of it waits: a write in the middle of a busy spell holds
 * up whoever is reading or posting then.
 */
const SETTLE_MS = 10_000;
const SETTLE_MAX_MS = 30_000;
/**
 * What all readers' inboxes, or all readers' follows, may take together. Each
 * kind is one state document, which refuses to grow past 56,000: over this,
 * the oldest entries go, so one full inbox never stops everyone's.
 */
const DOCUMENT_BUDGET = 50_000;
/** Trimming goes this far under the budget, so it isn't every write's work. */
const DOCUMENT_TRIMMED = 45_000;
/** What a full document keeps of each reader's log, and of each item's unread messages. */
const TRIMMED_LOG = 10;
const TRIMMED_UNREAD = 100;

const REASONS: readonly InboxReason[] = [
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

interface UnreadRef {
  id: string;
  seq: number;
}

interface StoredTaskNews {
  news: InboxTaskNews;
  atSeq: number;
}

interface StoredInboxItem {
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

interface StoredLogEntry {
  version: number;
  type: "item" | "removed";
  thread: string;
  message: string | null;
  channel: string;
  change?: InboxChange;
}

interface ReaderInboxState {
  version: number;
  items: Record<string, StoredInboxItem>;
  log: StoredLogEntry[];
}

interface ChannelFollow {
  at: number;
  order: number;
}

interface ThreadFollow {
  by: "asked" | "posted" | "mentioned";
  at: number;
  order: number;
}

interface ReaderFollowState {
  orderSeq: number;
  channels: Record<string, ChannelFollow>;
  threads: Record<string, ThreadFollow>;
  left: Record<string, true>;
}

function keyOf(thread: string, message: string | null): string {
  return message === null ? `t:${thread}` : `m:${message}`;
}

function isUnread(item: StoredInboxItem): boolean {
  return item.unread.length > 0 || item.task !== null;
}

function withReasons(
  current: readonly InboxReason[],
  more: readonly InboxReason[],
): InboxReason[] {
  return REASONS.filter(
    (reason) => current.includes(reason) || more.includes(reason),
  );
}

function covers(followed: string, channel: string): boolean {
  if (followed.endsWith("/")) {
    return channel === followed.slice(0, -1) || channel.startsWith(followed);
  }
  return channel === followed;
}

function namedChannel(followed: string): string {
  return followed.endsWith("/") ? followed.slice(0, -1) : followed;
}

function parseDecimalCursor(raw: string, what: string): number {
  if (!/^\d{1,15}$/.test(raw)) {
    throw new HttpError(
      400,
      "invalid_cursor",
      `${raw} isn't ${what} on this board`,
    );
  }
  return Number(raw);
}

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function notFound(message: string, code: string): HttpError {
  return new HttpError(404, code, message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function decodeInboxState(raw: Record<string, JsonValue>): ReaderInboxState {
  const version =
    typeof raw.version === "number" && Number.isSafeInteger(raw.version)
      ? raw.version
      : 0;
  const items: Record<string, StoredInboxItem> = {};
  const rawItems = asObject(raw.items);
  if (rawItems !== null) {
    for (const [k, v] of Object.entries(rawItems)) {
      const obj = asObject(v);
      if (obj === null) continue;
      if (
        typeof obj.reader !== "string" ||
        typeof obj.thread !== "string" ||
        typeof obj.channel !== "string"
      ) {
        continue;
      }
      const unread: UnreadRef[] = [];
      if (Array.isArray(obj.unread)) {
        for (const u of obj.unread) {
          const uo = asObject(u);
          if (
            uo !== null &&
            typeof uo.id === "string" &&
            typeof uo.seq === "number"
          ) {
            unread.push({ id: uo.id, seq: uo.seq });
          }
        }
      }
      const reasons: InboxReason[] = Array.isArray(obj.reasons)
        ? obj.reasons.filter(
            (r): r is InboxReason =>
              typeof r === "string" &&
              (REASONS as readonly string[]).includes(r),
          )
        : [];
      const rawTask = asObject(obj.task);
      const task: StoredTaskNews | null =
        rawTask !== null &&
        (rawTask.news === "assigned" || rawTask.news === "ready") &&
        typeof rawTask.atSeq === "number"
          ? { news: rawTask.news, atSeq: rawTask.atSeq }
          : null;
      const rawCame = asObject(obj.came);
      const came: StoredInboxItem["came"] =
        rawCame !== null &&
        typeof rawCame.version === "number" &&
        (rawCame.change === "arrived" || rawCame.change === "woke")
          ? { version: rawCame.version, change: rawCame.change }
          : null;
      items[k] = {
        reader: obj.reader,
        thread: obj.thread,
        message: typeof obj.message === "string" ? obj.message : null,
        channel: obj.channel,
        reasons,
        readSeq: typeof obj.readSeq === "number" ? obj.readSeq : 0,
        unread,
        task,
        snoozed: typeof obj.snoozed === "number" ? obj.snoozed : null,
        at: typeof obj.at === "number" ? obj.at : 0,
        order: typeof obj.order === "number" ? obj.order : 0,
        version: typeof obj.version === "number" ? obj.version : 0,
        change:
          typeof obj.change === "string"
            ? (obj.change as InboxChange)
            : "arrived",
        came,
      };
    }
  }
  const log: StoredLogEntry[] = [];
  if (Array.isArray(raw.log)) {
    for (const entry of raw.log) {
      const obj = asObject(entry);
      if (
        obj === null ||
        typeof obj.version !== "number" ||
        (obj.type !== "item" && obj.type !== "removed") ||
        typeof obj.thread !== "string" ||
        typeof obj.channel !== "string"
      ) {
        continue;
      }
      log.push({
        version: obj.version,
        type: obj.type,
        thread: obj.thread,
        message: typeof obj.message === "string" ? obj.message : null,
        channel: obj.channel,
        ...(typeof obj.change === "string"
          ? { change: obj.change as InboxChange }
          : {}),
      });
    }
  }
  return { version, items, log };
}

function encodeInboxState(state: ReaderInboxState): Record<string, JsonValue> {
  const items: Record<string, JsonValue> = {};
  for (const [k, item] of Object.entries(state.items)) {
    items[k] = {
      reader: item.reader,
      thread: item.thread,
      message: item.message,
      channel: item.channel,
      reasons: [...item.reasons],
      readSeq: item.readSeq,
      unread: item.unread.map((u) => ({ id: u.id, seq: u.seq })),
      task:
        item.task === null
          ? null
          : { news: item.task.news, atSeq: item.task.atSeq },
      snoozed: item.snoozed,
      at: item.at,
      order: item.order,
      version: item.version,
      change: item.change,
      came:
        item.came === null
          ? null
          : { version: item.came.version, change: item.came.change },
    };
  }
  const log: JsonValue[] = state.log.slice(-LOG_CAP).map((entry) => ({
    version: entry.version,
    type: entry.type,
    thread: entry.thread,
    message: entry.message,
    channel: entry.channel,
    ...(entry.change !== undefined ? { change: entry.change } : {}),
  }));
  return {
    version: state.version,
    items,
    log,
  };
}

function decodeFollowState(raw: Record<string, JsonValue>): ReaderFollowState {
  const orderSeq =
    typeof raw.orderSeq === "number" && Number.isSafeInteger(raw.orderSeq)
      ? raw.orderSeq
      : 0;
  const channels: Record<string, ChannelFollow> = {};
  const rawCh = asObject(raw.channels);
  if (rawCh !== null) {
    for (const [ch, v] of Object.entries(rawCh)) {
      const obj = asObject(v);
      if (
        obj !== null &&
        typeof obj.at === "number" &&
        typeof obj.order === "number"
      ) {
        channels[ch] = { at: obj.at, order: obj.order };
      }
    }
  }
  const threads: Record<string, ThreadFollow> = {};
  const rawTh = asObject(raw.threads);
  if (rawTh !== null) {
    for (const [th, v] of Object.entries(rawTh)) {
      const obj = asObject(v);
      if (
        obj !== null &&
        (obj.by === "asked" || obj.by === "posted" || obj.by === "mentioned") &&
        typeof obj.at === "number" &&
        typeof obj.order === "number"
      ) {
        threads[th] = { by: obj.by, at: obj.at, order: obj.order };
      }
    }
  }
  const left: Record<string, true> = {};
  const rawLeft = asObject(raw.left);
  if (rawLeft !== null) {
    for (const [th, v] of Object.entries(rawLeft)) {
      if (v === true) left[th] = true;
    }
  }
  return { orderSeq, channels, threads, left };
}

function encodeFollowState(
  state: ReaderFollowState,
): Record<string, JsonValue> {
  const channels: Record<string, JsonValue> = {};
  for (const [ch, v] of Object.entries(state.channels)) {
    channels[ch] = { at: v.at, order: v.order };
  }
  const threads: Record<string, JsonValue> = {};
  for (const [th, v] of Object.entries(state.threads)) {
    threads[th] = { by: v.by, at: v.at, order: v.order };
  }
  const left: Record<string, JsonValue> = {};
  for (const th of Object.keys(state.left)) {
    left[th] = true;
  }
  return {
    orderSeq: state.orderSeq,
    channels,
    threads,
    left,
  };
}

/** What a value takes in a state document, its key and separators included. */
function storedSize(key: string, value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify([key, value]));
}

/** What readers' records take together; each is stored under its key, and carries it. */
function documentSize<T>(
  states: ReadonlyMap<string, T>,
  encode: (state: T) => Record<string, JsonValue>,
): number {
  let total = 200;
  for (const [reader, state] of states) {
    total += storedSize(reader, { ...encode(state), key: reader, gone: null });
  }
  return total;
}

/** Trims inboxes to the budget, what was read longest ago first. Answers whose changed. */
function trimInboxes(inboxes: ReadonlyMap<string, ReaderInboxState>): string[] {
  if (documentSize(inboxes, encodeInboxState) <= DOCUMENT_BUDGET) return [];
  const items: { state: ReaderInboxState; key: string; kept: boolean }[] = [];
  for (const state of inboxes.values()) {
    state.log = state.log.slice(-TRIMMED_LOG);
    for (const [key, item] of Object.entries(state.items)) {
      item.unread = item.unread.slice(-TRIMMED_UNREAD);
      items.push({ state, key, kept: isUnread(item) || item.snoozed !== null });
    }
  }
  const at = (one: (typeof items)[number]): number =>
    one.state.items[one.key]?.at ?? 0;
  items.sort((a, b) => Number(a.kept) - Number(b.kept) || at(a) - at(b));
  let size = documentSize(inboxes, encodeInboxState);
  for (const { state, key } of items) {
    if (size <= DOCUMENT_TRIMMED) break;
    const encoded = asObject(encodeInboxState(state).items)?.[key];
    size -= storedSize(key, encoded as JsonValue);
    delete state.items[key];
  }
  return [...inboxes.keys()];
}

/** Trims follows to the budget: the oldest the board made itself first, never a channel's. */
function trimFollows(
  followsMap: ReadonlyMap<string, ReaderFollowState>,
): string[] {
  let size = documentSize(followsMap, encodeFollowState);
  if (size <= DOCUMENT_BUDGET) return [];
  const entries: {
    rank: number;
    at: number;
    size: number;
    drop: () => void;
  }[] = [];
  for (const state of followsMap.values()) {
    for (const [thread, one] of Object.entries(state.threads)) {
      entries.push({
        rank: one.by === "asked" ? 2 : 0,
        at: one.at,
        size: storedSize(thread, { ...one }),
        drop: () => delete state.threads[thread],
      });
    }
    for (const thread of Object.keys(state.left)) {
      entries.push({
        rank: 1,
        at: 0,
        size: storedSize(thread, true),
        drop: () => delete state.left[thread],
      });
    }
  }
  entries.sort((a, b) => a.rank - b.rank || a.at - b.at);
  for (const entry of entries) {
    if (size <= DOCUMENT_TRIMMED) break;
    entry.drop();
    size -= entry.size;
  }
  return [...followsMap.keys()];
}

export function createInboxRoutes(deps: InboxRouteDeps): InboxRoutes {
  const { store } = deps;
  const persisted: PersistedStore = createPersistedStore(store);

  type QueuedEvent =
    | {
        kind: "post";
        message: MessageView;
        actorId: string;
        seq: number;
      }
    | { kind: "task"; event: TaskNewsEvent }
    | { kind: "rename"; from: string; to: string };

  const inboxes = new Map<string, ReaderInboxState>();
  const followsMap = new Map<string, ReaderFollowState>();
  const waiters = new Map<string, Set<() => void>>();
  const queuedEvents: QueuedEvent[] = [];
  const dirtyInboxes = new Set<string>();
  const dirtyFollows = new Set<string>();
  let latestEventSeq = 0;
  let loaded = false;
  let loadPromise: Promise<void> | null = null;

  const wakeReader = (reader: string): void => {
    const set = waiters.get(reader);
    if (set === undefined) return;
    for (const done of [...set]) done();
  };

  const wakeAllWaiters = (): void => {
    for (const set of waiters.values()) {
      for (const done of [...set]) done();
    }
  };

  const ensureLoaded = async (): Promise<void> => {
    await store.ensureReady();
    if (loaded) return;
    if (loadPromise === null) {
      loadPromise = (async () => {
        const [inboxRows, followRows] = await Promise.all([
          persisted.list("reader_inbox"),
          persisted.list("reader_follows"),
        ]);
        let maxSeq = store.state().seq;
        for (const row of inboxRows) {
          if (!inboxes.has(row.key)) {
            const decoded = decodeInboxState(row.data);
            inboxes.set(row.key, decoded);
            for (const item of Object.values(decoded.items)) {
              if (item.readSeq > maxSeq) maxSeq = item.readSeq;
              if (item.task !== null && item.task.atSeq > maxSeq) {
                maxSeq = item.task.atSeq;
              }
              for (const u of item.unread) {
                if (u.seq > maxSeq) maxSeq = u.seq;
              }
            }
          }
        }
        for (const row of followRows) {
          if (!followsMap.has(row.key)) {
            followsMap.set(row.key, decodeFollowState(row.data));
          }
        }
        latestEventSeq = Math.max(latestEventSeq, maxSeq);
        loaded = true;
      })();
      loadPromise.catch(() => {
        loadPromise = null;
      });
    }
    await loadPromise;
  };

  const inboxOf = (reader: string): ReaderInboxState => {
    let state = inboxes.get(reader);
    if (state === undefined) {
      state = { version: 0, items: {}, log: [] };
      inboxes.set(reader, state);
    }
    return state;
  };

  const followsOf = (reader: string): ReaderFollowState => {
    let state = followsMap.get(reader);
    if (state === undefined) {
      state = { orderSeq: 0, channels: {}, threads: {}, left: {} };
      followsMap.set(reader, state);
    }
    return state;
  };

  // Marked before it is written: a change whose write failed is still owed.
  const saveInbox = async (reader: string): Promise<void> => {
    dirtyInboxes.add(reader);
    await flushDirty();
  };

  const saveFollows = async (reader: string): Promise<void> => {
    dirtyFollows.add(reader);
    await flushDirty();
  };

  const flushDirty = async (): Promise<void> => {
    let firstError: unknown;
    if (dirtyInboxes.size > 0) {
      for (const reader of trimInboxes(inboxes)) dirtyInboxes.add(reader);
      const readers = [...dirtyInboxes];
      try {
        await persisted.putAll(
          "reader_inbox",
          readers.map((reader) => ({
            key: reader,
            data: encodeInboxState(inboxOf(reader)),
          })),
        );
        for (const reader of readers) dirtyInboxes.delete(reader);
      } catch (error) {
        firstError = error;
      }
    }
    if (dirtyFollows.size > 0) {
      for (const reader of trimFollows(followsMap)) dirtyFollows.add(reader);
      const readers = [...dirtyFollows];
      try {
        await persisted.putAll(
          "reader_follows",
          readers.map((reader) => ({
            key: reader,
            data: encodeFollowState(followsOf(reader)),
          })),
        );
        for (const reader of readers) dirtyFollows.delete(reader);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  };

  const pushLog = (state: ReaderInboxState, entry: StoredLogEntry): void => {
    state.log.push(entry);
    if (state.log.length > LOG_CAP) {
      state.log = state.log.slice(-LOG_CAP);
    }
  };

  const channelBrings = (
    follows: ReaderFollowState,
    thread: string,
    channel: string,
  ): boolean => {
    const followsThread = Object.hasOwn(follows.threads, thread);
    if (!followsThread && Object.hasOwn(follows.left, thread)) return false;
    return Object.keys(follows.channels).some((ch) => covers(ch, channel));
  };

  const arriveMessage = (
    reader: string,
    input: {
      thread: string;
      channel: string;
      messageId: string;
      seq: number;
      reasons: InboxReason[];
      at: number;
    },
  ): void => {
    const state = inboxOf(reader);
    const key = keyOf(input.thread, null);
    let item = state.items[key];
    state.version += 1;
    const version = state.version;
    if (item === undefined) {
      item = {
        reader,
        thread: input.thread,
        message: null,
        channel: input.channel,
        reasons: [],
        readSeq: input.seq - 1,
        unread: [],
        task: null,
        snoozed: null,
        at: input.at,
        order: version,
        version,
        change: "arrived",
        came: null,
      };
      state.items[key] = item;
    }
    if (
      input.seq > item.readSeq &&
      !item.unread.some((u) => u.id === input.messageId)
    ) {
      item.unread = [
        ...item.unread,
        { id: input.messageId, seq: input.seq },
      ].slice(-UNREAD_CAP);
    }
    item.channel = input.channel;
    item.reasons = withReasons(item.reasons, input.reasons);
    item.snoozed = null;
    item.at = input.at;
    item.order = version;
    item.version = version;
    item.change = "arrived";
    item.came = { version, change: "arrived" };
    pushLog(state, {
      version,
      type: "item",
      thread: input.thread,
      message: null,
      channel: input.channel,
      change: "arrived",
    });
    wakeReader(reader);
  };

  const arriveTaskNews = (
    reader: string,
    input: {
      thread: string;
      channel: string;
      news: InboxTaskNews;
      atSeq: number;
      reasons: InboxReason[];
      at: number;
    },
  ): void => {
    const state = inboxOf(reader);
    const key = keyOf(input.thread, null);
    let item = state.items[key];
    state.version += 1;
    const version = state.version;
    if (item === undefined) {
      item = {
        reader,
        thread: input.thread,
        message: null,
        channel: input.channel,
        reasons: [],
        readSeq: input.atSeq - 1,
        unread: [],
        task: null,
        snoozed: null,
        at: input.at,
        order: version,
        version,
        change: "arrived",
        came: null,
      };
      state.items[key] = item;
    }
    if (input.atSeq > item.readSeq) {
      item.task = { news: input.news, atSeq: input.atSeq };
    }
    item.channel = input.channel;
    item.reasons = withReasons(item.reasons, input.reasons);
    item.snoozed = null;
    item.at = input.at;
    item.order = version;
    item.version = version;
    item.change = "arrived";
    item.came = { version, change: "arrived" };
    pushLog(state, {
      version,
      type: "item",
      thread: input.thread,
      message: null,
      channel: input.channel,
      change: "arrived",
    });
    wakeReader(reader);
  };

  const wakeSnoozed = async (reader: string, access: Access): Promise<void> => {
    const state = inboxOf(reader);
    const now = Date.now();
    let changed = false;
    for (const item of Object.values(state.items)) {
      if (item.snoozed === null || item.snoozed > now) continue;
      if (!access.readable(item.channel)) continue;
      state.version += 1;
      const version = state.version;
      item.snoozed = null;
      item.at = now;
      item.order = version;
      item.version = version;
      item.change = "woke";
      item.came = { version, change: "woke" };
      pushLog(state, {
        version,
        type: "item",
        thread: item.thread,
        message: item.message,
        channel: item.channel,
        change: "woke",
      });
      changed = true;
    }
    if (changed) {
      wakeReader(reader);
      await saveInbox(reader);
    }
  };

  /** Apply one posted message synchronously to in-memory state (in strict FIFO order). */
  const applyMessagePosted = (event: {
    message: MessageView;
    actorId: string;
    seq: number;
  }): void => {
    const { message, actorId, seq } = event;
    if (seq > latestEventSeq) latestEventSeq = seq;
    const at = Date.parse(message.createdAt) || Date.now();
    const root = message.thread;

    // 1. Poster auto-follows the thread and marks any existing item read up to their post.
    const posterFollows = followsOf(actorId);
    posterFollows.orderSeq += 1;
    posterFollows.threads[root] = {
      by: "posted",
      at,
      order: posterFollows.orderSeq,
    };
    delete posterFollows.left[root];
    dirtyFollows.add(actorId);

    const posterInbox = inboxOf(actorId);
    const posterItem = posterInbox.items[keyOf(root, null)];
    if (posterItem !== undefined && seq > posterItem.readSeq) {
      posterInbox.version += 1;
      const version = posterInbox.version;
      posterItem.readSeq = seq;
      posterItem.unread = posterItem.unread.filter((u) => u.seq > seq);
      if (posterItem.task !== null && posterItem.task.atSeq <= seq) {
        posterItem.task = null;
      }
      posterItem.version = version;
      posterItem.change = "read";
      pushLog(posterInbox, {
        version,
        type: "item",
        thread: root,
        message: null,
        channel: posterItem.channel,
        change: "read",
      });
      dirtyInboxes.add(actorId);
      wakeReader(actorId);
    }

    // 2. Collect every other reader reached by mention, thread follow, or channel follow.
    const mentioned = new Set(
      mentionedActors(message.text)
        .filter((id) => id !== actorId && ACTOR_ID_SHAPE.test(id))
        .slice(0, MENTIONS_PER_POST_MAX),
    );
    const candidates = new Set<string>([...mentioned, ...followsMap.keys()]);
    candidates.delete(actorId);

    for (const reader of candidates) {
      const follows = followsOf(reader);
      const isMentioned = mentioned.has(reader);
      const followsThread = Object.hasOwn(follows.threads, root);
      const fromChannel = channelBrings(follows, root, message.channel);
      const reasons = withReasons(
        [],
        [
          ...(isMentioned ? (["mention"] as const) : []),
          ...(followsThread ? (["thread"] as const) : []),
          ...(fromChannel ? (["channel"] as const) : []),
        ],
      );
      if (reasons.length === 0) continue;

      arriveMessage(reader, {
        thread: root,
        channel: message.channel,
        messageId: message.id,
        seq,
        reasons,
        at,
      });
      dirtyInboxes.add(reader);

      if (isMentioned && !followsThread) {
        follows.orderSeq += 1;
        follows.threads[root] = {
          by: "mentioned",
          at,
          order: follows.orderSeq,
        };
        delete follows.left[root];
        dirtyFollows.add(reader);
      }
    }
  };

  /** Apply task `assigned` or `ready` news synchronously to in-memory state. */
  const applyTaskNews = (event: TaskNewsEvent): void => {
    const at = Date.parse(event.at) || Date.now();
    const atSeq = event.seq;
    if (atSeq > latestEventSeq) latestEventSeq = atSeq;

    if (event.kind === "assigned") {
      if (event.for === null || event.for === event.by) return;
      const reader = event.for;
      arriveTaskNews(reader, {
        thread: event.thread,
        channel: event.channel,
        news: "assigned",
        atSeq,
        reasons: ["task"],
        at,
      });
      dirtyInboxes.add(reader);
      return;
    }

    // kind === "ready"
    const candidates = new Set<string>([...followsMap.keys()]);
    if (event.for !== null) candidates.add(event.for);
    if (event.by !== "") candidates.delete(event.by);

    for (const reader of candidates) {
      const follows = followsOf(reader);
      const isAssignee = event.for === reader;
      const followsThread = Object.hasOwn(follows.threads, event.thread);
      const fromChannel = channelBrings(follows, event.thread, event.channel);
      const reasons = withReasons(
        [],
        [
          ...(isAssignee ? (["task"] as const) : []),
          ...(followsThread ? (["thread"] as const) : []),
          ...(fromChannel ? (["channel"] as const) : []),
        ],
      );
      if (reasons.length === 0) continue;
      arriveTaskNews(reader, {
        thread: event.thread,
        channel: event.channel,
        news: "ready",
        atSeq,
        reasons,
        at,
      });
      dirtyInboxes.add(reader);
    }
  };

  const applyChannelRenamed = (event: { from: string; to: string }): void => {
    for (const reader of [...inboxes.keys()]) {
      const state = inboxOf(reader);
      let moved = false;
      for (const item of Object.values(state.items)) {
        if (item.channel === event.from) {
          item.channel = event.to;
          moved = true;
        }
      }
      if (moved) dirtyInboxes.add(reader);
    }
  };

  /**
   * Load persisted state (once), drain all buffered posts/task-news/renames in
   * strict arrival order, and persist any dirty reader documents in one batch.
   */
  const flushPending = async (): Promise<void> => {
    await store.gate.run("inbox:state", async () => {
      await ensureLoaded();
      if (queuedEvents.length > 0) {
        const batch = queuedEvents.splice(0, queuedEvents.length);
        for (const item of batch) {
          if (item.kind === "post") applyMessagePosted(item);
          else if (item.kind === "task") applyTaskNews(item.event);
          else applyChannelRenamed(item);
        }
      }
      await flushDirty();
    });
  };

  // News is held in memory until it's written, so it is written soon after it
  // comes whether or not anyone reads an inbox: a restart would lose it.
  let settling: ReturnType<typeof setTimeout> | null = null;
  /** When the oldest news still waiting came. */
  let unsettledSince = 0;
  let stopped = false;
  const settle = (): void => {
    // A closed board writes nothing on its own.
    if (stopped) return;
    const now = Date.now();
    if (settling === null) unsettledSince = now;
    else clearTimeout(settling);
    const wait = Math.min(SETTLE_MS, unsettledSince + SETTLE_MAX_MS - now);
    settling = setTimeout(
      () => {
        settling = null;
        // What failed to land stays queued or dirty, for the next news or read.
        flushPending().catch(() => undefined);
      },
      Math.max(wait, 0),
    );
    settling.unref?.();
  };

  const stopOnPost = store.onMessagePosted((event) => {
    queuedEvents.push({ kind: "post", ...event });
    settle();
    wakeAllWaiters();
  });

  const stopOnRename = store.onChannelRenamed((event) => {
    queuedEvents.push({ kind: "rename", ...event });
    settle();
  });

  /** Look up a message readable by `who`, or throw 404 `message_not_found`. */
  const readableEntry = async (who: RouteCaller, id: string) => {
    const entry = await store.entryById(id);
    if (entry === null || !who.access.readable(entry.meta.channel)) {
      throw notFound(`message not found: #${id}`, "message_not_found");
    }
    return entry;
  };

  /** Resolve `id` to the reader's own message item if added, else thread item. */
  const itemForMessage = (
    reader: string,
    thread: string,
    messageId: string,
  ): StoredInboxItem | null => {
    const items = inboxOf(reader).items;
    return (
      items[keyOf(thread, messageId)] ?? items[keyOf(thread, null)] ?? null
    );
  };

  /** Load channel entries once per unique channel (parallel on br, sequential on bd). */
  const loadChannelMap = async (
    channels: readonly string[],
    existing?: Map<string, MessageEntry[]>,
  ): Promise<Map<string, MessageEntry[]>> => {
    const map = existing ?? new Map<string, MessageEntry[]>();
    const missing = [...new Set(channels)].filter((ch) => !map.has(ch));
    if (missing.length === 0) return map;
    if (missing.length > 1 && store.transport.engine === "br") {
      const loaded = await Promise.all(
        missing.map(async (channel) => ({
          channel,
          entries: await store.channelEntries(channel),
        })),
      );
      for (const { channel, entries } of loaded) map.set(channel, entries);
    } else {
      for (const channel of missing) {
        map.set(channel, await store.channelEntries(channel));
      }
    }
    return map;
  };

  /**
   * Project a batch of stored items to `InboxItemView` using live board
   * messages in O(1) `entriesByIds` + O(distinct channels) `channelEntries`
   * calls instead of 2 spawns per item.
   */
  const projectItemsBatch = async (
    who: RouteCaller,
    items: readonly StoredInboxItem[],
    prefetchedEntries?: ReadonlyMap<string, MessageEntry>,
    prefetchedChannels?: Map<string, MessageEntry[]>,
  ): Promise<({ root: MessageView; view: InboxItemView } | null)[]> => {
    if (items.length === 0) return [];
    const entries = new Map<string, MessageEntry>(prefetchedEntries ?? []);
    const missingIds: string[] = [];
    for (const item of items) {
      if (!entries.has(item.thread)) missingIds.push(item.thread);
      if (item.message !== null && !entries.has(item.message)) {
        missingIds.push(item.message);
      }
    }
    if (missingIds.length > 0) {
      for (const [id, entry] of await store.entriesByIds(missingIds)) {
        entries.set(id, entry);
      }
    }
    const neededChannels: string[] = [];
    for (const item of items) {
      if (item.message !== null) continue;
      const rootEntry = entries.get(item.thread);
      if (
        rootEntry === undefined ||
        !who.access.readable(rootEntry.meta.channel)
      ) {
        continue;
      }
      neededChannels.push(rootEntry.meta.channel);
    }
    const channelMap = await loadChannelMap(neededChannels, prefetchedChannels);
    const newestByThread = new Map<string, MessageEntry>();
    for (const channelEntries of channelMap.values()) {
      for (const e of channelEntries) {
        if (e.row.issue.id === e.meta.thread || e.meta.deleted) continue;
        const prev = newestByThread.get(e.meta.thread);
        if (
          prev === undefined ||
          e.row.seq > prev.row.seq ||
          (e.row.seq === prev.row.seq && e.row.issue.id > prev.row.issue.id)
        ) {
          newestByThread.set(e.meta.thread, e);
        }
      }
    }
    const viewCache = new Map<string, MessageView | null>();
    const viewOf = (entry: MessageEntry): MessageView | null => {
      const id = entry.row.issue.id;
      if (viewCache.has(id)) return viewCache.get(id) ?? null;
      const built = store.view(entry);
      const val = built.ok ? built.value : null;
      viewCache.set(id, val);
      return val;
    };

    return items.map((item) => {
      const rootEntry = entries.get(item.thread);
      if (
        rootEntry === undefined ||
        !who.access.readable(rootEntry.meta.channel)
      ) {
        return null;
      }
      const rootView = viewOf(rootEntry);
      if (rootView === null) return null;

      let lastView: MessageView | null = null;
      if (item.message !== null) {
        const alone = entries.get(item.message);
        if (alone === undefined) return null;
        const viewed = viewOf(alone);
        if (viewed === null) return null;
        lastView = viewed;
      } else {
        const newest = newestByThread.get(item.thread);
        if (newest !== undefined) lastView = viewOf(newest);
        lastView ??= rootView;
      }

      return {
        root: rootView,
        view: {
          thread: item.thread,
          message: item.message,
          reader: item.reader,
          first: rootView,
          last: lastView,
          unread: item.unread.length,
          unreadFrom: item.unread[0]?.id ?? null,
          unreadTask: item.task?.news ?? null,
          reasons: [...item.reasons],
          snoozed:
            item.snoozed === null ? null : new Date(item.snoozed).toISOString(),
          at: new Date(item.at).toISOString(),
          version: item.version,
        },
      };
    });
  };

  /** Project a single stored item to `InboxItemView` using live board messages. */
  const projectItem = async (
    who: RouteCaller,
    item: StoredInboxItem,
    prefetchedEntries?: ReadonlyMap<string, MessageEntry>,
    prefetchedChannels?: Map<string, MessageEntry[]>,
  ): Promise<{ root: MessageView; view: InboxItemView } | null> => {
    const [projected] = await projectItemsBatch(
      who,
      [item],
      prefetchedEntries,
      prefetchedChannels,
    );
    return projected ?? null;
  };

  /** Coalesce changes in `reader`'s log after `from`, honoring `came` arrivals. */
  const readChanges = async (
    who: RouteCaller,
    from: number,
  ): Promise<{ events: InboxEventView[]; cursor: number }> => {
    const state = inboxOf(who.actorId);
    const backlog = state.log.filter((entry) => entry.version > from);
    const cursor = Math.max(from, state.version);
    const latest = new Map<string, StoredLogEntry>();
    for (const entry of backlog) {
      const key = keyOf(entry.thread, entry.message);
      latest.delete(key);
      latest.set(key, entry);
    }
    // The log is short: an item that changed since but whose entry has gone
    // from it still says so itself.
    for (const [key, item] of Object.entries(state.items)) {
      if (item.version <= from || latest.has(key)) continue;
      latest.set(key, {
        version: item.version,
        type: "item",
        thread: item.thread,
        message: item.message,
        channel: item.channel,
        change: item.change,
      });
    }
    const told: { at: number; event: InboxEventView }[] = [];
    const livePairs: { entry: StoredLogEntry; item: StoredInboxItem }[] = [];
    for (const entry of latest.values()) {
      const key = keyOf(entry.thread, entry.message);
      const item = state.items[key];
      if (item === undefined) {
        if (entry.type === "removed" && who.access.readable(entry.channel)) {
          told.push({
            at: entry.version,
            event: {
              type: "inbox.removed",
              cursor: String(entry.version),
              version: entry.version,
              thread: entry.thread,
              message: entry.message,
              reader: who.actorId,
            },
          });
        }
        continue;
      }
      if (!who.access.readable(item.channel)) continue;
      livePairs.push({ entry, item });
    }
    const projected = await projectItemsBatch(
      who,
      livePairs.map((pair) => pair.item),
    );
    for (let i = 0; i < livePairs.length; i += 1) {
      const { entry, item } = livePairs[i]!;
      const shown = projected[i];
      if (shown === null || shown === undefined) continue;
      const came =
        item.came !== null &&
        item.came.version > from &&
        item.came.version <= cursor
          ? item.came
          : null;
      const at = came?.version ?? entry.version;
      told.push({
        at,
        event: {
          type: "inbox.item",
          cursor: String(at),
          change: came?.change ?? item.change,
          item: shown.view,
        },
      });
    }
    return {
      events: told.sort((a, b) => a.at - b.at).map((one) => one.event),
      cursor,
    };
  };

  const waitForWake = (
    reader: string,
    ms: number,
    signal: AbortSignal,
  ): Promise<void> =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || signal.aborted) {
        resolve();
        return;
      }
      let set = waiters.get(reader);
      if (set === undefined) {
        set = new Set();
        waiters.set(reader, set);
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        set?.delete(done);
        if (set?.size === 0) waiters.delete(reader);
        resolve();
      };
      // A caller waits on this, bounded: it holds the process open.
      const timer = setTimeout(done, Math.min(ms, TIMER_MAX_MS));
      signal.addEventListener("abort", done, { once: true });
      set.add(done);
    });

  const routes: InboxRouteTable = {
    async inboxItems(
      caller: Caller,
      query: Protocol["inboxItems"]["input"],
    ): Promise<InboxPage> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      if (query.unread === true && query.read === true) {
        throw badRequest("unread and read can't both be true");
      }
      const before =
        query.before === undefined
          ? undefined
          : parseDecimalCursor(query.before, "a page of this inbox");
      const limit = Math.min(
        Math.max(query.limit ?? INBOX_LIMIT_DEFAULT, 1),
        INBOX_LIMIT_MAX,
      );
      await store.gate.run("inbox:state", () =>
        wakeSnoozed(who.actorId, who.access),
      );
      const state = inboxOf(who.actorId);
      const readable = Object.values(state.items)
        .filter((item) => who.access.readable(item.channel))
        .sort((a, b) => b.order - a.order);

      const wantSnoozed = query.snoozed === true;
      const filtered = readable.filter(
        (item) =>
          (item.snoozed !== null) === wantSnoozed &&
          (query.unread !== true || isUnread(item)) &&
          (query.read !== true || !isUnread(item)) &&
          (before === undefined || item.order < before),
      );

      const labels = query.label ?? [];
      const items: InboxItemView[] = [];
      let reached: StoredInboxItem | undefined;
      let older: string | null = null;
      let looked = 0;
      const chunkSize = Math.max(limit, 32);
      const sharedChannels = new Map<string, MessageEntry[]>();
      outer: for (
        let offset = 0;
        offset < filtered.length;
        offset += chunkSize
      ) {
        const remainingLook = INBOX_LOOK_MAX - looked;
        const batch = filtered.slice(
          offset,
          Math.min(
            filtered.length,
            offset + Math.max(1, Math.min(chunkSize, remainingLook + 1)),
          ),
        );
        const projected = await projectItemsBatch(
          who,
          batch,
          undefined,
          sharedChannels,
        );
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i]!;
          if (items.length === limit || looked === INBOX_LOOK_MAX) {
            if (reached !== undefined) older = String(reached.order);
            break outer;
          }
          looked += 1;
          reached = item;
          const shown = projected[i];
          if (shown === null || shown === undefined) continue;
          const matchesLabels = labels.every(([key, values]) => {
            if (!Object.hasOwn(shown.root.labels, key)) return false;
            const have = shown.root.labels[key];
            if (have === undefined) return false;
            return values === null ? true : values.includes(have);
          });
          if (!matchesLabels) continue;
          items.push(shown.view);
        }
      }

      const unread = readable.filter(
        (item) => item.snoozed === null && isUnread(item),
      ).length;
      return {
        items,
        cursor: String(state.version),
        older,
        unread,
      };
    },

    async inboxEvents(
      caller: Caller,
      query: Protocol["inboxEvents"]["input"],
      signal: AbortSignal,
    ): Promise<InboxEventsPage> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      await store.gate.run("inbox:state", () =>
        wakeSnoozed(who.actorId, who.access),
      );
      const end = inboxOf(who.actorId).version;
      const asked =
        query.after === undefined
          ? undefined
          : parseDecimalCursor(query.after, "a cursor of this inbox");
      let cursor = asked === undefined || asked > end ? end : asked;
      const waitMs =
        Math.min(Math.max(Math.floor(query.wait ?? 0), 0), WAIT_CAP_S) * 1000;
      const deadline = Date.now() + waitMs;

      for (;;) {
        await flushPending();
        await store.gate.run("inbox:state", () =>
          wakeSnoozed(who.actorId, who.access),
        );
        const read = await readChanges(who, cursor);
        cursor = read.cursor;
        const left = deadline - Date.now();
        if (read.events.length > 0 || left <= 0 || signal.aborted) {
          return { events: read.events, cursor: String(cursor) };
        }
        const state = inboxOf(who.actorId);
        let nextWake = left;
        const now = Date.now();
        for (const item of Object.values(state.items)) {
          if (item.snoozed !== null && who.access.readable(item.channel)) {
            const untilSnooze = item.snoozed - now;
            if (untilSnooze < nextWake) nextWake = untilSnooze;
          }
        }
        if (queuedEvents.length > 0 || state.version > cursor) continue;
        await waitForWake(who.actorId, Math.max(0, nextWake), signal);
      }
    },

    async addInboxItem(
      caller: Caller,
      body: Protocol["addInboxItem"]["input"],
    ): Promise<Protocol["addInboxItem"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      const found = await readableEntry(who, body.id);
      const root = found.meta.thread;
      const message = found.row.issue.id === root ? null : found.row.issue.id;
      if (message !== null && found.meta.deleted) {
        throw notFound(`message not found: #${body.id}`, "message_not_found");
      }

      let lastId = found.row.issue.id;
      let lastSeq = found.row.seq;
      const prefetchedEntries = new Map<string, MessageEntry>([
        [found.row.issue.id, found],
      ]);
      const prefetchedChannels = new Map<string, MessageEntry[]>();
      if (message === null) {
        const chEntries = await store.channelEntries(found.meta.channel);
        prefetchedChannels.set(found.meta.channel, chEntries);
        const members = chEntries
          .filter(
            (e) =>
              e.meta.thread === root &&
              e.row.issue.id !== root &&
              !e.meta.deleted,
          )
          .sort((a, b) => a.row.seq - b.row.seq);
        const newest = members.at(-1);
        if (newest !== undefined) {
          lastId = newest.row.issue.id;
          lastSeq = newest.row.seq;
        }
      }

      const item = await store.gate.run("inbox:state", async () => {
        const state = inboxOf(who.actorId);
        const key = keyOf(root, message);
        const existing = state.items[key];
        state.version += 1;
        const version = state.version;
        const now = Date.now();
        if (existing !== undefined) {
          existing.reasons = withReasons(existing.reasons, ["added"]);
          existing.version = version;
          existing.change = "added";
          pushLog(state, {
            version,
            type: "item",
            thread: root,
            message,
            channel: existing.channel,
            change: "added",
          });
          wakeReader(who.actorId);
          await saveInbox(who.actorId);
          return existing;
        }
        const created: StoredInboxItem = {
          reader: who.actorId,
          thread: root,
          message,
          channel: found.meta.channel,
          reasons: ["added"],
          readSeq: lastSeq - 1,
          unread: [{ id: lastId, seq: lastSeq }],
          task: null,
          snoozed: null,
          at: now,
          order: version,
          version,
          change: "added",
          came: null,
        };
        state.items[key] = created;
        pushLog(state, {
          version,
          type: "item",
          thread: root,
          message,
          channel: found.meta.channel,
          change: "added",
        });
        wakeReader(who.actorId);
        await saveInbox(who.actorId);
        return created;
      });

      const shown = await projectItem(
        who,
        item,
        prefetchedEntries,
        prefetchedChannels,
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async removeInboxItem(
      caller: Caller,
      body: Protocol["removeInboxItem"]["input"],
    ): Promise<Protocol["removeInboxItem"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      const found = await readableEntry(who, body.id);
      const removed = await store.gate.run("inbox:state", async () => {
        const state = inboxOf(who.actorId);
        const existing = itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (existing === null) return false;
        delete state.items[keyOf(existing.thread, existing.message)];
        state.version += 1;
        const version = state.version;
        pushLog(state, {
          version,
          type: "removed",
          thread: existing.thread,
          message: existing.message,
          channel: existing.channel,
        });
        wakeReader(who.actorId);
        await saveInbox(who.actorId);
        return true;
      });
      return { removed };
    },

    async markInboxItem(
      caller: Caller,
      body: Protocol["markInboxItem"]["input"],
    ): Promise<Protocol["markInboxItem"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      const found = await readableEntry(who, body.id);
      const unreadMembers =
        body.unread === true
          ? await store.channelEntries(found.meta.channel)
          : null;
      const updated = await store.gate.run("inbox:state", async () => {
        const state = inboxOf(who.actorId);
        const item = itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (item === null) {
          throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
        }
        if (body.unread !== true) {
          const through =
            item.message === null && found.row.issue.id === item.thread
              ? Math.max(store.state().seq, latestEventSeq, found.row.seq)
              : found.row.seq;
          if (through > item.readSeq) {
            state.version += 1;
            const version = state.version;
            item.readSeq = Math.max(item.readSeq, through);
            item.unread = item.unread.filter((u) => u.seq > item.readSeq);
            if (item.task !== null && item.task.atSeq <= item.readSeq) {
              item.task = null;
            }
            item.version = version;
            item.change = "read";
            pushLog(state, {
              version,
              type: "item",
              thread: item.thread,
              message: item.message,
              channel: item.channel,
              change: "read",
            });
            wakeReader(who.actorId);
            await saveInbox(who.actorId);
          }
          return item;
        }

        // Mark unread from `found` onward.
        let since: UnreadRef[];
        if (item.message !== null) {
          since = [{ id: found.row.issue.id, seq: found.row.seq }];
        } else {
          const members = (unreadMembers ?? [])
            .filter(
              (e) =>
                e.meta.thread === item.thread &&
                e.row.seq >= found.row.seq &&
                !e.meta.deleted,
            )
            .sort((a, b) => a.row.seq - b.row.seq);
          const others = members.filter((e) => {
            const author = store.authorForSlug(e.row.issue.created_by ?? null);
            if (author === null) return true;
            const canonical =
              author.by.profile !== null
                ? `${author.by.principal}+${author.by.profile}`
                : author.by.principal;
            return author.by.actor !== who.actorId && canonical !== who.actorId;
          });
          since = (
            others.length > 0
              ? others.map((e) => ({ id: e.row.issue.id, seq: e.row.seq }))
              : [{ id: found.row.issue.id, seq: found.row.seq }]
          ).slice(-UNREAD_CAP);
        }
        state.version += 1;
        const version = state.version;
        item.readSeq = found.row.seq - 1;
        item.unread = since;
        item.version = version;
        item.change = "unread";
        pushLog(state, {
          version,
          type: "item",
          thread: item.thread,
          message: item.message,
          channel: item.channel,
          change: "unread",
        });
        wakeReader(who.actorId);
        await saveInbox(who.actorId);
        return item;
      });

      const shown = await projectItem(
        who,
        updated,
        new Map([[found.row.issue.id, found]]),
        unreadMembers !== null
          ? new Map([[found.meta.channel, unreadMembers]])
          : undefined,
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async snoozeInboxItem(
      caller: Caller,
      body: Protocol["snoozeInboxItem"]["input"],
    ): Promise<Protocol["snoozeInboxItem"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      const found = await readableEntry(who, body.id);
      const untilMs = body.until === null ? null : Date.parse(body.until);
      if (
        untilMs !== null &&
        (!Number.isFinite(untilMs) || untilMs <= Date.now())
      ) {
        throw badRequest("until: a snooze ends later than now");
      }
      const updated = await store.gate.run("inbox:state", async () => {
        const state = inboxOf(who.actorId);
        const item = itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (item === null) {
          throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
        }
        state.version += 1;
        const version = state.version;
        item.snoozed = untilMs;
        item.version = version;
        item.change = untilMs === null ? "woke" : "snoozed";
        pushLog(state, {
          version,
          type: "item",
          thread: item.thread,
          message: item.message,
          channel: item.channel,
          change: item.change,
        });
        wakeReader(who.actorId);
        await saveInbox(who.actorId);
        return item;
      });

      const shown = await projectItem(
        who,
        updated,
        new Map([[found.row.issue.id, found]]),
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async follow(
      caller: Caller,
      body: Protocol["follow"]["input"],
    ): Promise<Protocol["follow"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      if ("channel" in body) {
        const target = namedChannel(body.channel);
        if (!who.access.can("read", target)) {
          throw forbidden(`this caller can't read ${target}`);
        }
        const follow: FollowView = await store.gate.run(
          "inbox:state",
          async () => {
            const follows = followsOf(who.actorId);
            const existing = Object.hasOwn(follows.channels, body.channel)
              ? follows.channels[body.channel]
              : undefined;
            if (existing !== undefined) {
              return {
                channel: body.channel,
                by: "asked" as const,
                at: new Date(existing.at).toISOString(),
              };
            }
            const now = Date.now();
            follows.orderSeq += 1;
            follows.channels[body.channel] = {
              at: now,
              order: follows.orderSeq,
            };
            await saveFollows(who.actorId);
            return {
              channel: body.channel,
              by: "asked" as const,
              at: new Date(now).toISOString(),
            };
          },
        );
        return { follow };
      }

      const found = await readableEntry(who, body.thread);
      const root = found.meta.thread;
      const follow: FollowView = await store.gate.run(
        "inbox:state",
        async () => {
          const follows = followsOf(who.actorId);
          const existing = Object.hasOwn(follows.threads, root)
            ? follows.threads[root]
            : undefined;
          if (existing !== undefined) {
            return {
              thread: root,
              by: existing.by,
              at: new Date(existing.at).toISOString(),
            };
          }
          const now = Date.now();
          follows.orderSeq += 1;
          follows.threads[root] = {
            by: "asked",
            at: now,
            order: follows.orderSeq,
          };
          delete follows.left[root];
          await saveFollows(who.actorId);
          return {
            thread: root,
            by: "asked" as const,
            at: new Date(now).toISOString(),
          };
        },
      );
      return { follow };
    },

    async unfollow(
      caller: Caller,
      body: Protocol["unfollow"]["input"],
    ): Promise<Protocol["unfollow"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      if ("channel" in body) {
        const target = namedChannel(body.channel);
        if (!who.access.can("read", target)) {
          throw forbidden(`this caller can't read ${target}`);
        }
        const unfollowed = await store.gate.run("inbox:state", async () => {
          const follows = followsOf(who.actorId);
          if (!Object.hasOwn(follows.channels, body.channel)) return false;
          delete follows.channels[body.channel];
          await saveFollows(who.actorId);
          return true;
        });
        return { unfollowed };
      }

      const found = await readableEntry(who, body.thread);
      const root = found.meta.thread;
      const unfollowed = await store.gate.run("inbox:state", async () => {
        const follows = followsOf(who.actorId);
        if (Object.hasOwn(follows.left, root)) return false;
        delete follows.threads[root];
        follows.left[root] = true;
        await saveFollows(who.actorId);
        return true;
      });
      return { unfollowed };
    },

    async follows(
      caller: Caller,
      query: Protocol["follows"]["input"],
    ): Promise<Protocol["follows"]["output"]> {
      await ensureLoaded();
      await flushPending();
      const who = routeCallerOf(caller);
      const before =
        query.before === undefined
          ? undefined
          : parseDecimalCursor(query.before, "a page of follows");
      const limit = Math.min(
        Math.max(query.limit ?? INBOX_LIMIT_DEFAULT, 1),
        INBOX_LIMIT_MAX,
      );
      const follows = followsOf(who.actorId);
      const listed: FollowView[] = [];
      if (before === undefined) {
        for (const channel of Object.keys(follows.channels).sort()) {
          if (!who.access.readable(namedChannel(channel))) continue;
          const entry = follows.channels[channel];
          if (entry === undefined) continue;
          listed.push({
            channel,
            by: "asked",
            at: new Date(entry.at).toISOString(),
          });
        }
      }
      const threadEntries = Object.entries(follows.threads)
        .map(([thread, entry]) => ({ thread, ...entry }))
        .filter((entry) => before === undefined || entry.order < before)
        .sort((a, b) => b.order - a.order);

      let older: string | null = null;
      let reached: number | undefined;
      let looked = 0;
      let count = 0;
      const chunkSize = Math.max(limit, 32);
      outer: for (
        let offset = 0;
        offset < threadEntries.length;
        offset += chunkSize
      ) {
        const remainingLook = INBOX_LOOK_MAX - looked;
        const batch = threadEntries.slice(
          offset,
          Math.min(
            threadEntries.length,
            offset + Math.max(1, Math.min(chunkSize, remainingLook + 1)),
          ),
        );
        const rootsById = await store.entriesByIds(
          batch.map((entry) => entry.thread),
        );
        for (const entry of batch) {
          if (count === limit || looked === INBOX_LOOK_MAX) {
            if (reached !== undefined) older = String(reached);
            break outer;
          }
          looked += 1;
          reached = entry.order;
          const root = rootsById.get(entry.thread) ?? null;
          if (root === null || !who.access.readable(root.meta.channel)) {
            continue;
          }
          listed.push({
            thread: entry.thread,
            by: entry.by,
            at: new Date(entry.at).toISOString(),
          });
          count += 1;
        }
      }
      return { follows: listed, older };
    },
  };

  return {
    routes: guardBdRoutes(routes),
    onTaskNews: (event) => {
      queuedEvents.push({ kind: "task", event });
      settle();
      wakeAllWaiters();
    },
    flush: async () => {
      if (
        queuedEvents.length === 0 &&
        dirtyInboxes.size === 0 &&
        dirtyFollows.size === 0
      )
        return;
      await flushPending();
    },
    stop: () => {
      stopped = true;
      stopOnPost();
      stopOnRename();
      if (settling !== null) clearTimeout(settling);
      settling = null;
      for (const set of waiters.values()) {
        for (const done of [...set]) done();
      }
      waiters.clear();
    },
  };
}
