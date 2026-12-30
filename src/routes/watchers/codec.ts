import { createHash } from "node:crypto";
import {
  HttpError,
  type BoardEventView,
  type MatchView,
  type RegistrationView,
} from "@vercel/board";
import type { BdJournalRecord } from "../../bd/transport.ts";
import type { JsonValue } from "../../model/types.ts";
import type { RouteCaller, StateRecord } from "../../state/persisted.ts";
import { compileTail, type CompiledTail } from "./tails.ts";

/** How many watchers one registration may hold (the protocol's own bound). */
export const REGISTERED_WATCHERS_MAX: number = 32;
/** A pulled match is leased for five minutes. */
export const MATCH_LEASE_MS: number = 5 * 60_000;
/** Pull page size: what a read answers without a limit, and at most. */
export const MATCHES_LIMIT_DEFAULT: number = 10;
export const MATCHES_LIMIT_MAX: number = 50;
/** How long a pull may hold, in seconds (the protocol's own cap). */
export const MATCHES_WAIT_CAP_SECONDS: number = 25;
/** Tries a match gets before an erroring run is given up on. */
export const MATCH_TRIES_MAX: number = 5;
/** The journal re-read cadence of the matcher (ms): bd spawns cost engine startup, so this is not a hot loop. */
export const POLL_CADENCE_MS: number = 1000;
/** How long a bare create may wait for its metadata in the matcher (ms). */
export const MATCHER_HOLD_MS: number = 4000;
/**
 * How long a bare create may stay pending — unreadable as a message yet —
 * before the matcher gives up on it (ms), and how many may wait at once.
 * Outliving the hold many times over keeps a slow write from being
 * mistaken for a non-message; the caps keep a pathological journal from
 * growing the probe forever.
 */
export const PENDING_WINDOW_MS: number = 60_000;
export const PENDING_MAX: number = 64;
/** How many events may wait for a match write that failed to be tried again. */
export const OWED_MAX: number = 1_000;

type MessageViewBy = NonNullable<BoardEventView["message"]>["by"];

/** Every classified event type is a message change; a sync hears them all. */
export const MESSAGE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "labels.changed",
]);

/** One registration's live in-memory payload, with precomputed hot-path fields. */
export interface RegistrationData {
  owner: string;
  watch: Record<string, { tail: string }>;
  compiled: Record<string, CompiledTail>;
  /** Pre-materialized `[id, compiledTail]` pairs to avoid per-event `Object.entries`. */
  compiledEntries: readonly (readonly [string, CompiledTail])[];
  sync: { key: string; platform: string }[];
  hash: string;
  /** The journal seq the registration starts matching at. */
  since: string;
  /** Parsed numeric value of `since` (`NaN` if non-numeric). */
  sinceNum: number;
  /** Normalized base URL for opt-in `POST <url>/wake`, or null when pulling. */
  url: string | null;
}

export interface ParsedRegisterInput {
  watch: Record<string, { tail: string }>;
  compiled: Record<string, CompiledTail>;
  compiledEntries: readonly (readonly [string, CompiledTail])[];
  sync: { key: string; platform: string }[];
}

export function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function noMatch(id: string): HttpError {
  return new HttpError(
    404,
    "no_match",
    `no match ${JSON.stringify(id)} is waiting`,
  );
}

export function clampLimit(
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

/**
 * Whether the watcher `id` of `owner` wrote the event itself: it writes as
 * `<owner>+<id>`, and its own writes never wake it. A message it scheduled
 * does, since that is how it asks to be woken later.
 */
export function isOwnWrite(
  owner: string,
  id: string,
  event: BoardEventView,
): boolean {
  if (event.type === "message.posted" && event.message?.schedule) return false;
  const by = (event.payload as { by?: MessageViewBy }).by ?? null;
  return by !== null && by.principal === owner && by.profile === id;
}

/** The event's thread, whatever classified it. */
export function eventThread(event: BoardEventView): string {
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
export function isStateDocRow(
  row: BdJournalRecord,
  namespace: string,
): boolean {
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

/** Whether at least one registration holds a compiled tail or sync entry. */
export function hasActiveWatchers(
  registrations: readonly { data: RegistrationData }[],
): boolean {
  for (let i = 0; i < registrations.length; i += 1) {
    const data = registrations[i]!.data;
    if (data.compiledEntries.length > 0 || data.sync.length > 0) return true;
  }
  return false;
}

/**
 * Lowest `since` seq across all active registrations, or `Infinity` when none
 * have any compiled tail or sync entry (and `-Infinity` if any has a non-numeric
 * `since` so matching stays conservative).
 */
export function minActiveSince(
  registrations: readonly { data: RegistrationData }[],
): number {
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < registrations.length; i += 1) {
    const data = registrations[i]!.data;
    if (data.compiledEntries.length === 0 && data.sync.length === 0) continue;
    if (Number.isNaN(data.sinceNum)) return Number.NEGATIVE_INFINITY;
    if (data.sinceNum < min) min = data.sinceNum;
  }
  return min;
}

export function asRegistration(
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
  const compiledEntries: [string, CompiledTail][] = [];
  for (const [id, spec] of Object.entries(watch)) {
    if (typeof spec?.tail !== "string") return null;
    try {
      const tail = compileTail(spec.tail);
      compiled[id] = tail;
      compiledEntries.push([id, tail]);
    } catch {
      return null;
    }
  }
  return {
    owner: data.owner,
    watch,
    compiled,
    compiledEntries,
    sync,
    hash: data.hash,
    since: data.since,
    sinceNum: Number(data.since),
    url: typeof data.url === "string" && data.url.length > 0 ? data.url : null,
  };
}

/** Persisted representation of a registration without transient in-memory fields. */
export function toPersistedRegistration(
  data: RegistrationData,
): Record<string, JsonValue> {
  return {
    owner: data.owner,
    watch: data.watch,
    compiled: data.compiled,
    sync: data.sync,
    hash: data.hash,
    since: data.since,
    url: data.url,
  } as unknown as Record<string, JsonValue>;
}

export function asMatchEvent(value: JsonValue): BoardEventView | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  return value as unknown as BoardEventView;
}

/**
 * An event as a match stores it: a posted message's text is in its payload
 * and its message both, and is kept once.
 */
export function packEvent(event: BoardEventView): JsonValue {
  const payload = event.payload as { text?: unknown };
  const packed =
    event.message !== undefined && payload.text === event.message.text
      ? { ...event, payload: { ...event.payload, text: null } }
      : event;
  return packed as unknown as JsonValue;
}

export function unpackEvent(value: JsonValue): BoardEventView | null {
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
export function viewOf(data: RegistrationData): RegistrationView {
  return {
    owner: data.owner,
    watch: Object.fromEntries(
      Object.entries(data.watch).map(([id, spec]) => [id, { tail: spec.tail }]),
    ) as RegistrationData["watch"],
    sync: data.sync.map((entry) => ({ ...entry })),
    hash: data.hash,
    url: data.url,
  };
}

export function matchView(data: Record<string, JsonValue>): MatchView | null {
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
}

/** Build one match payload for a registration's watcher, unleased until pulled. */
export function matchEntry(
  owner: string,
  watcher: string,
  event: BoardEventView,
  dedupe: string,
): { key: string; data: Record<string, JsonValue> } {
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
}

/** Validate and compile the `watch` and `sync` fields of a `register()` request. */
export function parseRegisterInput(
  who: RouteCaller,
  body: { watch?: unknown; sync?: unknown },
): ParsedRegisterInput {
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
  const compiledEntries: [string, CompiledTail][] = [];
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
      const tail = compileTail(spec.tail);
      compiled[id] = tail;
      compiledEntries.push([id, tail]);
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
      throw forbidden("this token can't register a sync here: it needs sync");
    }
  }
  return { watch, compiled, compiledEntries, sync };
}

/**
 * Select runnable matches for `who` in cursor order, one active lease per
 * `(watcher, thread)` lane, without unpacking packed events on skipped,
 * actively leased, or dropped records.
 */
export function selectMatchesForPull(
  records: readonly StateRecord[],
  who: RouteCaller,
  limit: number,
  token: string,
  now: number,
): { key: string; data: Record<string, JsonValue> }[] {
  const mine: { record: StateRecord; cursor: number }[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.data.owner === who.principalId) {
      mine.push({ record, cursor: Number(record.data.cursor) });
    }
  }
  if (mine.length === 0) return [];
  if (mine.length > 1) mine.sort((a, b) => a.cursor - b.cursor);

  const out: { key: string; data: Record<string, JsonValue> }[] = [];
  const lanes = new Set<string>();
  let handed = 0;
  for (let i = 0; i < mine.length; i += 1) {
    if (handed >= limit) break;
    const record = mine[i]!.record;
    const { data } = record;
    const rawEvent = asMatchEvent(data.event ?? null);
    if (
      typeof data.key !== "string" ||
      typeof data.watcher !== "string" ||
      typeof data.thread !== "string" ||
      typeof data.lease !== "string" ||
      typeof data.attempt !== "number" ||
      rawEvent === null
    ) {
      continue;
    }
    const lane = `${data.watcher}\0${data.thread}`;
    if (lanes.has(lane)) continue;
    const held = data.lease !== "";
    const until = typeof data.until === "number" ? data.until : 0;
    if (held && until > now) {
      lanes.add(lane); // what follows in its thread waits for it
      continue;
    }
    // A lease that ran out was a try that never answered.
    const attempt = data.attempt + (held ? 1 : 0);
    const channel = rawEvent.message?.channel;
    const seen =
      data.watcher === "@sync"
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
}
