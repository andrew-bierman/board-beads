/**
 * The watchers routes: `watchers`, `register`, `matches`, `ack` — the pull
 * side of Board's watchers, matched backend-side over the journal consumer.
 *
 * How it works:
 *   - `register` replaces the principal's registration with compiled tails
 *     (each tail's filter flags are parsed here, backend-side, at register
 *     time, so a hostile tail is refused with its watcher named). At most 32
 *     watchers one registration holds. Wake-by-path and wake-by-url answer
 *     501 `no_wake_by_path` / `no_wake_by_url`: this board wakes nothing —
 *     its discovery deliberately omits `wake_by_path` — so every registrant
 *     pulls.
 *   - a consumer loop over the same journal the event feed reads (the
 *     transport's typed read, classified through the model's translator and
 *     loader) matches every live registration's compiled tails — and, for a
 *     registration with sync entries, the `@sync` watcher. Each match is
 *     leased at pull time for five minutes in persisted state (bd issues —
 *     a restart mid-lease keeps both the registration and the lease). One
 *     match per event per watcher. A restart starts at the head — what the
 *     previous process hadn't matched is dropped, as the watchers doc says —
 *     which is why this bundle runs its own loop instead of replaying the
 *     feed consumer's checkpoint from zero.
 *   - `matches` answers the caller's own runnable matches, one thread at a
 *     time and in order, long-polled up to `wait` seconds; 404
 *     `no_registration` without one.
 *   - `ack` clears a leased match by its lease token: done, `error` to retry
 *     later (given up after 5 tries), `skip` to drop. A spent or wrong lease
 *     is 409 `stale_lease`; an unknown or already-settled match is 404
 *     `no_match`.
 *   - a caller narrowed with `x-board-can` is refused all three writes and
 *     pulls with 403 `forbidden`: its principal's watchers are one
 *     registration, which its project runs.
 *
 * Export shape: `createWatcherRoutes({ store })` builds the route table
 * plus its lifecycle — the orchestrator spreads `routes` into the backend's
 * method table and calls `stop()` when the backend closes. The registration
 * and its matches persist through `src/state/persisted.ts`; nothing here is
 * memory-only.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  HttpError,
  type BoardEventView,
  type Caller,
  type MatchView,
  type ProtocolMethods,
  type RegistrationView,
} from "@vercel/board";
import type { BoardStore } from "./threads.ts";
import {
  createMessageHistory,
  createMessageLoader,
  createEventTranslator,
  postedEvent,
  type AuthorLookup,
} from "../events/poller.ts";
import {
  createPersistedStore,
  routeCallerOf,
  type PersistedStore,
  type RouteCaller,
} from "../state/persisted.ts";
import type { JsonValue } from "../model/types.ts";
import type { BdJournalRecord } from "../bd/transport.ts";
import { createLabels } from "../model/labels.ts";
import {
  actorParts,
  leads,
  mentionTerm,
  mentionsIn,
  nameOrUnder,
  underPrefix,
} from "../model/profiles.ts";
import { guardBdRoutes } from "./unavailable.ts";

/** How many watchers one registration may hold (the protocol's own bound). */
export const REGISTERED_WATCHERS_MAX: number = 32;
/** A pulled match is leased for five minutes. */
export const MATCH_LEASE_MS: number = 5 * 60_000;
/** Pull page size: what a read answers without a limit, and at most. */
const MATCHES_LIMIT_DEFAULT = 10;
const MATCHES_LIMIT_MAX = 50;
/** How long a pull may hold, in seconds (the protocol's own cap). */
const MATCHES_WAIT_CAP_SECONDS = 25;
/** Tries a match gets before an erroring run is given up on. */
const MATCH_TRIES_MAX = 5;
/** The journal re-read cadence of the matcher (ms): bd spawns cost engine startup, so this is not a hot loop. */
const POLL_CADENCE_MS = 1000;
/** How long a bare create may wait for its metadata in the matcher (ms). */
const MATCHER_HOLD_MS = 4000;
/**
 * How long a bare create may stay pending — unreadable as a message yet —
 * before the matcher gives up on it (ms), and how many may wait at once.
 * Outliving the hold many times over keeps a slow write from being
 * mistaken for a non-message; the caps keep a pathological journal from
 * growing the probe forever.
 */
const PENDING_WINDOW_MS = 60_000;
const PENDING_MAX = 64;
/** How many events may wait for a match write that failed to be tried again. */
const OWED_MAX = 1_000;

/** The route table this group answers. */
export type WatcherRouteTable = Pick<
  ProtocolMethods,
  "watchers" | "register" | "matches" | "ack"
>;

export interface WatcherRouteDeps {
  store: BoardStore;
  /** Journal re-read cadence for the matcher (ms); tests may tighten it. */
  cadenceMs?: number;
}

export interface WatcherRoutes {
  /** Spread into the backend's method table. */
  routes: WatcherRouteTable;
  /** Resolves once the matcher's startup head probe has finished. */
  ready: () => Promise<void>;
  /** Detach from the poller; call when the backend closes. */
  stop: () => void;
}

// ---------------------------------------------------------------------------
// Tails: the expression a watcher watches, compiled once at register time.
// ---------------------------------------------------------------------------

/** A compiled tail: the filters it names, and whether receipts are wanted. */
interface CompiledTail {
  channel?: string;
  re?: string;
  by?: string;
  mentions?: string;
  from?: string;
  text?: string;
  /** Each `--label` flag: a name with the values it may carry, or null for any value. */
  labels: [string, string[] | null][];
}

/**
 * Split a tail expression the way a shell would: whitespace separates,
 * quotes group, backslashes escape.
 */
function words(expression: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i] ?? "";
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < expression.length) {
        i += 1;
        word = (word ?? "") + (expression[i] ?? "");
      } else word = (word ?? "") + char;
    } else if (/\s/.test(char)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && i + 1 < expression.length) {
      i += 1;
      word = (word ?? "") + (expression[i] ?? "");
    } else word = (word ?? "") + char;
  }
  if (quote !== null) throw new Error(`unterminated ${quote}`);
  if (word !== null) out.push(word);
  return out;
}

const TAIL_FLAG_NAMES = new Set([
  "re",
  "by",
  "mentions",
  "label",
  "source",
  "text",
  "all",
]);

/** Parse one tail expression into its compiled filters. */
function compileTail(expression: string): CompiledTail {
  const tokens = words(expression);
  const compiled: CompiledTail = { labels: [] };
  let positional: string | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (token === "--") break;
    if (!token.startsWith("--")) {
      if (positional !== null)
        throw new Error(`expected one channel, got a second: ${token}`);
      positional = token;
      continue;
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    if (!TAIL_FLAG_NAMES.has(name)) throw new Error(`--${name} isn't a filter`);
    const take = (): string => {
      if (eq !== -1) return token.slice(eq + 1);
      const next = tokens[i + 1];
      if (next === undefined || (next.length > 1 && next.startsWith("-"))) {
        throw new Error(`--${name} needs a value`);
      }
      i += 1;
      return next;
    };
    if (name === "all") continue; // receipts: this feed carries none of its own
    const value = take();
    if (name === "label") {
      const at = value.indexOf("=");
      if (at === -1) compiled.labels.push([value, null]);
      else
        compiled.labels.push([
          value.slice(0, at),
          value.slice(at + 1).split("|"),
        ]);
    } else if (name === "source") {
      compiled.from = value.replace(/^@/, "");
    } else if (name === "re") {
      compiled.re = value.replace(/^#/, "");
    } else if (name === "by") {
      compiled.by = value.replace(/^@/, "");
    } else if (name === "mentions") {
      const raw = value.replace(/^@/, "");
      if (raw === "me")
        throw new Error(`a watcher has no "me": use --mentions @handle`);
      compiled.mentions = raw;
    } else if (name === "text") {
      compiled.text = value;
    }
  }
  if (positional !== null) compiled.channel = positional;
  return compiled;
}

/**
 * Whether a classified event matches a compiled tail. A label is the
 * message's or its thread's root's: `rootLabels` are the latter, for a reply.
 */
function tailMatches(
  tail: CompiledTail,
  event: BoardEventView,
  rootLabels: Readonly<Record<string, string>>,
): boolean {
  const message = event.message;
  if (tail.channel !== undefined) {
    if (message === undefined) return false;
    const channel = tail.channel;
    const matched = channel.endsWith("/")
      ? message.channel === channel.slice(0, -1) ||
        message.channel.startsWith(channel)
      : message.channel === channel;
    if (!matched) return false;
  }
  const thread =
    event.type === "message.posted" ||
    event.type === "message.edited" ||
    event.type === "message.deleted" ||
    event.type === "reaction.added" ||
    event.type === "reaction.removed" ||
    event.type === "labels.changed"
      ? event.payload.thread
      : undefined;
  if (tail.re !== undefined && thread !== tail.re) return false;
  const by = (event.payload as { by?: MessageViewBy }).by ?? null;
  if (tail.by !== undefined) {
    const { name, under } = nameOrUnder(tail.by);
    const handle = message?.author?.handle;
    const canonical =
      by !== null
        ? by.profile !== null && by.principal !== ""
          ? `${by.principal}+${by.profile}`
          : by.principal !== ""
            ? by.principal
            : by.actor
        : null;
    const prefix = under && name.includes(":") ? underPrefix(name) : null;
    const matched =
      (by !== null &&
        (by.actor === name ||
          canonical === name ||
          (under &&
            ((actorParts(name).profile === null && by.principal === name) ||
              (prefix !== null &&
                canonical !== null &&
                leads(prefix, canonical)))))) ||
      (handle !== undefined &&
        (handle.toLowerCase() === name.toLowerCase() ||
          (under &&
            handle.toLowerCase().startsWith(`${name.toLowerCase()}/`))));
    if (!matched) return false;
  }
  if (tail.mentions !== undefined) {
    if (message === undefined) return false;
    const { name, under } = nameOrUnder(tail.mentions);
    const term = mentionTerm(name);
    const prefix = !under
      ? null
      : term.includes(":")
        ? underPrefix(term)
        : `${term}/`;
    if (
      !mentionsIn(message.text, {
        terms: [term],
        prefixes: prefix !== null ? [prefix] : [],
      })
    ) {
      return false;
    }
  }
  if (tail.from !== undefined) {
    if (message === undefined) return false;
    if (
      tail.from === "board" ? message.from !== null : message.from !== tail.from
    ) {
      return false;
    }
  }
  if (tail.text !== undefined) {
    if (message === undefined) return false;
    if (!message.text.toLowerCase().includes(tail.text.toLowerCase()))
      return false;
  }
  if (tail.labels.length > 0) {
    if (message === undefined) return false;
    for (const [name, wanted] of tail.labels) {
      const has = (labels: Readonly<Record<string, string>>): boolean =>
        Object.hasOwn(labels, name) &&
        (wanted === null || wanted.includes(labels[name] ?? ""));
      if (!has(message.labels) && !has(rootLabels)) return false;
    }
  }
  return true;
}

type MessageViewBy = NonNullable<BoardEventView["message"]>["by"];

/**
 * Whether the watcher `id` of `owner` wrote the event itself: it writes as
 * `<owner>+<id>`, and its own writes never wake it. A message it scheduled
 * does, since that is how it asks to be woken later.
 */
function isOwnWrite(owner: string, id: string, event: BoardEventView): boolean {
  if (event.type === "message.posted" && event.message?.schedule) return false;
  const by = (event.payload as { by?: MessageViewBy }).by ?? null;
  return by !== null && by.principal === owner && by.profile === id;
}

/** Every classified event type is a message change; a sync hears them all. */
const MESSAGE_EVENT_TYPES = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "labels.changed",
]);

/** The event's thread, whatever classified it. */
function eventThread(event: BoardEventView): string {
  if (event.message !== undefined) return event.message.thread;
  const payload = event.payload as { thread?: unknown };
  return typeof payload.thread === "string" ? payload.thread : "";
}

/**
 * Whether a journal row's own snapshot says it is one of this backend's
 * persisted-state documents (`src/state/persisted.ts` writes the state
 * markers atomically with the create), which no hold can ever turn into a
 * message: holding one would only pin matching behind it.
 */
function isStateDocRow(row: BdJournalRecord, namespace: string): boolean {
  let snapshot: unknown = row.issue;
  if (typeof snapshot === "string" && snapshot !== "") {
    try {
      snapshot = JSON.parse(snapshot) as unknown;
    } catch {
      return false;
    }
  }
  if (
    snapshot === null ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot)
  )
    return false;
  let metadata: unknown = (snapshot as Record<string, unknown>).metadata;
  if (typeof metadata === "string" && metadata !== "") {
    try {
      metadata = JSON.parse(metadata) as unknown;
    } catch {
      return false;
    }
  }
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  )
    return false;
  const blob = metadata as Record<string, unknown>;
  return blob[`${namespace}.role`] === "state" && `${namespace}.v` in blob;
}

// ---------------------------------------------------------------------------
// The route group.
// ---------------------------------------------------------------------------

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function clampLimit(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw badRequest(
      `limit must be a whole number of at least 1, got ${String(limit)}`,
    );
  }
  return Math.min(limit, max);
}

/** One registration's persisted payload, as the routes read it. */
interface RegistrationData {
  owner: string;
  watch: Record<string, { tail: string }>;
  compiled: Record<string, CompiledTail>;
  sync: { key: string; platform: string }[];
  hash: string;
  /** The journal seq the registration starts matching at. */
  since: string;
}

function asRegistration(
  data: Record<string, JsonValue>,
): RegistrationData | null {
  if (
    typeof data.owner !== "string" ||
    data.watch === null ||
    typeof data.watch !== "object" ||
    Array.isArray(data.watch) ||
    !Array.isArray(data.sync) ||
    typeof data.hash !== "string" ||
    typeof data.since !== "string"
  ) {
    return null;
  }
  const sync: { key: string; platform: string }[] = [];
  for (const entry of data.sync) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      return null;
    const row = entry as Record<string, JsonValue>;
    if (typeof row.key !== "string" || typeof row.platform !== "string")
      return null;
    sync.push({ key: row.key, platform: row.platform });
  }
  // Compiled again from the tails: what is stored was compiled by whichever
  // version registered it.
  const watch = data.watch as unknown as RegistrationData["watch"];
  const compiled: RegistrationData["compiled"] = {};
  for (const [id, spec] of Object.entries(watch)) {
    if (typeof spec?.tail !== "string") return null;
    try {
      compiled[id] = compileTail(spec.tail);
    } catch {
      return null;
    }
  }
  return {
    owner: data.owner,
    watch,
    compiled,
    sync,
    hash: data.hash,
    since: data.since,
  };
}

function asMatchEvent(value: JsonValue): BoardEventView | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  return value as unknown as BoardEventView;
}

/**
 * An event as a match stores it: a posted message's text is in its payload
 * and its message both, and is kept once.
 */
function packEvent(event: BoardEventView): JsonValue {
  const payload = event.payload as { text?: unknown };
  const packed =
    event.message !== undefined && payload.text === event.message.text
      ? { ...event, payload: { ...event.payload, text: null } }
      : event;
  return packed as unknown as JsonValue;
}

function unpackEvent(value: JsonValue): BoardEventView | null {
  const event = asMatchEvent(value);
  if (event === null) return null;
  const payload = event.payload as { text?: unknown };
  if (payload.text !== null || event.message === undefined) return event;
  return {
    ...event,
    payload: { ...event.payload, text: event.message.text },
  } as BoardEventView;
}

/** The registration view a caller sees: nothing of the compiled internals. */
function viewOf(data: RegistrationData): RegistrationView {
  return {
    owner: data.owner,
    watch: Object.fromEntries(
      Object.entries(data.watch).map(([id, spec]) => [id, { tail: spec.tail }]),
    ) as RegistrationData["watch"],
    sync: data.sync.map((entry) => ({ ...entry })),
    hash: data.hash,
    url: null,
  };
}

export function createWatcherRoutes(deps: WatcherRouteDeps): WatcherRoutes {
  const store = deps.store;
  const state: PersistedStore = createPersistedStore(store);
  const principalKeyOf = (who: RouteCaller): string => who.principalId;

  /**
   * Every live registration. Cached in memory between reads: this process
   * is the tracker's only writer (the README's single-writer contract) and
   * registrations change only through this bundle's own register, which
   * keeps the list current. The matcher reads this once per classified event — a
   * fresh bd read per event would put the match behind a serial backlog
   * exactly when the box is busiest.
   */
  let registrationCache: { data: RegistrationData }[] | null = null;
  /** Registrations written so far: a list read across one may lack it. */
  let registrationWrites = 0;
  const registrations = async (): Promise<{ data: RegistrationData }[]> => {
    for (;;) {
      if (registrationCache !== null) return registrationCache;
      const writes = registrationWrites;
      const out: { data: RegistrationData }[] = [];
      for (const record of await state.list("registration")) {
        const data = asRegistration(record.data);
        if (data !== null) out.push({ data });
      }
      if (writes === registrationWrites) registrationCache = out;
    }
  };
  /** Put a registration that was just written in the list, in its owner's place. */
  const noteRegistration = (data: RegistrationData): void => {
    registrationWrites += 1;
    if (registrationCache === null) return;
    const at = registrationCache.findIndex(
      (one) => one.data.owner === data.owner,
    );
    registrationCache =
      at < 0
        ? [...registrationCache, { data }]
        : registrationCache.with(at, { data });
  };

  /** Matches already created, per (owner|watcher|event cursor): one per event per watcher. */
  const issuedKeys = new Set<string>();
  let keysLoaded = false;
  const loadIssuedKeys = async (): Promise<void> => {
    if (keysLoaded) return;
    for (const record of await state.list("match")) {
      const key = record.data.dedupe;
      if (typeof key === "string") issuedKeys.add(key);
    }
    keysLoaded = true;
  };

  const matchView = (data: Record<string, JsonValue>): MatchView | null => {
    const event = unpackEvent(data.event ?? null);
    if (
      typeof data.key !== "string" ||
      typeof data.watcher !== "string" ||
      typeof data.thread !== "string" ||
      typeof data.lease !== "string" ||
      typeof data.attempt !== "number" ||
      event === null
    ) {
      return null;
    }
    return {
      id: data.key,
      watcher: data.watcher,
      thread: data.thread,
      lease: data.lease,
      attempt: data.attempt,
      event,
    };
  };

  /** Build one match payload for a registration's watcher, unleased until pulled. */
  const matchEntry = (
    owner: string,
    watcher: string,
    event: BoardEventView,
    dedupe: string,
  ): { key: string; data: Record<string, JsonValue> } => {
    // Derived from what it matched, so a write tried again is the same match.
    const id = `wm-${createHash("sha256").update(dedupe).digest("hex").slice(0, 24)}`;
    return {
      key: id,
      data: {
        owner,
        watcher,
        thread: eventThread(event),
        lease: "",
        until: null,
        attempt: 0,
        cursor: event.cursor,
        done: false,
        dedupe,
        event: packEvent(event),
      },
    };
  };

  // --- the matcher: its own consumer over the journal the feed reads ---
  //
  // It starts at the head (a restart drops what the previous process hadn't
  // matched, as the watchers doc says), so a fresh backend is matching
  // within a cadence instead of replaying every historical create.

  const labels = createLabels({ namespace: store.codec.namespace });
  const loader = createMessageLoader({
    transport: store.transport,
    codec: store.codec,
    labels,
    authorFor: (slug) => store.authorForSlug(slug),
  });
  // What each message was before a row, from the rows before it: those a
  // previous process matched included, so a change reads as what it changed.
  const history = createMessageHistory({ codec: store.codec, labels });
  const translator = createEventTranslator({
    history,
    loadMessage: loader,
    authorFor: (slug) => store.authorForSlug(slug),
    holdMs: MATCHER_HOLD_MS,
  });
  const cadenceMs = deps.cadenceMs ?? POLL_CADENCE_MS;
  /** The classified checkpoint; null until the start-at-head probe ran. */
  let checkpoint: number | null = null;
  let started: Promise<void> | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  /** The matcher cycle in flight, if any: at most one runs at a time. */
  let pending: Promise<void> | null = null;
  /** Waiters a fresh match releases, for the long-poll. */
  const wakers = new Set<() => void>();
  /**
   * Bare creates waiting for their metadata, each with the row that named
   * it and when the matcher first pended it: a create the translator holds
   * no longer pins the checkpoint — later rows classify while it settles,
   * and each cycle gives it one as-now read until it reads as a message.
   */
  const pendingCreates = new Map<
    string,
    { row: BdJournalRecord; sinceMs: number }
  >();
  const authorFor: AuthorLookup = (slug) => store.authorForSlug(slug);

  /** Events whose matches didn't all land, for the next cycle to try again. */
  const owedEvents: BoardEventView[] = [];

  const wake = (): void => {
    for (const fn of [...wakers]) fn();
    wakers.clear();
  };

  /**
   * The journal's true head, freshly read: the newest seq anything has
   * written, above whatever this matcher has chewed to. A registration
   * starts matching from here — "from now on" is the journal's now, not a
   * backlog this process hasn't caught up with.
   */
  const trueHead = async (): Promise<string> => {
    let cursor = String(checkpoint ?? 0);
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await store.transport.tailEvents(cursor);
      if (page.kind === "truncated") {
        // Read on from the oldest row left, for the history it holds.
        const next = Math.max(0, page.floor - 1);
        if (next <= Number(cursor)) return String(page.head ?? cursor);
        cursor = String(next);
        continue;
      }
      if (page.kind === "disabled") return cursor;
      for (const row of page.events) history.observe(row);
      if (page.events.length === 0 || page.cursor === cursor) {
        return page.cursor;
      }
      cursor = page.cursor;
    }
    return cursor;
  };

  /** One matcher cycle, serialized: a call while one is in flight rides it. */
  const runCycle = (): Promise<void> => {
    if (pending !== null) return pending;
    pending = cycle().finally(() => {
      pending = null;
    });
    return pending;
  };

  const cycle = async (): Promise<void> => {
    if (checkpoint === null) {
      // Start at the head: one probe read places the checkpoint past
      // everything that happened before this process existed.
      checkpoint = Number(await trueHead());
      return;
    }
    for (const event of owedEvents.splice(0)) await matchAll(event);
    const page = await store.transport.tailEvents(String(checkpoint));
    if (page.kind === "truncated") {
      // The floor is the oldest row left: read on from just below it.
      checkpoint = Math.max(checkpoint, page.floor - 1);
      return;
    }
    if (page.kind === "disabled") return;
    for (const row of page.events) {
      if (row.seq <= checkpoint) continue;
      history.observe(row);
      // This backend's own state documents are creates that will never be
      // messages: skip them on the spot instead of spending the hold — and
      // the checkpoint — on each one.
      if (row.op === "create" && isStateDocRow(row, store.codec.namespace)) {
        checkpoint = row.seq;
        continue;
      }
      const outcome = await translator.translate(row);
      if (outcome.kind === "hold") {
        // A bare create whose message isn't readable yet: keep it pending
        // and move the checkpoint past it. Holding the checkpoint here
        // would stall every match behind this one write; the probe below
        // settles the create the moment its metadata lands instead.
        pendingCreates.set(row.issueId, { row, sinceMs: Date.now() });
        checkpoint = Math.max(checkpoint, row.seq);
        continue;
      }
      checkpoint = Math.max(checkpoint, row.seq);
      if (outcome.kind === "event") {
        await matchAll(outcome.view);
      }
    }
    // Settle pending creates, oldest first: one as-now read each, until
    // the issue reads as a message (its posted event, at its create row's
    // cursor) or its window runs out. The window outlives the translator's
    // hold many times over so a slow write is never mistaken for a
    // non-message, and never grows without bound.
    if (pendingCreates.size === 0 || stopped) return;
    const owed = [...pendingCreates.values()].sort(
      (a, b) => a.row.seq - b.row.seq,
    );
    for (const one of owed) {
      if (stopped) return;
      const view = await loader(one.row.issueId);
      if (view !== null) {
        pendingCreates.delete(one.row.issueId);
        await matchAll(postedEvent(one.row, view, authorFor));
      } else if (
        Date.now() - one.sinceMs > PENDING_WINDOW_MS ||
        pendingCreates.size > PENDING_MAX
      ) {
        pendingCreates.delete(one.row.issueId);
      }
    }
  };

  const ensureStarted = (): Promise<void> => {
    if (started === null) {
      started = (async () => {
        // A failed first read is the next tick's to repeat: the matcher
        // serves registrations no one may touch again.
        await runCycle().catch(() => undefined);
        if (stopped) return;
        timer = setInterval(() => {
          void runCycle().catch(() => undefined);
        }, cadenceMs);
        timer.unref?.();
      })();
    }
    return started;
  };

  /** Match every live registration's tails; what fails to land is owed. */
  const matchAll = async (event: BoardEventView): Promise<void> => {
    let owed = false;
    try {
      await loadIssuedKeys();
      const seq = Number(event.cursor);
      const message = event.message;
      let rootLabels: Readonly<Record<string, string>> | null = null;
      const pendingBatch: {
        dedupe: string;
        entry: { key: string; data: Record<string, JsonValue> };
      }[] = [];
      for (const { data } of await registrations()) {
        if (!Number.isSafeInteger(seq) || seq <= Number(data.since)) continue;
        const matched: string[] = [];
        for (const [id, tail] of Object.entries(data.compiled)) {
          if (isOwnWrite(data.owner, id, event)) continue;
          if (
            rootLabels === null &&
            tail.labels.length > 0 &&
            message !== undefined &&
            message.thread !== message.id
          ) {
            rootLabels = (await loader(message.thread))?.labels ?? {};
          }
          if (tailMatches(tail, event, rootLabels ?? {})) matched.push(id);
        }
        if (data.sync.length > 0 && MESSAGE_EVENT_TYPES.has(event.type)) {
          matched.push("@sync");
        }
        for (const id of matched) {
          const dedupe = `${data.owner}|${id}|${event.cursor}`;
          if (issuedKeys.has(dedupe)) continue;
          pendingBatch.push({
            dedupe,
            entry: matchEntry(data.owner, id, event, dedupe),
          });
        }
      }
      if (pendingBatch.length === 1) {
        const only = pendingBatch[0]!;
        try {
          await state.put("match", only.entry.key, only.entry.data);
          issuedKeys.add(only.dedupe);
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 400)) {
            owed = true;
          } else {
            issuedKeys.add(only.dedupe);
          }
        }
      } else if (pendingBatch.length > 1) {
        // Persist all matches for this event in one batched document write;
        // fall back individually on error so one oversized match doesn't block others.
        try {
          await state.putAll(
            "match",
            pendingBatch.map((one) => one.entry),
          );
          for (const one of pendingBatch) issuedKeys.add(one.dedupe);
        } catch {
          for (const one of pendingBatch) {
            try {
              await state.put("match", one.entry.key, one.entry.data);
            } catch (error) {
              if (!(error instanceof HttpError && error.status === 400)) {
                owed = true;
                continue;
              }
            }
            issuedKeys.add(one.dedupe);
          }
        }
      }
    } catch {
      owed = true;
    }
    // The consumer never crashes on one bad write, nor forgets it.
    if (owed) {
      owedEvents.push(event);
      if (owedEvents.length > OWED_MAX) owedEvents.shift();
    }
    wake();
  };

  const routes: WatcherRouteTable = {
    /** Registrations: every one to a caller that manages everywhere, its own otherwise. */
    async watchers(caller: Caller) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const all = await registrations();
      const visible = who.access.everywhere("manage")
        ? all
        : all.filter((one) => one.data.owner === who.principalId);
      return { watchers: visible.map((one) => viewOf(one.data)) };
    },

    /**
     * Register: replaces the principal's registration. Wake-by-path and
     * wake-by-url answer their 501s — this board wakes nothing, and its
     * discovery omits `wake_by_path` to say so.
     */
    async register(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      const body = input as {
        path?: unknown;
        url?: unknown;
        branch?: unknown;
        watch?: unknown;
        sync?: unknown;
      };
      if (typeof body.path === "string" && body.path.length > 0) {
        throw new HttpError(
          501,
          "no_wake_by_path",
          "this board wakes nothing by path: pull your matches instead",
        );
      }
      if (typeof body.url === "string" && body.url.length > 0) {
        throw new HttpError(
          501,
          "no_wake_by_url",
          "this board wakes nothing by url: pull your matches instead",
        );
      }
      if (
        body.watch === null ||
        typeof body.watch !== "object" ||
        Array.isArray(body.watch)
      ) {
        throw badRequest("a registration needs a watch map");
      }
      const watch = body.watch as Record<string, { tail: string }>;
      const ids = Object.keys(watch);
      if (ids.length > REGISTERED_WATCHERS_MAX) {
        throw badRequest(
          `a registration holds at most ${REGISTERED_WATCHERS_MAX} watchers, got ${ids.length}`,
          "too_many_watchers",
        );
      }
      const compiled: Record<string, CompiledTail> = {};
      for (const [id, spec] of Object.entries(watch)) {
        if (id.length === 0 || id.length > 100) {
          throw badRequest(
            `watch ${JSON.stringify(id)}: the id is 1 to 100 characters`,
          );
        }
        if (
          spec === null ||
          typeof spec !== "object" ||
          typeof spec.tail !== "string"
        ) {
          throw badRequest(`watch ${id}: a tail is a string`);
        }
        if (spec.tail.length > 1000) {
          throw badRequest(`watch ${id}: the tail is 1000 characters at most`);
        }
        try {
          compiled[id] = compileTail(spec.tail);
        } catch (error) {
          throw badRequest(
            `watch ${id}: ${(error as Error).message}`,
            "invalid_tail",
          );
        }
      }
      const sync: { key: string; platform: string }[] = [];
      if (body.sync !== undefined && body.sync !== null) {
        if (!Array.isArray(body.sync))
          throw badRequest("sync entries are an array");
        for (const entry of body.sync) {
          if (entry === null || typeof entry !== "object") {
            throw badRequest("a sync entry is { key, platform }");
          }
          const row = entry as Record<string, unknown>;
          if (typeof row.key !== "string" || typeof row.platform !== "string") {
            throw badRequest("a sync entry is { key, platform }");
          }
          if (
            row.key.length === 0 ||
            row.key.length > 64 ||
            row.platform.length === 0 ||
            row.platform.length > 64
          ) {
            throw badRequest(
              "a sync entry's key and platform are 1 to 64 characters",
            );
          }
          sync.push({ key: row.key, platform: row.platform });
        }
        if (sync.length > 32)
          throw badRequest("at most 32 sync entries", "too_many_sync");
        if (!who.access.anywhere("sync")) {
          throw forbidden(
            "this token can't register a sync here: it needs sync",
          );
        }
      }
      // The registration matches events from now on: make sure the matcher
      // is live, then take the journal's true head as the start — not this
      // process's chewed checkpoint, which may sit behind a backlog and
      // would otherwise re-match history the registration never asked for.
      await ensureStarted();
      const since = await trueHead();
      const hash = createHash("sha256")
        .update(JSON.stringify({ watch, sync }))
        .digest("hex")
        .slice(0, 32);
      const data: RegistrationData = {
        owner: who.principalId,
        watch,
        compiled,
        sync,
        hash,
        since,
      };
      await state.put(
        "registration",
        principalKeyOf(who),
        data as unknown as Record<string, JsonValue>,
      );
      noteRegistration(data);
      return viewOf(data);
    },

    /**
     * Pull: the caller's runnable matches, one thread at a time and in
     * order, each leased five minutes; long-polled up to `wait` seconds.
     */
    async matches(caller, input, signal) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      const registered = (await registrations()).some(
        (one) => one.data.owner === who.principalId,
      );
      if (!registered) {
        throw new HttpError(
          404,
          "no_registration",
          "this token has no registration here",
        );
      }
      const limit = clampLimit(
        input.limit,
        MATCHES_LIMIT_DEFAULT,
        MATCHES_LIMIT_MAX,
      );
      const waitMs =
        Math.min(
          Math.max(Math.floor(input.wait ?? 0), 0),
          MATCHES_WAIT_CAP_SECONDS,
        ) * 1000;
      const deadline = Date.now() + waitMs;

      /**
       * The runnable matches: each watcher's oldest in each thread, unless a
       * pull still holds it. Chosen and leased in one gated section, so two
       * pulls never hand out the same one.
       */
      const pull = async (): Promise<MatchView[]> => {
        const token = randomUUID().replace(/-/g, "").slice(0, 32);
        const leased = await state.rewrite("match", (records) => {
          const now = Date.now();
          const mine = records
            .filter((record) => record.data.owner === who.principalId)
            .map((record) => ({ record, cursor: Number(record.data.cursor) }))
            .sort((a, b) => a.cursor - b.cursor);
          const out: { key: string; data: Record<string, JsonValue> }[] = [];
          const lanes = new Set<string>();
          let handed = 0;
          for (const { record } of mine) {
            if (handed >= limit) break;
            const { data } = record;
            const view = matchView(data);
            if (view === null) continue;
            const lane = JSON.stringify([view.watcher, view.thread]);
            if (lanes.has(lane)) continue;
            const held = view.lease !== "";
            const until = typeof data.until === "number" ? data.until : 0;
            if (held && until > now) {
              lanes.add(lane); // what follows in its thread waits for it
              continue;
            }
            // A lease that ran out was a try that never answered.
            const attempt = view.attempt + (held ? 1 : 0);
            const channel = view.event.message?.channel;
            const seen =
              view.watcher === "@sync"
                ? channel === undefined
                  ? who.access.everywhere("sync")
                  : who.access.can("sync", channel)
                : channel === undefined
                  ? who.access.readsAll
                  : who.access.readable(channel);
            if (attempt >= MATCH_TRIES_MAX || !seen) {
              out.push({ key: record.key, data: { ...data, done: true } });
              continue;
            }
            lanes.add(lane);
            handed += 1;
            out.push({
              key: record.key,
              data: {
                ...data,
                lease: token,
                until: now + MATCH_LEASE_MS,
                attempt,
              },
            });
          }
          return out;
        });
        return leased
          .filter((record) => record.data.done !== true)
          .map((record) => matchView(record.data))
          .filter((one): one is MatchView => one !== null);
      };

      for (;;) {
        if (signal?.aborted) return { matches: [] };
        // Drive a matcher cycle before pulling so a post that just landed
        // matches immediately without waiting for a cadence sleep.
        await runCycle().catch(() => undefined);
        const picked = await pull();
        if (picked.length > 0) return { matches: picked };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { matches: [] };
        // A fresh match releases early; the cadence sleep is the fallback.
        await new Promise<void>((resolve) => {
          const release = () => {
            clearTimeout(timer);
            wakers.delete(release);
            resolve();
          };
          // A caller waits on this, bounded: it holds the process open.
          const timer = setTimeout(release, Math.min(cadenceMs, remaining));
          wakers.add(release);
        });
      }
    },

    /** Settle one leased match: done, an error to retry, or a skip to drop. */
    async ack(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      await state
        .patch("match", input.id, (data) => {
          if (data.owner !== who.principalId) throw NO_MATCH(input.id);
          if (data.done === true) throw NO_MATCH(input.id);
          const until = typeof data.until === "number" ? data.until : 0;
          if (data.lease !== input.lease || until <= Date.now()) {
            throw new HttpError(
              409,
              "stale_lease",
              "that lease ran out, and the match was pulled again",
            );
          }
          if (input.skip === true)
            return { ...data, done: true, dropped: true, lease: "" };
          if (input.error !== undefined) {
            const attempt = typeof data.attempt === "number" ? data.attempt : 0;
            // Five tries and the match is given up on, as watch.failed is.
            if (attempt + 1 >= MATCH_TRIES_MAX)
              return { ...data, done: true, failed: true, lease: "" };
            return { ...data, lease: "", until: null, attempt: attempt + 1 };
          }
          return { ...data, done: true, lease: "" };
        })
        .catch((error: unknown) => {
          // Settled matches aren't kept, so one acked twice isn't there.
          if (error instanceof HttpError && error.code === "not_found") {
            throw NO_MATCH(input.id);
          }
          throw error;
        });
      return { ok: true as const };
    },
  };

  function NO_MATCH(id: string): HttpError {
    return new HttpError(
      404,
      "no_match",
      `no match ${JSON.stringify(id)} is waiting`,
    );
  }

  // The matcher runs from bundle construction: a backend that never
  // registers still serves matches for registrations that persist from a
  // previous process, and its head is caught up by the time register reads it.
  void ensureStarted();

  return {
    routes: guardBdRoutes(routes),
    ready: ensureStarted,
    stop: () => {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      wake();
    },
  };
}
