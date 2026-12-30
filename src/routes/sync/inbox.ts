import { randomUUID } from "node:crypto";
import {
  HttpError,
  type Protocol,
  type ProtocolMethods,
  type SourceEvent,
} from "@vercel/board";
import type { JsonValue } from "../../model/types.ts";
import {
  routeCallerOf,
  type RouteCaller,
  type StateRecord,
} from "../../state/persisted.ts";
import {
  badRequest,
  forbidden,
  isStateCorrupt,
  needSyncRecords,
} from "./helpers.ts";
import {
  INBOX_BATCH_MAX,
  INBOX_EVENT_ID_MAX,
  INBOX_LEASE_MS,
  INBOX_LIMIT_DEFAULT,
  INBOX_LIMIT_MAX,
  INBOX_TRIES_MAX,
  type SyncContext,
} from "./types.ts";

/** An event's record key: its platform ID is its sync key's own. */
function inboxKeyOf(who: RouteCaller, sync: string, id: string): string {
  return `${who.principalId}|${sync}|${id}`;
}

/** The key earlier versions stored an event under. */
function legacyInboxKeyOf(who: RouteCaller, id: string): string {
  return `${who.principalId}|${id}`;
}

function seqOf(record: StateRecord): number {
  return typeof record.data.seq === "number" ? record.data.seq : 0;
}

/** The platform's own event id. */
function eventIdOf(record: StateRecord): string {
  if (typeof record.data.id === "string") return record.data.id;
  return record.key.slice(record.key.indexOf("|") + 1);
}

/** The platform channel an event came from. */
function eventChannelOf(record: StateRecord): string {
  const event = record.data.event;
  const channel =
    event !== null && typeof event === "object" && !Array.isArray(event)
      ? event.channel
      : undefined;
  return typeof channel === "string" ? channel : "";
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

function NO_ITEM(): HttpError {
  return new HttpError(
    404,
    "no_item",
    "no inbox event by that id is waiting for this token",
  );
}

export function createSyncInboxHandlers(
  ctx: SyncContext,
): Pick<
  ProtocolMethods,
  | "inboxPush"
  | "inboxNext"
  | "inboxAck"
  | "inbox"
  | "typing"
  | "readSource"
  | "joinSource"
  | "synced"
  | "linked"
> {
  const { store, state } = ctx;

  return {
    /** Platform events into the caller's inbox, deduplicated by their platform IDs. */
    async inboxPush(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "push to an inbox");
      const events = input.events;
      if (events.length > INBOX_BATCH_MAX) {
        throw badRequest(
          `an inbox push carries at most ${INBOX_BATCH_MAX} events`,
          "too_many_events",
        );
      }
      for (const one of events) {
        if (one.id.length === 0 || one.id.length > INBOX_EVENT_ID_MAX) {
          throw badRequest(
            `an inbox event ID is ${INBOX_EVENT_ID_MAX} characters at most, got ${one.id.length}`,
          );
        }
        for (const location of [
          one.event.channel,
          one.event.thread,
          "subthread" in one.event ? one.event.subthread : null,
        ]) {
          if (location !== null && !location.startsWith(`${input.key}:`)) {
            throw badRequest(
              `an inbox's platform locations belong to its sync key: ${location} isn't ${input.key}'s`,
            );
          }
        }
      }
      if (events.length === 0) return { ok: true };
      // Batch dedupe, sequence allocation, and persistence across the whole push
      // instead of 4-5 sequential bd spawns per event. `state.list("inbox")`
      // skips corrupt state documents cleanly (R24), matching `inboxGetOrSkip`.
      await store.gate.run(
        `inbox:${who.principalId}:${input.key}`,
        async () => {
          const existing = await state.list("inbox");
          const existingByKey = new Map(
            existing.map((record) => [record.key, record]),
          );
          const seenKeys = new Set<string>();
          const fresh: { key: string; one: (typeof events)[number] }[] = [];
          for (const one of events) {
            const key = inboxKeyOf(who, input.key, one.id);
            if (seenKeys.has(key) || existingByKey.has(key)) continue;
            const legacy = existingByKey.get(legacyInboxKeyOf(who, one.id));
            if (legacy !== undefined && legacy.data.inbox === input.key)
              continue;
            seenKeys.add(key);
            fresh.push({ key, one });
          }
          if (fresh.length === 0) return;
          const firstSeq = await store.nextSeqBatch(fresh.length);
          const now = new Date().toISOString();
          await state.putAll(
            "inbox",
            fresh.map(({ key, one }, index) => ({
              key,
              data: {
                owner: who.principalId,
                inbox: input.key,
                id: one.id,
                at: now,
                thread: one.event.thread,
                seq: firstSeq + index,
                lease: "",
                until: null,
                attempt: 0,
                done: false,
                event: one.event as unknown as JsonValue,
                rawText: JSON.stringify(one.raw ?? null),
              },
            })),
          );
        },
      );
      return { ok: true };
    },

    /** The caller's next inbox events, leased, one platform thread at a time and in order. */
    async inboxNext(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "pull from an inbox");
      const limit = clampLimit(
        input.limit,
        INBOX_LIMIT_DEFAULT,
        INBOX_LIMIT_MAX,
      );
      // Chosen and leased in one gated section, so two pulls never hand out
      // the same event.
      const token = randomUUID().replace(/-/g, "").slice(0, 32);
      const leased = await state.rewrite("inbox", (records) => {
        const now = Date.now();
        const waiting = records
          .filter(
            ({ data }) =>
              data.owner === who.principalId &&
              data.inbox === input.key &&
              data.done !== true,
          )
          .sort((a, b) => seqOf(a) - seqOf(b));
        const out: { key: string; data: Record<string, JsonValue> }[] = [];
        const threads = new Set<string>();
        let handed = 0;
        for (const { key, data } of waiting) {
          if (handed >= limit) break;
          const thread = typeof data.thread === "string" ? data.thread : "";
          if (thread === "" || threads.has(thread)) continue; // one at a time, per thread
          const held = typeof data.lease === "string" && data.lease !== "";
          const until = typeof data.until === "number" ? data.until : 0;
          if (held && until > now) {
            threads.add(thread); // what follows in its thread waits for it
            continue;
          }
          // A lease that ran out was a try that never answered.
          const attempt =
            (typeof data.attempt === "number" ? data.attempt : 0) +
            (held ? 1 : 0);
          if (attempt >= INBOX_TRIES_MAX) {
            out.push({ key, data: { ...data, done: true, lease: "" } });
            continue;
          }
          threads.add(thread);
          handed += 1;
          out.push({
            key,
            data: {
              ...data,
              lease: token,
              until: now + INBOX_LEASE_MS,
              attempt,
            },
          });
        }
        return out;
      });
      const items: Protocol["inboxNext"]["output"]["items"] = [];
      for (const record of leased) {
        if (record.data.done === true) continue;
        const event = record.data.event;
        if (event === null || typeof event !== "object" || Array.isArray(event))
          continue;
        const rawText = record.data.rawText;
        items.push({
          id: eventIdOf(record),
          key: typeof record.data.inbox === "string" ? record.data.inbox : "",
          thread:
            typeof record.data.thread === "string" ? record.data.thread : "",
          lease: typeof record.data.lease === "string" ? record.data.lease : "",
          attempt:
            typeof record.data.attempt === "number" ? record.data.attempt : 0,
          event:
            event as Protocol["inboxNext"]["output"]["items"][number]["event"],
          raw:
            typeof rawText === "string"
              ? (JSON.parse(rawText) as JsonValue)
              : null,
        });
      }
      return { items };
    },

    /** How an inbox event went: done, or an error to try again. */
    async inboxAck(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "ack an inbox event");
      /** The ack's checks and mutation, shared by both write paths. */
      const ack = (
        data: Record<string, JsonValue>,
      ): Record<string, JsonValue> => {
        if (
          data.owner !== who.principalId ||
          data.inbox !== input.key ||
          data.done === true
        ) {
          throw NO_ITEM();
        }
        const until = typeof data.until === "number" ? data.until : 0;
        if (data.lease !== input.lease || until <= Date.now()) {
          throw new HttpError(
            409,
            "stale_lease",
            "that lease ran out, and the event was pulled again",
          );
        }
        if (input.error !== undefined) {
          const attempt = typeof data.attempt === "number" ? data.attempt : 0;
          if (attempt + 1 >= INBOX_TRIES_MAX)
            return { ...data, done: true, lease: "" };
          return { ...data, lease: "", until: null, attempt: attempt + 1 };
        }
        return { ...data, done: true, lease: "" };
      };
      // One pushed by an earlier version is under a key without its sync's.
      for (const key of [
        inboxKeyOf(who, input.key, input.id),
        legacyInboxKeyOf(who, input.id),
      ]) {
        try {
          await state.patch("inbox", key, ack);
          return { ok: true };
        } catch (error) {
          // A corrupt sibling document holds nothing this could ack.
          if (
            !isStateCorrupt(error) &&
            !(error instanceof HttpError && error.code === "not_found")
          ) {
            throw error;
          }
        }
      }
      throw NO_ITEM();
    },

    /** Raw platform events, newest first, for debugging sync. */
    async inbox(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "read an inbox");
      const rows = await state.list("inbox");
      const events = rows
        .filter(
          (row) =>
            row.data.owner === who.principalId &&
            row.data.inbox === input.key &&
            row.data.event !== undefined, // a settled one keeps only its ID
        )
        .filter(
          (row) =>
            input.channel === undefined ||
            eventChannelOf(row) === input.channel,
        )
        .sort((a, b) => seqOf(b) - seqOf(a))
        .slice(0, clampLimit(input.limit, 50, 500))
        .map((row) => ({
          id: eventIdOf(row),
          channel: eventChannelOf(row),
          createdAt: typeof row.data.at === "string" ? row.data.at : "",
          sync: typeof row.data.inbox === "string" ? row.data.inbox : "",
          event: row.data.event as SourceEvent["event"],
          raw:
            typeof row.data.rawText === "string"
              ? (JSON.parse(row.data.rawText) as JsonValue)
              : null,
        }));
      return { events };
    },

    /** Typing in the platform threads the message's thread is synced to. */
    async typing(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await ctx.readableEntry(who, input.id);
      if (!who.access.can("post", entry.meta.channel)) {
        throw forbidden(`this token can't post in ${entry.meta.channel}`);
      }
      // No platform adapters: nothing took it.
      return { targets: [] };
    },

    /** Read a platform channel on demand — only where the board runs the entry. */
    async readSource(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (
        !(store.binding()?.sync ?? []).some((entry) => entry.key === input.key)
      ) {
        throw new HttpError(
          404,
          "not_synced_here",
          `this board doesn't run sync entry ${input.key}: read it where its sync runs`,
        );
      }
      if (!who.access.everywhere("manage")) {
        throw forbidden(
          "this token can't read a source: it needs manage in every channel",
        );
      }
      needSyncRecords(who, "read a source");
      throw new HttpError(
        501,
        "not_supported",
        "this board keeps no platform adapters",
      );
    },

    /** Add the board's app to a public channel — only where the board runs the entry. */
    async joinSource(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (
        !(store.binding()?.sync ?? []).some((entry) => entry.key === input.key)
      ) {
        throw new HttpError(
          404,
          "not_synced_here",
          `this board doesn't run sync entry ${input.key}: join it where its sync runs`,
        );
      }
      if (!who.access.everywhere("manage")) {
        throw forbidden(
          "this token can't join a source: it needs manage in every channel",
        );
      }
      needSyncRecords(who, "join a source");
      throw new HttpError(
        501,
        "not_supported",
        "this board keeps no platform adapters",
      );
    },

    /** Where a message's thread is synced, and its copy on each target. */
    async synced(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await ctx.readableEntry(who, input.id);
      const rows: Protocol["synced"]["output"]["targets"] = [];
      for (const row of await ctx.targetsOf(entry.meta.thread)) {
        const target = typeof row.target === "string" ? row.target : "";
        if (target === "") continue;
        const copy = entry.meta.external[target];
        const threadTarget = row.targetKind === "thread" ? target : null;
        rows.push({
          target,
          key: target.slice(0, Math.max(target.indexOf(":"), 0)),
          thread: copy?.thread ?? threadTarget,
          message: copy?.message ?? null,
          url: null,
          undelivered: null,
        });
      }
      return { targets: rows };
    },

    /**
     * The thread of the board message a platform link names. No platform
     * adapters exist here, so no link is one this board synced — every
     * answer is the same 404, and none says what's out of sight.
     */
    async linked() {
      await store.ensureReady();
      throw new HttpError(
        404,
        "message_not_found",
        "no message on this board for that link",
      );
    },
  };
}
