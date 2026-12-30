/**
 * Pure types, record codec, timing math, validation, and view/caller helpers
 * for `src/routes/schedules.ts`.
 */
import {
  HttpError,
  duration,
  type ActorView,
  type Attachment,
  type BoardBinding,
  type Caller,
  type ScheduleView,
} from "@vercel/board";
import type { RouteCaller } from "../../state/persisted.ts";
import { wroteAsAuthor } from "../../model/profiles.ts";
import type { JsonValue } from "../../model/types.ts";

/** A message's text, at most. */
export const SCHEDULE_TEXT_MAX = 10_000;
/** The shortest repeat. */
export const SCHEDULE_EVERY_MIN_MS = 60_000;
/** The longest repeat, and the furthest out a schedule reaches. */
export const SCHEDULE_YEAR_MS: number = 366 * 24 * 60 * 60 * 1000;
/** How far past an `at` may be before it's refused. */
export const SCHEDULE_PAST_GRACE_MS = 60_000;

/** The furthest from the epoch a `Date` reaches. */
const DATE_MAX_MS = 8.64e15;
const SCHEDULE_BARE_NUM_RE = /^[1-9][0-9]{0,15}$/;
const SCHEDULE_LEADING_S_RE = /^s{1,2}/;

export type Who = { actor: string; principal: string; profile: string | null };

/** Who a schedule sends as, enough to make its caller again at each send. */
export type Creator =
  | {
      kind: "verified";
      author: Who;
      /** What verified it: work its access out again at each send. */
      principal: {
        id: string;
        kind: string;
        handle: string;
        facts?: JsonValue;
        scope?: string;
      };
      actor: Record<string, JsonValue>;
    }
  | {
      kind: "self";
      self: string | null;
      can: string | null;
      profile: JsonValue;
    };

/** One schedule as its issue keeps it; its text is the issue's description. */
export interface ScheduleRecord {
  /** Its number, as clients see it: `s<n>`. */
  n: number;
  channel: string;
  /** The thread root it replies in, or null when each send starts a thread. */
  re: string | null;
  labels: Record<string, string>;
  noSync: boolean;
  attachments: Attachment[];
  first: number;
  every: number | null;
  until: number | null;
  times: number | null;
  sent: number;
  next: number | null;
  last: string | null;
  canceled: {
    by: Who;
    reason: "canceled" | "thread_deleted" | "dropped" | "revoked";
  } | null;
  createdAt: string;
  by: Who;
  /** The creator's display card, as it was when it scheduled. */
  author: { kind: string; handle: string; name: string; avatar: string | null };
  as: Creator;
}

export interface Schedule {
  issueId: string;
  text: string;
  record: ScheduleRecord;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isWho = (value: unknown): value is Who =>
  isObject(value) &&
  typeof value.actor === "string" &&
  typeof value.principal === "string" &&
  (value.profile === null || typeof value.profile === "string");

const isMillisOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isFinite(value));

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Math.abs(value) <= DATE_MAX_MS;

/** Decode one schedule record, or null when it isn't one (never throws). */
export function decodeScheduleRecord(raw: unknown): ScheduleRecord | null {
  if (!isObject(raw)) return null;
  const r = raw;
  if (typeof r.n !== "number" || !Number.isSafeInteger(r.n) || r.n < 1)
    return null;
  if (typeof r.channel !== "string" || r.channel === "") return null;
  if (r.re !== null && typeof r.re !== "string") return null;
  if (!isObject(r.labels)) return null;
  for (const v of Object.values(r.labels)) {
    if (typeof v !== "string") return null;
  }
  if (typeof r.noSync !== "boolean") return null;
  if (
    !Array.isArray(r.attachments) ||
    !r.attachments.every((one) => isObject(one) && typeof one.id === "string")
  ) {
    return null;
  }
  if (!isTime(r.first)) return null;
  if (r.until !== null && !isTime(r.until)) return null;
  if (r.next !== null && !isTime(r.next)) return null;
  if (!isMillisOrNull(r.every) || !isMillisOrNull(r.times)) return null;
  if (typeof r.sent !== "number") return null;
  if (r.last !== null && typeof r.last !== "string") return null;
  if (
    r.canceled !== null &&
    !(
      isObject(r.canceled) &&
      isWho(r.canceled.by) &&
      typeof r.canceled.reason === "string"
    )
  ) {
    return null;
  }
  if (typeof r.createdAt !== "string" || !isWho(r.by)) return null;
  if (!isObject(r.author) || typeof r.author.handle !== "string") return null;
  if (!isObject(r.as) || (r.as.kind !== "verified" && r.as.kind !== "self"))
    return null;
  // Every field checked above: the stored record is this shape.
  return raw as unknown as ScheduleRecord;
}

/** The send after one due at `at`: the next slot after now, so downtime skips missed slots. */
export function nextSend(
  record: ScheduleRecord,
  n: number,
  at: number,
  now: number,
): number | null {
  if (record.every === null) return null;
  if (record.times !== null && n + 1 >= record.times) return null;
  const next =
    at + record.every * Math.max(1, Math.floor((now - at) / record.every) + 1);
  return record.until !== null && next > record.until ? null : next;
}

/**
 * A schedule's number from its ID: `s12`, and `12` from a client that strips
 * the `s`, and `ss12` from one that adds another.
 */
export function scheduleNumber(id: string): number | null {
  const bare = id.replace(SCHEDULE_LEADING_S_RE, "");
  if (!SCHEDULE_BARE_NUM_RE.test(bare)) return null;
  const n = Number(bare);
  return Number.isSafeInteger(n) ? n : null;
}

export const badRequest = (message: string): HttpError =>
  new HttpError(400, "invalid_request", message);

export const scheduleNotFound = (id: string): HttpError =>
  new HttpError(404, "schedule_not_found", `schedule not found: ${id}`);

export const messageNotFound = (id: string): HttpError =>
  new HttpError(404, "message_not_found", `message not found: #${id}`);

/** A duration as a number of milliseconds, or a 400. */
export function parseMillis(value: string, what: string): number {
  try {
    const ms = duration(value);
    if (!Number.isFinite(ms) || ms < 0) throw new Error("negative");
    return ms;
  } catch {
    throw badRequest(`${what}: ${value} isn't a duration like 30s, 10m, or 1h`);
  }
}

/** An instant as epoch milliseconds, or a 400. */
export function parseInstant(value: string, what: string): number {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw badRequest(`${what}: ${value} isn't a time`);
  return at;
}

export function whoOf(caller: RouteCaller): Who {
  return {
    actor: caller.actorId,
    principal: caller.principalId,
    profile: caller.profile,
  };
}

/** What the creator is, kept so each send can be made as it again. */
export function creatorOf(caller: Caller): Creator {
  if ("identity" in caller) {
    const { author, principal, actor } = caller.identity;
    return {
      kind: "verified",
      author: {
        actor: author.actor,
        principal: author.principal,
        profile: author.profile,
      },
      principal: {
        id: principal.id,
        kind: principal.kind,
        handle: principal.handle,
        ...(principal.facts !== undefined && {
          facts: JSON.parse(JSON.stringify(principal.facts)) as JsonValue,
        }),
        ...(principal.scope !== undefined && { scope: principal.scope }),
      },
      actor: JSON.parse(JSON.stringify(actor)) as Record<string, JsonValue>,
    };
  }
  return {
    kind: "self",
    self: caller.self,
    can: caller.can ?? null,
    profile:
      caller.profile === undefined
        ? null
        : (JSON.parse(JSON.stringify(caller.profile)) as JsonValue),
  };
}

/** The creator's caller at send `n`, as board() would hand it: its access worked out again now. */
export async function callerAt(
  binding: BoardBinding,
  creator: Creator,
  id: number,
  n: number,
): Promise<Caller | null> {
  const origin = {
    via: { kind: "schedule" as const, id },
    schedule: { id, n },
  };
  if (creator.kind === "self") {
    return {
      self: creator.self,
      ...(creator.can !== null && { can: creator.can }),
      ...(creator.profile !== null && {
        profile: creator.profile as unknown as NonNullable<
          Extract<Caller, { self: string | null }>["profile"]
        >,
      }),
      origin,
    };
  }
  // The stored principal is the `Known` board() verified at creation.
  type Known = Parameters<BoardBinding["accessNow"]>[0];
  const known = creator.principal as unknown as Known;
  const access = await binding.accessNow(known);
  if (access === null) return null;
  type Identity = Extract<Caller, { identity: unknown }>["identity"];
  const identity = {
    principal: { ...known, expiresAt: null, access },
    author: creator.author,
    actor: creator.actor,
  } as unknown as Identity;
  return { identity, origin };
}

/** The channel a schedule is in now: one that replies follows its thread. */
export function placedWith(
  schedule: Schedule,
  rootChannel: string | undefined,
): Schedule {
  if (rootChannel === undefined || rootChannel === schedule.record.channel) {
    return schedule;
  }
  return {
    ...schedule,
    record: { ...schedule.record, channel: rootChannel },
  };
}

export function scheduleViewOf(schedule: Schedule): ScheduleView {
  const r = schedule.record;
  const author: ActorView = {
    kind: r.author.kind as ActorView["kind"],
    handle: r.author.handle,
    name: r.author.name,
    avatar: r.author.avatar,
  };
  return {
    id: `s${r.n}`,
    channel: r.channel,
    re: r.re,
    text: schedule.text,
    labels: { ...r.labels },
    noSync: r.noSync,
    attachments: r.attachments.map((file) => ({ ...file })),
    first: new Date(r.first).toISOString(),
    every: r.every,
    until: r.until === null ? null : new Date(r.until).toISOString(),
    times: r.times,
    sent: r.sent,
    next: r.next === null ? null : new Date(r.next).toISOString(),
    last: r.last,
    state:
      r.canceled !== null ? "canceled" : r.next === null ? "done" : "pending",
    canceled:
      r.canceled === null
        ? null
        : { by: { ...r.canceled.by }, reason: r.canceled.reason },
    by: { ...r.by },
    author,
    createdAt: r.createdAt,
  };
}

/** Whether `who` made it, as far as seeing and canceling goes: and may still post there. */
export function createdBy(record: ScheduleRecord, who: RouteCaller): boolean {
  return (
    wroteAsAuthor(record.by, who) && who.access.can("post", record.channel)
  );
}
