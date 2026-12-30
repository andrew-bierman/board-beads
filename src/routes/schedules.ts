/**
 * The schedule routes: `schedule`, `schedules`, `cancelSchedule` — messages
 * the board posts later, once or on a repeat, as whoever scheduled them.
 *
 * What the protocol holds here:
 *   - a schedule starts a thread in `channel` at each send, or replies in the
 *     thread `re` names (any message of it: the schedule keeps its root). Its
 *     creator needs `post` there, and `label` for labels, as a post would.
 *   - timing as Board's own scheduler takes it: the first send `in` a while,
 *     `at` a time, or one `every` from now; a repeat is 1m to a year apart
 *     and stops `until` a time, `for` a while after the first send, or after
 *     `times` sends; nothing reaches more than a year out; an `at` already a
 *     minute past is refused.
 *   - each send posts through board() as the schedule's creator — its
 *     middleware screens every send — with an ID derived from the schedule
 *     and the send, so a send retried after a crash never posts twice. A send
 *     whose creator can no longer post there cancels the schedule `revoked`;
 *     one whose thread is gone, `thread_deleted`; one the middleware drops,
 *     `dropped`. Slots missed while nothing ran are skipped, not replayed.
 *   - the creator sees and cancels its own while it may post there; anyone
 *     who reads the channel sees it; `manage` there cancels anyone's. Anyone
 *     else gets 403 where they read, 404 where they don't. Canceling twice
 *     answers `canceled: false`.
 *
 * Storage: one bd issue per schedule, labeled `<ns>.schedule`, its text as
 * the description and its record in the metadata blob, written off the
 * events journal (a schedule is never a message). The issue closes when the
 * schedule ends, so the tracker's open schedules are exactly the pending
 * ones; `all` reads the closed ones too. Nothing is memory-only: a restart
 * reloads every pending schedule from the tracker and sends what fell due.
 *
 * Export shape: `createScheduleRoutes({ store, attachments })` builds the
 * route table plus `start()` / `stop()` for the sender.
 */
import {
  DroppedError,
  HttpError,
  type Attachment,
  type BoardBinding,
  type Protocol,
  type ProtocolMethods,
  type ScheduleView,
} from "@vercel/board";
import { routeCallerOf } from "../state/persisted.ts";
import { deriveTitle } from "../model/message.ts";
import type { JsonValue } from "../model/types.ts";
import type { AttachmentResolver } from "./files.ts";
import {
  SCHEDULE_EVERY_MIN_MS,
  SCHEDULE_PAST_GRACE_MS,
  SCHEDULE_TEXT_MAX,
  SCHEDULE_YEAR_MS,
  badRequest,
  callerAt,
  createdBy,
  creatorOf,
  decodeScheduleRecord,
  isObject,
  messageNotFound,
  nextSend,
  parseInstant,
  parseMillis,
  placedWith,
  scheduleNotFound,
  scheduleNumber,
  scheduleViewOf,
  whoOf,
  type Schedule,
  type ScheduleRecord,
  type Who,
} from "./schedules/codec.ts";
import type { BoardStore, IssueRow } from "./threads.ts";
import { guardBdRoutes } from "./unavailable.ts";

/** A send this close to due counts as on time. */
const EARLY_MS = 1000;
/** The longest the timer waits in one go; nothing is read when it fires early. */
const WAIT_MAX_MS = 60 * 60 * 1000;
/** A send that failed for a reason not its own waits this long before it's tried again. */
const RETRY_MS = 30_000;
/** How long the sender waits for board() to bind before it looks again. */
const UNBOUND_RETRY_MS = 1000;

export type ScheduleRouteTable = Pick<
  ProtocolMethods,
  "schedule" | "schedules" | "cancelSchedule"
>;

export interface ScheduleRouteDeps {
  store: BoardStore;
  /** Turns attachment IDs into files; without one a schedule carries none. */
  attachments?: AttachmentResolver;
}

export interface ScheduleRoutes {
  routes: ScheduleRouteTable;
  /** Start the in-process sender; call when board() binds the backend. */
  start(): void;
  /** Stop the sender timer; call when the backend closes. */
  stop(): void;
  /** Run one sender pass now; tests await it to know a due send is done. */
  tick(): Promise<void>;
}

export function createScheduleRoutes(deps: ScheduleRouteDeps): ScheduleRoutes {
  const { store } = deps;
  const ns = store.codec.namespace;
  const label = `${ns}.schedule`;
  const recordKey = `${ns}.schedule`;
  const offJournal = {
    extraEnv: { BEADS_ACTOR: store.systemActor },
    omitEnv: ["BD_EVENTS_JOURNAL"],
  } as const;

  const decodeScheduleRow = (row: IssueRow): Schedule | null => {
    const metadata = row.issue.metadata;
    if (!isObject(metadata) || metadata[`${ns}.role`] !== "schedule") {
      return null;
    }
    const record = decodeScheduleRecord(metadata[recordKey]);
    if (record === null) return null;
    return {
      issueId: row.issue.id,
      text: row.issue.description ?? "",
      record,
    };
  };

  /** Known issue id per schedule number `n`, avoiding full-table `load(true)` scans on `cancelSchedule`. */
  const issueIdByNumber = new Map<number, string>();

  /** Every schedule the tracker holds: the pending ones, or all of them. */
  const load = async (all: boolean): Promise<Schedule[]> => {
    const rows = await store.rows(["list", "--label", label], {
      open: !all,
    });
    const out: Schedule[] = [];
    for (const row of rows) {
      const schedule = decodeScheduleRow(row);
      if (schedule !== null) {
        issueIdByNumber.set(schedule.record.n, schedule.issueId);
        out.push(schedule);
      }
    }
    return out.sort((a, b) => a.record.n - b.record.n);
  };

  /** Read one schedule directly by its issue id (O(1) lookup instead of scanning all schedules). */
  const loadById = async (issueId: string): Promise<Schedule | null> => {
    const row = await store.rowById(issueId);
    if (row === null) return null;
    const decoded = decodeScheduleRow(row);
    if (decoded !== null) {
      issueIdByNumber.set(decoded.record.n, decoded.issueId);
    }
    return decoded;
  };

  const byNumber = async (n: number): Promise<Schedule | null> => {
    const knownId = issueIdByNumber.get(n);
    if (knownId !== undefined) {
      const direct = await loadById(knownId);
      if (direct !== null && direct.record.n === n) return direct;
      issueIdByNumber.delete(n);
    }
    return (await load(true)).find((one) => one.record.n === n) ?? null;
  };

  const writeRecord = async (
    issueId: string,
    record: ScheduleRecord,
  ): Promise<void> => {
    const blob = {
      [`${ns}.v`]: 1,
      [`${ns}.role`]: "schedule",
      [recordKey]: record as unknown as JsonValue,
    };
    await store.transport.run(
      ["update", issueId, `--metadata=${JSON.stringify(blob)}`, "--json"],
      offJournal,
    );
    if (record.next === null) {
      await store.transport
        .run(["close", issueId, "--json"], offJournal)
        .catch(() => undefined);
    }
  };

  /** Reads one schedule again and changes it, one writer at a time. */
  const change = async (
    issueId: string,
    mutate: (record: ScheduleRecord) => ScheduleRecord | null,
  ): Promise<ScheduleRecord | null> =>
    store.gate.run(`schedule:${issueId}`, async () => {
      const found = await loadById(issueId);
      if (found === null) return null;
      const next = mutate(found.record);
      if (next === null) return found.record;
      await writeRecord(issueId, next);
      return next;
    });

  const placed = async (schedule: Schedule): Promise<Schedule> => {
    if (schedule.record.re === null) return schedule;
    const root = await store.entryById(schedule.record.re);
    return placedWith(schedule, root?.meta.channel);
  };

  // ---------------------------------------------------------------------------
  // The sender.
  // ---------------------------------------------------------------------------

  /** Pending sends this process knows of: issue id → when it's due. */
  const due = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let started = false;
  /** When the sender last read the tracker for pending schedules. */
  let loaded = false;

  const arm = (delay: number): void => {
    if (!started) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = null;
        void tick();
      },
      Math.max(0, Math.min(delay, WAIT_MAX_MS)),
    );
    timer.unref?.();
  };

  const rearm = (): void => {
    let soonest = Infinity;
    for (const at of due.values()) {
      if (at < soonest) soonest = at;
    }
    arm(Number.isFinite(soonest) ? soonest - Date.now() : WAIT_MAX_MS);
  };

  const cancelAs = (
    reason: "thread_deleted" | "dropped" | "revoked",
  ): ((record: ScheduleRecord) => ScheduleRecord | null) => {
    const system: Who = {
      actor: "board:schedule",
      principal: "board:schedule",
      profile: null,
    };
    return (record) =>
      record.next === null
        ? null
        : { ...record, next: null, canceled: { by: system, reason } };
  };

  /** Makes one due send of one schedule, as its creator. */
  const fire = async (
    binding: BoardBinding,
    issueId: string,
  ): Promise<void> => {
    const found = await loadById(issueId);
    if (found === null || found.record.next === null) {
      due.delete(issueId);
      return;
    }
    const at = found.record.next;
    if (Date.now() < at - EARLY_MS) {
      due.set(issueId, at);
      return;
    }
    // Resolve reply root once for both placement and deleted-thread validation.
    let schedule = found;
    if (found.record.re !== null) {
      const root = await store.entryById(found.record.re);
      if (root === null || root.meta.deleted) {
        await change(issueId, cancelAs("thread_deleted"));
        due.delete(issueId);
        return;
      }
      schedule = placedWith(found, root.meta.channel);
    }
    const r = schedule.record;
    const n = r.sent;
    const caller = await callerAt(binding, r.as, r.n, n);
    const access = caller === null ? null : routeCallerOf(caller).access;
    const mayPost =
      access !== null &&
      access.can("post", r.channel) &&
      (Object.keys(r.labels).length === 0 || access.can("label", r.channel));
    if (caller === null || !mayPost) {
      console.info(
        `[board-beads] schedule s${r.n}'s creator can no longer post it in ${r.channel}`,
      );
      await change(issueId, cancelAs("revoked"));
      due.delete(issueId);
      return;
    }
    const handle = binding.handle(caller);
    const input = {
      text: schedule.text,
      labels: { ...r.labels },
      noSync: r.noSync,
      id: `${ns}-schedule-${issueId}-${n}`,
      ...(r.attachments.length > 0 && {
        attachments: r.attachments.map((file) => file.id),
      }),
    };
    let posted: string;
    try {
      const sent =
        r.re === null
          ? await handle.post(r.channel, input)
          : await handle.reply(r.re, input);
      posted = sent.id;
    } catch (error) {
      if (!(error instanceof DroppedError)) throw error;
      console.info(
        `[board-beads] the middleware dropped schedule s${r.n}: ${error.message}`,
      );
      await change(issueId, cancelAs("dropped"));
      due.delete(issueId);
      return;
    }
    const after = await change(issueId, (record) => {
      if (record.next !== at || record.sent !== n) return null;
      return {
        ...record,
        sent: n + 1,
        last: posted,
        next: nextSend(record, n, at, Date.now()),
      };
    });
    if (after === null || after.next === null) due.delete(issueId);
    else due.set(issueId, after.next);
  };

  /**
   * One pass: read what's pending the first time, then send what's due.
   * Answers how long to wait before the next pass, or null to wait for the
   * soonest send.
   */
  const pass = async (): Promise<number | null> => {
    const binding = store.binding();
    if (binding === null) return UNBOUND_RETRY_MS;
    if (!loaded) {
      await store.ensureReady();
      for (const one of await load(false)) {
        if (one.record.next !== null && !due.has(one.issueId))
          due.set(one.issueId, one.record.next);
      }
      loaded = true;
    }
    const now = Date.now();
    const ready = [...due.entries()]
      .filter(([, at]) => at <= now + EARLY_MS)
      .sort((a, b) => a[1] - b[1]);
    for (const [issueId] of ready) {
      if (!started) return null;
      try {
        await fire(binding, issueId);
      } catch (error) {
        if (!started) return null;
        console.warn(
          `[board-beads] a scheduled send failed; it is tried again in ${RETRY_MS / 1000}s:`,
          error instanceof Error ? error.message : error,
        );
        due.set(issueId, Date.now() + RETRY_MS);
      }
    }
    return null;
  };

  const tick = async (): Promise<void> => {
    if (running !== null) return running;
    running = pass()
      .catch((error: unknown): number => {
        if (!started) return RETRY_MS;
        console.warn(
          `[board-beads] the schedule sender couldn't read the tracker; it tries again in ${RETRY_MS / 1000}s:`,
          error instanceof Error ? error.message : error,
        );
        return RETRY_MS;
      })
      .then((wait) => {
        running = null;
        if (!started) return;
        if (wait === null) rearm();
        else arm(wait);
      });
    return running;
  };

  // ---------------------------------------------------------------------------
  // The routes.
  // ---------------------------------------------------------------------------

  /** Numbers are drawn one creation at a time, from the highest the tracker holds. */
  let highest: number | null = null;

  const routes: ScheduleRouteTable = {
    async schedule(caller, body): Promise<Protocol["schedule"]["output"]> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (body.text.length > SCHEDULE_TEXT_MAX) {
        throw new HttpError(
          400,
          "text_too_long",
          `A message's text is at most ${SCHEDULE_TEXT_MAX.toLocaleString("en-US")} characters.`,
        );
      }
      const labels = body.labels ?? {};
      for (const name of Object.keys(labels)) {
        if (name.startsWith("board.") || name.startsWith(`${ns}.`)) {
          throw new HttpError(
            400,
            "reserved_label",
            `${name} is a reserved prefix: board.* is Board's, and ${ns}.* is this backend's`,
          );
        }
        // Refused now as a post would refuse it: found out at the send, it
        // would fail and be retried for as long as the schedule lives.
        if (
          name === "" ||
          name.includes("=") ||
          name.includes(",") ||
          labels[name]?.includes(",")
        ) {
          throw new HttpError(
            400,
            "invalid_label",
            `${JSON.stringify(`${name}=${labels[name] ?? ""}`)} isn't a label this board can store`,
          );
        }
      }

      // When: Board's own rules for a schedule's timing.
      const now = Date.now();
      const every =
        body.every === undefined ? null : parseMillis(body.every, "every");
      if (every !== null && every < SCHEDULE_EVERY_MIN_MS)
        throw badRequest("`every` is at least 1m");
      if (every !== null && every > SCHEDULE_YEAR_MS)
        throw badRequest("`every` is at most a year");
      const first =
        body.at !== undefined
          ? parseInstant(body.at, "at")
          : now +
            parseMillis(body.in ?? body.every ?? "0", body.in ? "in" : "every");
      if (first < now - SCHEDULE_PAST_GRACE_MS)
        throw badRequest("`at` is in the past");
      const until =
        body.until !== undefined
          ? parseInstant(body.until, "until")
          : body.for !== undefined
            ? first + parseMillis(body.for, "for")
            : null;
      if (until !== null && until < first)
        throw badRequest("the schedule stops before its first send");
      if (
        first > now + SCHEDULE_YEAR_MS ||
        (until !== null && until > now + SCHEDULE_YEAR_MS)
      ) {
        throw badRequest(
          "a schedule reaches at most a year out: its first send and its stop",
        );
      }

      // Where: a new thread in `channel`, or a reply in the thread `re` names.
      let channel = body.channel ?? "";
      let re: string | null = null;
      if (body.re !== undefined) {
        const target = await store.entryById(body.re);
        if (
          target === null ||
          target.meta.deleted ||
          !who.access.readable(target.meta.channel)
        ) {
          throw messageNotFound(body.re);
        }
        re = target.meta.thread;
        channel = target.meta.channel;
        const root =
          re === target.row.issue.id ? target : await store.entryById(re);
        if (root === null || root.meta.deleted) throw messageNotFound(body.re);
      }
      if (channel === "") {
        throw badRequest(
          "a schedule needs `channel` for a new thread, or `re` for a reply",
        );
      }
      if (!who.access.can("post", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't post in ${channel}`,
        );
      }
      if (Object.keys(labels).length > 0 && !who.access.can("label", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${channel}`,
        );
      }
      let attachments: Attachment[] = [];
      if ((body.attachments?.length ?? 0) > 0) {
        if (deps.attachments === undefined) {
          throw new HttpError(
            501,
            "no_files",
            "this board keeps no files: schedules carry none here",
          );
        }
        attachments = await deps.attachments.resolve(caller, body.attachments);
      }
      if (body.text.trim().length === 0 && attachments.length === 0) {
        throw badRequest("message text is empty");
      }

      const made = await store.gate.run("schedules:create", async () => {
        if (highest === null) {
          highest = (await load(true)).reduce(
            (max, one) => Math.max(max, one.record.n),
            0,
          );
        }
        const record: ScheduleRecord = {
          n: highest + 1,
          channel,
          re,
          labels: { ...labels },
          noSync: body.noSync ?? false,
          attachments,
          first,
          every,
          until,
          times: body.times ?? null,
          sent: 0,
          next: first,
          last: null,
          canceled: null,
          createdAt: new Date(now).toISOString(),
          by: whoOf(who),
          author: {
            kind: who.card.kind,
            handle: who.card.handle,
            name: who.card.name,
            avatar: who.card.avatar,
          },
          as: creatorOf(caller),
        };
        const blob = {
          [`${ns}.v`]: 1,
          [`${ns}.role`]: "schedule",
          [recordKey]: record as unknown as JsonValue,
        };
        const created = await store.transport.run(
          [
            "create",
            `--title=scheduled: ${deriveTitle(body.text)}`,
            `--description=${body.text}`,
            "--type=task",
            `--labels=${label}`,
            `--metadata=${JSON.stringify(blob)}`,
            "--json",
          ],
          offJournal,
        );
        const row = Array.isArray(created.data)
          ? created.data[0]
          : created.data;
        const issueId = isObject(row) ? row.id : undefined;
        if (typeof issueId !== "string" || issueId === "") {
          throw new HttpError(
            500,
            "internal",
            "bd create returned no issue id for the schedule",
          );
        }
        highest = record.n;
        issueIdByNumber.set(record.n, issueId);
        return { issueId, text: body.text, record };
      });
      if (made.record.next !== null) {
        due.set(made.issueId, made.record.next);
        if (started) rearm();
      }
      return { schedule: scheduleViewOf(made) };
    },

    async schedules(caller, query): Promise<Protocol["schedules"]["output"]> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      let root: string | undefined;
      if (query.re !== undefined) {
        const at = await store.entryById(query.re);
        if (at === null || !who.access.readable(at.meta.channel)) {
          throw messageNotFound(query.re);
        }
        root = at.meta.thread;
      }
      const byName = query.by === "me" ? who.actorId : query.by;
      const under = byName?.endsWith("/") ?? false;
      const wanted = under ? byName?.slice(0, -1) : byName;
      const wantedLower = wanted?.toLowerCase();
      const wantedSlash = wanted !== undefined ? `${wanted}/` : "";
      const wantedPlus = wanted !== undefined ? `${wanted}+` : "";
      const wantedLowerSlash =
        wantedLower !== undefined ? `${wantedLower}/` : "";
      const madeBy = (record: ScheduleRecord): boolean => {
        if (wanted === undefined || wantedLower === undefined) return true;
        const actor = record.by.actor;
        if (actor === wanted) return true;
        const handle = record.author.handle.toLowerCase();
        if (handle === wantedLower) return true;
        return (
          under &&
          (actor.startsWith(wantedSlash) ||
            actor.startsWith(wantedPlus) ||
            handle.startsWith(wantedLowerSlash))
        );
      };
      const all = await load(query.all === true);
      const candidates = all.filter(
        (raw) =>
          (root === undefined || raw.record.re === root) &&
          madeBy(raw.record) &&
          // Non-reply schedules never move channels, so channel-filter them up front.
          (query.channel === undefined ||
            raw.record.re !== null ||
            raw.record.channel === query.channel),
      );
      // Batch-resolve all unique reply roots in one `entriesByIds` call instead of
      // spawning `entryById` per schedule.
      const reIds = [
        ...new Set(
          candidates
            .map((raw) => raw.record.re)
            .filter((id): id is string => id !== null),
        ),
      ];
      const rootsById =
        reIds.length > 0 ? await store.entriesByIds(reIds) : new Map();
      const shown: ScheduleView[] = [];
      for (const raw of candidates) {
        const one =
          raw.record.re === null
            ? raw
            : placedWith(raw, rootsById.get(raw.record.re)?.meta.channel);
        const visible =
          who.access.readable(one.record.channel) || createdBy(one.record, who);
        if (!visible) continue;
        if (query.channel !== undefined && one.record.channel !== query.channel)
          continue;
        shown.push(scheduleViewOf(one));
      }
      return { schedules: shown };
    },

    async cancelSchedule(
      caller,
      { id },
    ): Promise<Protocol["cancelSchedule"]["output"]> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const n = scheduleNumber(id);
      if (n === null) throw scheduleNotFound(id);
      const found = await byNumber(n);
      if (found === null) throw scheduleNotFound(`s${n}`);
      const schedule = await placed(found);
      if (
        !createdBy(schedule.record, who) &&
        !who.access.can("manage", schedule.record.channel)
      ) {
        if (!who.access.readable(schedule.record.channel))
          throw scheduleNotFound(`s${n}`);
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't cancel s${n}: it isn't theirs, and canceling another's takes manage in ${schedule.record.channel}`,
        );
      }
      // Terminal schedules (`next === null`) can never transition back to pending;
      // skip a redundant gated reload spawn on repeat cancelSchedule calls.
      if (schedule.record.next === null) {
        due.delete(schedule.issueId);
        return {
          schedule: scheduleViewOf(schedule),
          canceled: false,
        };
      }
      let canceled = false;
      const after = await change(schedule.issueId, (record) => {
        if (record.next === null) return null;
        canceled = true;
        return {
          ...record,
          next: null,
          canceled: { by: whoOf(who), reason: "canceled" },
        };
      });
      due.delete(schedule.issueId);
      const record = {
        ...(after ?? schedule.record),
        channel: schedule.record.channel,
      };
      return {
        schedule: scheduleViewOf({ ...schedule, record }),
        canceled,
      };
    },
  };

  return {
    routes: guardBdRoutes(routes),
    start() {
      if (started) return;
      started = true;
      loaded = false;
      arm(0);
    },
    stop() {
      started = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    tick,
  };
}
