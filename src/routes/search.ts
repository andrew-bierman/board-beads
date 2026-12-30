/**
 * The `threads` read: one channel's listing, or a search by text, mentions, author (`by`),
 * origin (`from`), across a channel pattern (`team/`), or across every
 * channel at once. A thread is listed once when any one of its messages
 * matches every filter; a label matches on that message or on its thread's
 * root, where sync puts labels.
 *
 * Cost: one bd invocation reads the whole scope — the channel, every channel
 * under a pattern (one `--label-regex` list), every channel, or the one thread
 * a `re` read names (one `--metadata-field` list) — and every filter runs in
 * memory against the messages as they read now. Text matches the current
 * text (an edit counts, a deletion clears it) case-insensitively and
 * literally, so `%` and `_` are characters.
 *
 * Order: by thread activity, the backend sequence of each thread's newest
 * live message. bd's timestamps hold whole seconds, so ordering by them would
 * shuffle threads active within the same second; the sequence never ties.
 * Without `after`, a page is the newest `limit` threads (oldest of them first)
 * with `older` pointing further back; with `after`, threads active since that
 * message or cursor, oldest first.
 */
import {
  HttpError,
  type MessageView,
  type Protocol,
  type ThreadSummaryView,
  type ThreadsPage,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import {
  decodeMessageCursor,
  decodeOlderCursor,
  encodeMessageCursor,
  encodeOlderCursor,
} from "../model/cursors.ts";
import {
  compileByFilter,
  compileMentionsFilter,
  type CallerFilterContext,
} from "./events.ts";
import type { BoardStore, IssueRow, MessageEntry } from "./threads.ts";

type ThreadsInput = Protocol["threads"]["input"];

/** Who is searching: the caller's own actor and handle (for `me`), and what it reads. */
export interface Searcher {
  actorId: string;
  handle: string;
  access: Access;
}

/** A thread's position in activity order: its newest live message's sequence, then its root. */
interface Activity {
  seq: number;
  id: string;
}

function compareActivity(a: Activity, b: Activity): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The `older` cursor a search page answers: base64url JSON `["s", seq, rootId]`. */
function encodeSearchOlder(at: Activity): string {
  return Buffer.from(JSON.stringify(["s", at.seq, at.id]), "utf8").toString(
    "base64url",
  );
}

function decodeSearchOlder(raw: string): Activity | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(decoded) || decoded.length !== 3) return null;
  const [tag, seq, id] = decoded as unknown[];
  if (tag !== "s" || typeof seq !== "number" || !Number.isSafeInteger(seq)) {
    return null;
  }
  if (typeof id !== "string" || decodeMessageCursor(id).ok !== true) {
    return null;
  }
  return { seq, id };
}

/** The cursor of a read with nothing in it: before every message. */
const EMPTY_CURSOR = encodeOlderCursor({
  updated_at: "1970-01-01T00:00:00.000Z",
  id: "0",
});

function invalidCursor(raw: string): HttpError {
  return new HttpError(
    400,
    "invalid_cursor",
    `${JSON.stringify(raw)} isn't a cursor on this board`,
  );
}

/** Go RE2 escape for a channel path inside a `--label-regex`. */
function regexEscape(value: string): string {
  return value.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
}

/** The messages a read can see, in one bd list, decoded and readable. */
async function scopeEntries(
  store: BoardStore,
  scope:
    | { kind: "thread"; root: string }
    | { kind: "channel"; channel: string }
    | { kind: "under"; channel: string }
    | { kind: "all" },
): Promise<MessageEntry[]> {
  const ns = store.codec.namespace;
  if (scope.kind === "channel") return store.channelEntries(scope.channel);
  const args =
    scope.kind === "thread"
      ? ["list", "--metadata-field", `${ns}.thread=${scope.root}`]
      : scope.kind === "under"
        ? [
            "list",
            "--label-regex",
            `^${regexEscape(`${ns}.channel=${scope.channel}`)}(/.*)?$`,
          ]
        : ["list", "--label-regex", `^${regexEscape(`${ns}.channel=`)}`];
  const rows: IssueRow[] = await store.rows(args);
  const entries: MessageEntry[] = [];
  for (const row of rows) {
    const decoded = store.codec.decode(row.issue.metadata);
    if (!decoded.ok || decoded.value.role !== "message") continue;
    // The br engine lists the whole tracker for a metadata filter.
    if (scope.kind === "thread" && decoded.value.thread !== scope.root) {
      continue;
    }
    entries.push({ row, meta: decoded.value });
  }
  return entries;
}

/** Precompiled channel predicate: exact channel, or subtree under `team/`. */
function compileChannelFilter(
  filter: string | undefined,
): (channel: string) => boolean {
  if (filter === undefined) return () => true;
  if (!filter.endsWith("/")) return (channel) => channel === filter;
  const path = filter.slice(0, -1);
  return (channel) => channel === path || channel.startsWith(filter);
}

function hasLabel(
  labels: Record<string, string> | undefined,
  [key, values]: readonly [string, readonly string[] | null],
): boolean {
  if (labels === undefined || !Object.hasOwn(labels, key)) return false;
  const have = labels[key];
  return values === null || (have !== undefined && values.includes(have));
}

/**
 * Search the threads a read names. `target` is the message a `re` read names,
 * already held to the caller's readability; `limit` is already clamped.
 */
export async function searchThreads(
  store: BoardStore,
  searcher: Searcher,
  query: ThreadsInput,
  options: { limit: number; target: MessageEntry | null },
): Promise<ThreadsPage> {
  const { limit, target } = options;
  const empty = (): ThreadsPage =>
    query.after !== undefined
      ? { threads: [], cursor: query.after }
      : { threads: [], cursor: EMPTY_CURSOR, older: null };

  const channelMatches = compileChannelFilter(query.channel);

  let entries: MessageEntry[];
  if (target !== null) {
    if (!channelMatches(target.meta.channel)) return empty();
    entries = await scopeEntries(store, {
      kind: "thread",
      root: target.meta.thread,
    });
  } else if (query.channel === undefined) {
    entries = await scopeEntries(store, { kind: "all" });
  } else if (query.channel.endsWith("/")) {
    entries = await scopeEntries(store, {
      kind: "under",
      channel: query.channel.slice(0, -1),
    });
  } else {
    entries = await scopeEntries(store, {
      kind: "channel",
      channel: query.channel,
    });
  }

  const readable: MessageEntry[] = [];
  const byId = new Map<string, MessageEntry>();
  let head: MessageEntry | undefined;
  for (const entry of entries) {
    if (
      !channelMatches(entry.meta.channel) ||
      !searcher.access.readable(entry.meta.channel)
    ) {
      continue;
    }
    readable.push(entry);
    byId.set(entry.row.issue.id, entry);
    if (head === undefined || entry.row.seq > head.row.seq) head = entry;
  }

  // Materialize MessageView lazily on demand instead of upfront for every
  // message in the scope: `store.view()` parses Markdown schema blocks, labels,
  // and task projections, which non-matching and out-of-window rows never need.
  const viewCache = new Map<string, MessageView | null>();
  const getView = (entry: MessageEntry): MessageView | null => {
    const id = entry.row.issue.id;
    const cached = viewCache.get(id);
    if (cached !== undefined) return cached;
    const built = store.view(entry);
    const resolved = built.ok ? built.value : null;
    viewCache.set(id, resolved);
    return resolved;
  };

  let cachedCtx: CallerFilterContext | null = null;
  const getCtx = (): CallerFilterContext => {
    if (cachedCtx === null) {
      cachedCtx = {
        actorId: searcher.actorId,
        handle: searcher.handle,
        access: searcher.access,
        cards: store.actorCards(),
      };
    }
    return cachedCtx;
  };

  const text =
    query.text !== undefined && query.text !== ""
      ? query.text.toLowerCase()
      : undefined;
  const mentions =
    query.mentions !== undefined && query.mentions !== ""
      ? query.mentions
      : undefined;
  const wanted = query.label ?? [];
  const needsViewForFilter = query.by !== undefined || wanted.length > 0;
  let byMatcher:
    | ((by: MessageView["by"] | null, handle: string | undefined) => boolean)
    | null = null;
  let mentionsMatcher: ((value: string) => boolean) | null = null;

  const matches = (entry: MessageEntry): boolean => {
    // `re` names a message: it and the replies to it, so a reply is itself
    // alone and a root is its whole thread.
    if (
      target !== null &&
      entry.row.issue.id !== target.row.issue.id &&
      entry.meta.thread !== target.row.issue.id
    ) {
      return false;
    }
    const gone = entry.meta.deleted;
    if (query.from !== undefined) {
      const from = entry.meta.from ?? "board";
      if (from !== query.from) return false;
    }
    if (text !== undefined) {
      if (
        gone ||
        !(entry.row.issue.description ?? "").toLowerCase().includes(text)
      ) {
        return false;
      }
    }
    if (mentions !== undefined) {
      if (gone) return false;
      if (mentionsMatcher === null) {
        mentionsMatcher = compileMentionsFilter(mentions, getCtx());
      }
      if (!mentionsMatcher(entry.row.issue.description ?? "")) {
        return false;
      }
    }
    if (!needsViewForFilter) return true;

    const view = getView(entry);
    if (view === null) return false;
    if (query.by !== undefined) {
      if (byMatcher === null) {
        byMatcher = compileByFilter(query.by, getCtx());
      }
      if (!byMatcher(view.by, view.author?.handle)) {
        return false;
      }
    }
    if (wanted.length > 0) {
      let rootView: MessageView | null | undefined;
      for (const label of wanted) {
        if (hasLabel(view.labels, label)) continue;
        if (rootView === undefined) {
          const rootEntry =
            entry.meta.thread === entry.row.issue.id
              ? undefined
              : byId.get(entry.meta.thread);
          rootView = rootEntry !== undefined ? getView(rootEntry) : null;
        }
        if (!hasLabel(rootView?.labels, label)) {
          return false;
        }
      }
    }
    return true;
  };

  // Single-pass thread aggregation & match detection: tracks reply counts and
  // newest live reply without allocating per-thread entry arrays.
  interface ThreadStats {
    replies: number;
    last: MessageEntry | null;
  }
  const threadStats = new Map<string, ThreadStats>();
  const matched = new Set<string>();
  for (const entry of readable) {
    const thread = entry.meta.thread;
    if (entry.row.issue.id !== thread && !entry.meta.deleted) {
      const stats = threadStats.get(thread);
      if (stats === undefined) {
        threadStats.set(thread, { replies: 1, last: entry });
      } else {
        stats.replies += 1;
        if (stats.last === null || entry.row.seq >= stats.last.row.seq) {
          stats.last = entry;
        }
      }
    }
    if (!matched.has(thread) && matches(entry)) {
      matched.add(thread);
    }
  }

  interface Summary {
    at: Activity;
    root: MessageEntry;
    replies: number;
    last: MessageEntry | null;
  }
  const summaries: Summary[] = [];
  for (const thread of matched) {
    const root = byId.get(thread);
    if (root === undefined) continue;
    const stats = threadStats.get(thread);
    const replies = stats?.replies ?? 0;
    const last = stats?.last ?? null;
    summaries.push({
      at: { seq: (last ?? root).row.seq, id: root.row.issue.id },
      root,
      replies,
      last,
    });
  }
  summaries.sort((a, b) => compareActivity(a.at, b.at));

  /** Where a message sits in activity order: its own sequence. */
  const seqOfMessage = async (id: string): Promise<number | null> => {
    const known = byId.get(id);
    if (known !== undefined) return known.row.seq;
    const found = await store.entryById(id);
    if (found === null || !searcher.access.readable(found.meta.channel)) {
      return null;
    }
    return found.row.seq;
  };

  let windowed: Summary[];
  if (query.after !== undefined) {
    const raw = query.after;
    let since: Activity;
    const own = decodeSearchOlder(raw);
    const legacy = own === null ? decodeOlderCursor(raw) : null;
    if (own !== null) {
      since = own;
    } else if (legacy !== null && legacy.ok) {
      const seq =
        legacy.value.id === "0" ? 0 : await seqOfMessage(legacy.value.id);
      if (seq === null) throw invalidCursor(raw);
      since = { seq, id: "\uffff" };
    } else {
      const asMessage = decodeMessageCursor(raw);
      if (!asMessage.ok) throw invalidCursor(raw);
      const seq =
        asMessage.value === "0" ? 0 : await seqOfMessage(asMessage.value);
      if (seq === null) throw invalidCursor(raw);
      since = { seq, id: "\uffff" };
    }
    // Binary search for the first summary strictly after `since`.
    let lo = 0;
    let hi = summaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareActivity(summaries[mid]!.at, since) <= 0) lo = mid + 1;
      else hi = mid;
    }
    windowed = summaries.slice(lo, lo + limit);
  } else if (query.before !== undefined) {
    const raw = query.before;
    let boundary = decodeSearchOlder(raw);
    if (boundary === null) {
      const legacy = decodeOlderCursor(raw);
      if (!legacy.ok) throw invalidCursor(raw);
      const seq = await seqOfMessage(legacy.value.id);
      if (seq === null) throw invalidCursor(raw);
      boundary = { seq, id: "" };
    }
    const edge = boundary;
    // Summaries are sorted ascending; binary search the first index >= `edge`.
    let lo = 0;
    let hi = summaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareActivity(summaries[mid]!.at, edge) < 0) lo = mid + 1;
      else hi = mid;
    }
    windowed = summaries.slice(Math.max(0, lo - limit), lo);
  } else {
    windowed = summaries.slice(-limit);
  }

  const threadViews: ThreadSummaryView[] = [];
  for (const one of windowed) {
    const root = getView(one.root);
    if (root === null) continue;
    const last = one.last === null ? null : getView(one.last);
    threadViews.push({ message: root, replies: one.replies, last });
  }

  if (query.after !== undefined) {
    const newest = windowed.at(-1);
    return {
      threads: threadViews,
      cursor:
        newest === undefined
          ? query.after
          : encodeMessageCursor((newest.last ?? newest.root).row.issue.id),
    };
  }

  const oldest = windowed[0];
  const hasOlder =
    oldest !== undefined &&
    summaries.length > 0 &&
    compareActivity(summaries[0]!.at, oldest.at) < 0;
  return {
    threads: threadViews,
    cursor:
      head === undefined
        ? EMPTY_CURSOR
        : encodeMessageCursor(head.row.issue.id),
    older:
      oldest !== undefined && hasOlder ? encodeSearchOlder(oldest.at) : null,
  };
}
