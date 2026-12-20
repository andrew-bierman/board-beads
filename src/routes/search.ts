/**
 * The `threads` read when it searches: by text, mentions, author (`by`),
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
  matchesByFilter,
  matchesMentionsFilter,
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

/** Whether a `threads` read needs the search path rather than one channel's listing. */
export function isSearchRead(query: ThreadsInput): boolean {
  return (
    query.by !== undefined ||
    query.mentions !== undefined ||
    query.text !== undefined ||
    query.from !== undefined ||
    (query.channel === undefined && query.re === undefined) ||
    (query.channel !== undefined && query.channel.endsWith("/"))
  );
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
    entries.push({ row, meta: decoded.value });
  }
  return entries;
}

/** Whether a channel is in a read's `channel` filter: exact, or under a `team/` pattern. */
function inChannel(channel: string, filter: string | undefined): boolean {
  if (filter === undefined) return true;
  if (!filter.endsWith("/")) return channel === filter;
  const path = filter.slice(0, -1);
  return channel === path || channel.startsWith(`${path}/`);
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

  let entries: MessageEntry[];
  if (target !== null) {
    if (!inChannel(target.meta.channel, query.channel)) return empty();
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
  const readable = entries.filter(
    (entry) =>
      inChannel(entry.meta.channel, query.channel) &&
      searcher.access.readable(entry.meta.channel),
  );
  const byId = new Map<string, MessageEntry>();
  for (const entry of readable) byId.set(entry.row.issue.id, entry);

  // Views once per message: filters read what callers read.
  const views = new Map<string, MessageView>();
  for (const entry of readable) {
    const view = store.view(entry);
    if (view.ok) views.set(entry.row.issue.id, view.value);
  }

  const ctx: CallerFilterContext = {
    actorId: searcher.actorId,
    handle: searcher.handle,
    access: searcher.access,
    cards: store.actorCards(),
  };
  const text = query.text?.toLowerCase();
  const mentions =
    query.mentions !== undefined && query.mentions !== ""
      ? query.mentions
      : undefined;
  const wanted = query.label ?? [];
  const hasLabel = (
    labels: Record<string, string> | undefined,
    [key, values]: readonly [string, readonly string[] | null],
  ): boolean => {
    if (labels === undefined || !Object.hasOwn(labels, key)) return false;
    const have = labels[key];
    return values === null || (have !== undefined && values.includes(have));
  };
  const matches = (entry: MessageEntry, view: MessageView): boolean => {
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
    if (query.by !== undefined) {
      if (!matchesByFilter(query.by, view.by, view.author?.handle, ctx)) {
        return false;
      }
    }
    if (mentions !== undefined) {
      if (gone || !matchesMentionsFilter(mentions, view.text, ctx)) {
        return false;
      }
    }
    if (query.from !== undefined) {
      const from = view.from ?? "board";
      if (from !== query.from) return false;
    }
    if (text !== undefined && text !== "") {
      if (gone || !view.text.toLowerCase().includes(text)) return false;
    }
    if (wanted.length > 0) {
      const root =
        entry.meta.thread === entry.row.issue.id
          ? undefined
          : views.get(entry.meta.thread);
      for (const label of wanted) {
        if (!hasLabel(view.labels, label) && !hasLabel(root?.labels, label)) {
          return false;
        }
      }
    }
    return true;
  };

  // Group by thread; a thread is in when one of its messages matches.
  const members = new Map<string, MessageEntry[]>();
  const matched = new Set<string>();
  for (const entry of readable) {
    const thread = entry.meta.thread;
    const list = members.get(thread);
    if (list === undefined) members.set(thread, [entry]);
    else list.push(entry);
    const view = views.get(entry.row.issue.id);
    if (view !== undefined && matches(entry, view)) matched.add(thread);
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
    const alive = (members.get(thread) ?? [])
      .filter((entry) => entry !== root && !entry.meta.deleted)
      .sort((a, b) => a.row.seq - b.row.seq);
    const last = alive.at(-1) ?? null;
    summaries.push({
      at: { seq: (last ?? root).row.seq, id: root.row.issue.id },
      root,
      replies: alive.length,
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
    windowed = summaries
      .filter((one) => compareActivity(one.at, since) > 0)
      .slice(0, limit);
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
    windowed = summaries
      .filter((one) => compareActivity(one.at, edge) < 0)
      .slice(-limit);
  } else {
    windowed = summaries.slice(-limit);
  }

  const threadViews: ThreadSummaryView[] = [];
  for (const one of windowed) {
    const root = views.get(one.root.row.issue.id);
    if (root === undefined) continue;
    const last =
      one.last === null ? null : (views.get(one.last.row.issue.id) ?? null);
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

  // A listing's cursor is the scope's newest message: reading on after it
  // answers what lands from here.
  let head: MessageEntry | undefined;
  for (const entry of readable) {
    if (head === undefined || entry.row.seq > head.row.seq) head = entry;
  }
  const oldest = windowed[0];
  const hasOlder =
    oldest !== undefined &&
    summaries.some((one) => compareActivity(one.at, oldest.at) < 0);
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
