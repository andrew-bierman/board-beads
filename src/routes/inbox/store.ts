import type {
  InboxEventView,
  InboxItemView,
  InboxReason,
  InboxTaskNews,
  MessageView,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { mentionedActors } from "@vercel/board/schemas";
import {
  createPersistedStore,
  type PersistedStore,
  type RouteCaller,
} from "../../state/persisted.ts";
import type { TaskNewsEvent } from "../tasks.ts";
import type { BoardStore, MessageEntry } from "../threads.ts";
import {
  covers,
  decodeFollowState,
  decodeInboxState,
  encodeFollowState,
  encodeInboxState,
  keyOf,
  notFound,
  trimFollows,
  trimInboxes,
  withReasons,
} from "./codec.ts";
import {
  ACTOR_ID_SHAPE,
  LOG_CAP,
  MENTIONS_PER_POST_MAX,
  SETTLE_MAX_MS,
  SETTLE_MS,
  TIMER_MAX_MS,
  UNREAD_CAP,
  type ReaderFollowState,
  type ReaderInboxState,
  type StoredInboxItem,
  type StoredLogEntry,
} from "./types.ts";

export interface InboxStateManager {
  readonly store: BoardStore;
  latestEventSeq(): number;
  hasPendingWork(): boolean;
  syncReady(): Promise<void>;
  flushPending(): Promise<void>;
  inboxOf(reader: string): ReaderInboxState;
  followsOf(reader: string): ReaderFollowState;
  saveInbox(reader: string): Promise<void>;
  saveFollows(reader: string): Promise<void>;
  pushLog(state: ReaderInboxState, entry: StoredLogEntry): void;
  wakeReader(reader: string): void;
  wakeSnoozed(reader: string, access: Access): Promise<void>;
  hasDueSnooze(reader: string, access: Access, now?: number): boolean;
  readableEntry(who: RouteCaller, id: string): Promise<MessageEntry>;
  itemForMessage(
    reader: string,
    thread: string,
    messageId: string,
  ): StoredInboxItem | null;
  projectItemsBatch(
    who: RouteCaller,
    items: readonly StoredInboxItem[],
    prefetchedEntries?: ReadonlyMap<string, MessageEntry>,
    prefetchedChannels?: Map<string, MessageEntry[]>,
  ): Promise<({ root: MessageView; view: InboxItemView } | null)[]>;
  projectItem(
    who: RouteCaller,
    item: StoredInboxItem,
    prefetchedEntries?: ReadonlyMap<string, MessageEntry>,
    prefetchedChannels?: Map<string, MessageEntry[]>,
  ): Promise<{ root: MessageView; view: InboxItemView } | null>;
  readChanges(
    who: RouteCaller,
    from: number,
  ): Promise<{ events: InboxEventView[]; cursor: number }>;
  waitForWake(reader: string, ms: number, signal: AbortSignal): Promise<void>;
  onTaskNews(event: TaskNewsEvent): void;
  flush(): Promise<void>;
  stop(): void;
}

export function createInboxStateManager(store: BoardStore): InboxStateManager {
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

  const flushInboxesDoc = async (): Promise<void> => {
    if (dirtyInboxes.size === 0) return;
    const { trimmed, encoded } = trimInboxes(inboxes);
    for (const reader of trimmed) dirtyInboxes.add(reader);
    const readers = [...dirtyInboxes];
    await persisted.putAll(
      "reader_inbox",
      readers.map((reader) => ({
        key: reader,
        data: encoded.get(reader) ?? encodeInboxState(inboxOf(reader)),
      })),
    );
    for (const reader of readers) dirtyInboxes.delete(reader);
  };

  const flushFollowsDoc = async (): Promise<void> => {
    if (dirtyFollows.size === 0) return;
    const { trimmed, encoded } = trimFollows(followsMap);
    for (const reader of trimmed) dirtyFollows.add(reader);
    const readers = [...dirtyFollows];
    await persisted.putAll(
      "reader_follows",
      readers.map((reader) => ({
        key: reader,
        data: encoded.get(reader) ?? encodeFollowState(followsOf(reader)),
      })),
    );
    for (const reader of readers) dirtyFollows.delete(reader);
  };

  const flushDirty = async (): Promise<void> => {
    if (
      dirtyInboxes.size > 0 &&
      dirtyFollows.size > 0 &&
      store.transport.engine === "br"
    ) {
      const [inboxesRes, followsRes] = await Promise.allSettled([
        flushInboxesDoc(),
        flushFollowsDoc(),
      ]);
      if (inboxesRes.status === "rejected") throw inboxesRes.reason;
      if (followsRes.status === "rejected") throw followsRes.reason;
      return;
    }
    let firstError: unknown;
    try {
      await flushInboxesDoc();
    } catch (error) {
      firstError = error;
    }
    try {
      await flushFollowsDoc();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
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

  const pushLog = (state: ReaderInboxState, entry: StoredLogEntry): void => {
    state.log.push(entry);
    if (state.log.length > LOG_CAP) {
      state.log.splice(0, state.log.length - LOG_CAP);
    }
  };

  const channelBrings = (
    follows: ReaderFollowState,
    thread: string,
    channel: string,
  ): boolean => {
    const followsThread = Object.hasOwn(follows.threads, thread);
    if (!followsThread && Object.hasOwn(follows.left, thread)) return false;
    for (const ch in follows.channels) {
      if (Object.hasOwn(follows.channels, ch) && covers(ch, channel)) {
        return true;
      }
    }
    return false;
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
      item.unread.push({ id: input.messageId, seq: input.seq });
      if (item.unread.length > UNREAD_CAP) {
        item.unread.splice(0, item.unread.length - UNREAD_CAP);
      }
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

  const hasDueSnooze = (
    reader: string,
    access: Access,
    now = Date.now(),
  ): boolean => {
    const state = inboxes.get(reader);
    if (state === undefined) return false;
    for (const key in state.items) {
      if (!Object.hasOwn(state.items, key)) continue;
      const item = state.items[key]!;
      if (
        item.snoozed !== null &&
        item.snoozed <= now &&
        access.readable(item.channel)
      ) {
        return true;
      }
    }
    return false;
  };

  const wakeSnoozed = async (reader: string, access: Access): Promise<void> => {
    const now = Date.now();
    if (!hasDueSnooze(reader, access, now)) return;
    await store.gate.run("inbox:state", async () => {
      const state = inboxOf(reader);
      const gatedNow = Date.now();
      let changed = false;
      for (const item of Object.values(state.items)) {
        if (item.snoozed === null || item.snoozed > gatedNow) continue;
        if (!access.readable(item.channel)) continue;
        state.version += 1;
        const version = state.version;
        item.snoozed = null;
        item.at = gatedNow;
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
    });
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
    const mentioned = new Set<string>();
    if (message.text.includes("@")) {
      for (const id of mentionedActors(message.text)) {
        if (id === actorId || !ACTOR_ID_SHAPE.test(id)) continue;
        mentioned.add(id);
        if (mentioned.size >= MENTIONS_PER_POST_MAX) break;
      }
    }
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

  const hasPendingWork = (): boolean =>
    queuedEvents.length > 0 || dirtyInboxes.size > 0 || dirtyFollows.size > 0;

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

  /** Fast path for routes: ensure state is loaded and flush only when work is queued/dirty. */
  const syncReady = async (): Promise<void> => {
    if (!loaded) await ensureLoaded();
    if (hasPendingWork()) await flushPending();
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
      const loadedChannels = await Promise.all(
        missing.map(async (channel) => ({
          channel,
          entries: await store.channelEntries(channel),
        })),
      );
      for (const { channel, entries } of loadedChannels) {
        map.set(channel, entries);
      }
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
    const cursor = Math.max(from, state.version);
    const latest = new Map<string, StoredLogEntry>();
    for (let i = 0; i < state.log.length; i += 1) {
      const entry = state.log[i]!;
      if (entry.version <= from) continue;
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

  return {
    store,
    latestEventSeq: () => latestEventSeq,
    hasPendingWork,
    syncReady,
    flushPending,
    inboxOf,
    followsOf,
    saveInbox,
    saveFollows,
    pushLog,
    wakeReader,
    wakeSnoozed,
    hasDueSnooze,
    readableEntry,
    itemForMessage,
    projectItemsBatch,
    projectItem,
    readChanges,
    waitForWake,
    onTaskNews: (event) => {
      queuedEvents.push({ kind: "task", event });
      settle();
      wakeAllWaiters();
    },
    flush: async () => {
      if (!hasPendingWork()) return;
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
