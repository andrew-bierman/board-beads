import { HttpError, type InboxChange, type InboxReason } from "@vercel/board";
import type { JsonValue } from "../../model/types.ts";
import {
  DOCUMENT_BUDGET,
  DOCUMENT_TRIMMED,
  LOG_CAP,
  REASONS,
  TRIMMED_LOG,
  TRIMMED_UNREAD,
  type ChannelFollow,
  type ReaderFollowState,
  type ReaderInboxState,
  type StoredInboxItem,
  type StoredLogEntry,
  type StoredTaskNews,
  type ThreadFollow,
  type UnreadRef,
} from "./types.ts";

export function keyOf(thread: string, message: string | null): string {
  return message === null ? `t:${thread}` : `m:${message}`;
}

export function isUnread(item: StoredInboxItem): boolean {
  return item.unread.length > 0 || item.task !== null;
}

export function withReasons(
  current: readonly InboxReason[],
  more: readonly InboxReason[],
): InboxReason[] {
  return REASONS.filter(
    (reason) => current.includes(reason) || more.includes(reason),
  );
}

export function covers(followed: string, channel: string): boolean {
  if (followed.endsWith("/")) {
    return channel === followed.slice(0, -1) || channel.startsWith(followed);
  }
  return channel === followed;
}

export function namedChannel(followed: string): string {
  return followed.endsWith("/") ? followed.slice(0, -1) : followed;
}

export function parseDecimalCursor(raw: string, what: string): number {
  if (!/^\d{1,15}$/.test(raw)) {
    throw new HttpError(
      400,
      "invalid_cursor",
      `${raw} isn't ${what} on this board`,
    );
  }
  return Number(raw);
}

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function notFound(message: string, code: string): HttpError {
  return new HttpError(404, code, message);
}

export function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function decodeInboxState(
  raw: Record<string, JsonValue>,
): ReaderInboxState {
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

export function encodeInboxItem(
  item: StoredInboxItem,
): Record<string, JsonValue> {
  return {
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

export function encodeInboxState(
  state: ReaderInboxState,
): Record<string, JsonValue> {
  const items: Record<string, JsonValue> = {};
  for (const [k, item] of Object.entries(state.items)) {
    items[k] = encodeInboxItem(item);
  }
  const logSlice =
    state.log.length > LOG_CAP ? state.log.slice(-LOG_CAP) : state.log;
  const log: JsonValue[] = logSlice.map((entry) => ({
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

export function decodeFollowState(
  raw: Record<string, JsonValue>,
): ReaderFollowState {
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

export function encodeFollowState(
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

/** What readers' records take together; returns both total bytes and encoded payloads. */
function measureDocument<T>(
  states: ReadonlyMap<string, T>,
  encode: (state: T) => Record<string, JsonValue>,
): { total: number; encoded: Map<string, Record<string, JsonValue>> } {
  let total = 200;
  const encoded = new Map<string, Record<string, JsonValue>>();
  for (const [reader, state] of states) {
    const data = encode(state);
    encoded.set(reader, data);
    total += storedSize(reader, { ...data, key: reader, gone: null });
  }
  return { total, encoded };
}

/**
 * Trims inboxes to the budget, what was read longest ago first.
 * Returns trimmed reader keys and reusable encoded payloads to avoid double-encoding.
 */
export function trimInboxes(inboxes: ReadonlyMap<string, ReaderInboxState>): {
  trimmed: string[];
  encoded: Map<string, Record<string, JsonValue>>;
} {
  const initial = measureDocument(inboxes, encodeInboxState);
  if (initial.total <= DOCUMENT_BUDGET) {
    return { trimmed: [], encoded: initial.encoded };
  }
  const items: {
    state: ReaderInboxState;
    key: string;
    item: StoredInboxItem;
    kept: boolean;
  }[] = [];
  for (const state of inboxes.values()) {
    if (state.log.length > TRIMMED_LOG) {
      state.log = state.log.slice(-TRIMMED_LOG);
    }
    for (const [key, item] of Object.entries(state.items)) {
      if (item.unread.length > TRIMMED_UNREAD) {
        item.unread = item.unread.slice(-TRIMMED_UNREAD);
      }
      items.push({
        state,
        key,
        item,
        kept: isUnread(item) || item.snoozed !== null,
      });
    }
  }
  items.sort(
    (a, b) => Number(a.kept) - Number(b.kept) || a.item.at - b.item.at,
  );
  let size = measureDocument(inboxes, encodeInboxState).total;
  for (const { state, key, item } of items) {
    if (size <= DOCUMENT_TRIMMED) break;
    // O(1) item size accounting rather than re-encoding the entire reader state per item.
    size -= storedSize(key, encodeInboxItem(item));
    delete state.items[key];
  }
  const encoded = new Map<string, Record<string, JsonValue>>();
  for (const [reader, state] of inboxes) {
    encoded.set(reader, encodeInboxState(state));
  }
  return { trimmed: [...inboxes.keys()], encoded };
}

/**
 * Trims follows to the budget: the oldest the board made itself first, never a channel's.
 * Returns trimmed reader keys and reusable encoded payloads.
 */
export function trimFollows(
  followsMap: ReadonlyMap<string, ReaderFollowState>,
): {
  trimmed: string[];
  encoded: Map<string, Record<string, JsonValue>>;
} {
  const initial = measureDocument(followsMap, encodeFollowState);
  let size = initial.total;
  if (size <= DOCUMENT_BUDGET) {
    return { trimmed: [], encoded: initial.encoded };
  }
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
  const encoded = new Map<string, Record<string, JsonValue>>();
  for (const [reader, state] of followsMap) {
    encoded.set(reader, encodeFollowState(state));
  }
  return { trimmed: [...followsMap.keys()], encoded };
}
