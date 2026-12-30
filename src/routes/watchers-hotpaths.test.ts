import { describe, expect, test } from "bun:test";
import type { BoardEventView, Caller, MessageView } from "@vercel/board";
import { FULL_ACCESS, parseCan } from "@vercel/board/access";
import type {
  BdEventsPage,
  BdJournalRecord,
  BdTransport,
} from "../bd/transport.ts";
import { createMetadataCodec } from "../model/metadata.ts";
import type { JsonValue } from "../model/types.ts";
import { routeCallerOf, type StateRecord } from "../state/persisted.ts";
import type { BoardStore } from "./threads.ts";
import { createWatcherRoutes } from "./watchers.ts";
import {
  asRegistration,
  hasActiveWatchers,
  isOwnWrite,
  isStateDocRow,
  MATCH_LEASE_MS,
  MATCH_TRIES_MAX,
  matchEntry,
  minActiveSince,
  packEvent,
  selectMatchesForPull,
  unpackEvent,
} from "./watchers/codec.ts";

function sampleMessage(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: "bd-msg-1",
    channel: "eng/infra",
    text: "deploy ready",
    re: null,
    replyTo: null,
    thread: "bd-msg-1",
    labels: { env: "prod" },
    reactions: {},
    by: {
      actor: "board:client:alice",
      principal: "board:client:alice",
      profile: null,
    },
    noSync: false,
    origin: null,
    from: null,
    createdAt: "2026-12-30T00:00:00.000Z",
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    blocks: [],
    version: 1,
    revision: 1,
    author: {
      kind: "person",
      handle: "alice",
      name: "Alice",
      avatar: null,
    },
    ...overrides,
  };
}

function sampleEvent(
  cursor: string,
  overrides: Partial<MessageView> = {},
): BoardEventView {
  const message = sampleMessage(overrides);
  return {
    cursor,
    type: "message.posted",
    createdAt: message.createdAt,
    payload: {
      channel: message.channel,
      text: message.text,
      re: message.re,
      replyTo: message.replyTo,
      thread: message.thread,
      labels: { ...message.labels },
      noSync: false,
      by: message.by,
      origin: null,
      from: null,
    },
    message,
  } as unknown as BoardEventView;
}

function makeCaller(principalId: string, can?: string): Caller {
  return {
    identity: {
      principal: {
        id: principalId,
        access:
          can === undefined ? FULL_ACCESS : FULL_ACCESS.narrow(parseCan(can)),
      },
      author: { actor: principalId, principal: principalId, profile: null },
      actor: { kind: "person", handle: principalId, name: principalId },
    },
  } as unknown as Caller;
}

function createHarnessStore() {
  const codec = createMetadataCodec({ namespace: "bb" });
  const stateDocs = new Map<
    string,
    { id: string; labels: string[]; metadata: Record<string, unknown> }
  >();
  const journal: BdJournalRecord[] = [];
  const writeListeners = new Set<() => void>();
  let nextDocNum = 1;

  const counts = {
    tailEvents: 0,
    show: 0,
    listMatch: 0,
    listRegistration: 0,
  };

  const flagValue = (args: readonly string[], flag: string): string | null => {
    const prefix = `${flag}=`;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith(prefix)) return arg.slice(prefix.length);
      if (arg === flag && i + 1 < args.length) return args[i + 1]!;
    }
    return null;
  };

  const rowsForArgs = (
    args: readonly string[],
  ): Awaited<ReturnType<BoardStore["rows"]>> => {
    if (args[0] === "list") {
      const label = flagValue(args, "--label");
      if (label === "bb.state=match") counts.listMatch += 1;
      if (label === "bb.state=registration") counts.listRegistration += 1;
      const out: Awaited<ReturnType<BoardStore["rows"]>> = [];
      for (const doc of stateDocs.values()) {
        if (label !== null && !doc.labels.includes(label)) continue;
        out.push({
          issue: {
            id: doc.id,
            title: "state",
            description: "",
            status: "open",
            priority: 2,
            issue_type: "task",
            created_at: "2026-12-30T00:00:00.000Z",
            updated_at: "2026-12-30T00:00:00.000Z",
            labels: [...doc.labels],
            metadata: structuredClone(doc.metadata),
          },
          seq: 1,
        } as unknown as Awaited<ReturnType<BoardStore["rows"]>>[number]);
      }
      return out;
    }
    return [];
  };

  const transport = {
    engine: "bd" as const,
    onWrite(fn: () => void) {
      writeListeners.add(fn);
      return () => writeListeners.delete(fn);
    },
    async tailEvents(cursor: string): Promise<BdEventsPage> {
      counts.tailEvents += 1;
      const since = Number(cursor) || 0;
      const events = journal.filter((row) => row.seq > since);
      const nextCursor =
        events.length > 0 ? String(events[events.length - 1]!.seq) : cursor;
      return { kind: "records", cursor: nextCursor, events };
    },
    async run(args: readonly string[]) {
      if (args[0] === "show") {
        counts.show += 1;
        return { data: [] };
      }
      if (args[0] === "create") {
        const id = `state-${nextDocNum++}`;
        const labels = (flagValue(args, "--labels") ?? "")
          .split(",")
          .filter(Boolean);
        const rawMeta = flagValue(args, "--metadata") ?? "{}";
        stateDocs.set(id, {
          id,
          labels,
          metadata: JSON.parse(rawMeta) as Record<string, unknown>,
        });
        return { data: { id } };
      }
      if (args[0] === "update") {
        const id = args[1]!;
        const existing = stateDocs.get(id);
        const rawMeta = flagValue(args, "--metadata");
        if (existing !== undefined && rawMeta !== null) {
          existing.metadata = JSON.parse(rawMeta) as Record<string, unknown>;
        }
        return { data: [{ id }] };
      }
      return { data: rowsForArgs(args).map((row) => row.issue) };
    },
  } as unknown as BdTransport;

  const store = {
    codec,
    transport,
    systemActor: "board-system",
    gate: {
      async run<T>(_key: string, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
    },
    async ensureReady() {},
    async rows(args: readonly string[]) {
      return rowsForArgs(args);
    },
    authorForSlug: () => null,
  } as unknown as BoardStore;

  const pushJournal = (record: BdJournalRecord) => {
    journal.push(record);
    for (const fn of writeListeners) fn();
  };

  return { store, counts, pushJournal };
}

describe("watchers/codec hot paths", () => {
  test("packEvent/unpackEvent round-trips duplicate text cleanly and isOwnWrite allows scheduled posts", () => {
    const event = sampleEvent("10", {
      by: { actor: "owner+bot", principal: "owner", profile: "bot" },
    });
    const packed = packEvent(event) as Record<string, unknown>;
    expect((packed.payload as Record<string, unknown>).text).toBeNull();
    const unpacked = unpackEvent(packed as JsonValue);
    expect((unpacked?.payload as Record<string, unknown>).text).toBe(
      "deploy ready",
    );
    expect(isOwnWrite("owner", "bot", event)).toBe(true);
    const scheduled = sampleEvent("11", {
      by: { actor: "owner+bot", principal: "owner", profile: "bot" },
      schedule: { id: "sched-1" } as unknown as MessageView["schedule"],
    });
    expect(isOwnWrite("owner", "bot", scheduled)).toBe(false);
  });

  test("isStateDocRow recognizes object and stringified state snapshots", () => {
    const objRow = {
      seq: 1,
      op: "create",
      issueId: "s-1",
      actor: "sys",
      ts: "2026-12-30T00:00:00.000Z",
      issue: { metadata: { "bb.role": "state", "bb.v": 1 } },
    } as unknown as BdJournalRecord;
    const strRow = {
      ...objRow,
      issue: JSON.stringify({
        metadata: JSON.stringify({ "bb.role": "state", "bb.v": 1 }),
      }),
    } as unknown as BdJournalRecord;
    const msgRow = {
      ...objRow,
      issue: { metadata: { "bb.role": "message", "bb.v": 1 } },
    } as unknown as BdJournalRecord;
    expect(isStateDocRow(objRow, "bb")).toBe(true);
    expect(isStateDocRow(strRow, "bb")).toBe(true);
    expect(isStateDocRow(msgRow, "bb")).toBe(false);
  });

  test("asRegistration precomputes sinceNum and compiledEntries; minActiveSince ignores empty registrations", () => {
    const empty = asRegistration({
      owner: "a",
      watch: {},
      sync: [],
      hash: "h0",
      since: "5",
      url: null,
    });
    const active = asRegistration({
      owner: "b",
      watch: { w1: { tail: "eng/" } },
      sync: [],
      hash: "h1",
      since: "42",
      url: null,
    });
    expect(empty).not.toBeNull();
    expect(active).not.toBeNull();
    expect(hasActiveWatchers([{ data: empty! }])).toBe(false);
    expect(minActiveSince([{ data: empty! }])).toBe(Number.POSITIVE_INFINITY);
    expect(hasActiveWatchers([{ data: empty! }, { data: active! }])).toBe(true);
    expect(minActiveSince([{ data: empty! }, { data: active! }])).toBe(42);
    expect(active!.sinceNum).toBe(42);
    expect(active!.compiledEntries).toHaveLength(1);
  });

  test("selectMatchesForPull enforces lane ordering, lease expiry attempts, max tries, and channel access", () => {
    const now = 1_700_000_000_000;
    const who = routeCallerOf(makeCaller("owner-1", "eng/=all"));
    const makeRecord = (
      cursor: string,
      watcher: string,
      thread: string,
      channel: string,
      overrides: Record<string, JsonValue> = {},
    ): StateRecord => {
      const event = sampleEvent(cursor, { id: `m-${cursor}`, thread, channel });
      const entry = matchEntry("owner-1", watcher, event, `d-${cursor}`);
      return {
        kind: "match",
        key: entry.key,
        data: { ...entry.data, key: entry.key, ...overrides },
      };
    };

    const records: StateRecord[] = [
      // Held lane blocks later match in same thread
      makeRecord("1", "w1", "t-held", "eng/a", {
        lease: "live-lease",
        until: now + 60_000,
      }),
      makeRecord("2", "w1", "t-held", "eng/a"),
      // Expired lease at attempt 4 -> 5th try reached -> marked done (dropped)
      makeRecord("3", "w1", "t-expired-max", "eng/a", {
        lease: "old-lease",
        until: now - 1,
        attempt: MATCH_TRIES_MAX - 1,
      }),
      // Unreadable channel -> marked done (dropped)
      makeRecord("4", "w1", "t-secret", "secret/room"),
      // Expired lease at attempt 1 -> re-leased with attempt 2
      makeRecord("5", "w1", "t-retry", "eng/a", {
        lease: "stale-lease",
        until: now - 1,
        attempt: 1,
      }),
      // Fresh runnable match in a separate thread
      makeRecord("6", "w2", "t-fresh", "eng/b"),
      // Different owner -> ignored completely
      {
        ...makeRecord("7", "w1", "t-other", "eng/a"),
        data: {
          ...makeRecord("7", "w1", "t-other", "eng/a").data,
          owner: "owner-2",
        },
      },
    ];

    const updates = selectMatchesForPull(records, who, 10, "tok-123", now);
    const dropped = updates.filter((u) => u.data.done === true);
    const leased = updates.filter((u) => u.data.done !== true);

    expect(dropped).toHaveLength(2);
    expect(leased).toHaveLength(2);
    expect(leased[0]!.data.thread).toBe("t-retry");
    expect(leased[0]!.data.attempt).toBe(2);
    expect(leased[0]!.data.lease).toBe("tok-123");
    expect(leased[0]!.data.until).toBe(now + MATCH_LEASE_MS);
    expect(leased[1]!.data.thread).toBe("t-fresh");
    expect(leased[1]!.data.attempt).toBe(0);
  });
});

describe("watchers/matcher idle & pre-since fast paths", () => {
  test("skips bd show enrichment and idle timer ticks when no active watchers exist", async () => {
    const { store, counts, pushJournal } = createHarnessStore();
    const watchers = createWatcherRoutes({ store, cadenceMs: 20 });
    try {
      await watchers.ready();
      const caller = makeCaller("owner-a");
      // Populate registrationCache as empty ([])
      expect(
        await watchers.routes.watchers(
          caller,
          undefined as never,
          new AbortController().signal,
        ),
      ).toEqual({
        watchers: [],
      });
      const tailsBefore = counts.tailEvents;
      pushJournal({
        seq: 1,
        op: "create",
        issueId: "msg-1",
        actor: "alice",
        ts: "2026-12-30T00:00:01.000Z",
        issue: { id: "msg-1", metadata: { "bb.v": 1, "bb.role": "message" } },
      } as unknown as BdJournalRecord);
      // Wait past several 20ms cadences: idle timer should skip tailEvents and never call bd show
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(counts.tailEvents).toBe(tailsBefore);
      expect(counts.show).toBe(0);
      expect(counts.listMatch).toBe(0);
    } finally {
      watchers.stop();
    }
  });

  test("skips bd show enrichment for journal rows at or below minActiveSince", async () => {
    const { store, counts, pushJournal } = createHarnessStore();
    const watchers = createWatcherRoutes({ store, cadenceMs: 60_000 });
    try {
      await watchers.ready();
      // Emit rows before registration (seqs 1..3)
      for (let seq = 1; seq <= 3; seq += 1) {
        pushJournal({
          seq,
          op: "create",
          issueId: `pre-${seq}`,
          actor: "alice",
          ts: `2026-12-30T00:00:0${seq}.000Z`,
          issue: { id: `pre-${seq}` },
        } as unknown as BdJournalRecord);
      }
      const caller = makeCaller("owner-a");
      const signal = new AbortController().signal;
      // Register sets since = "3" via trueHead()
      await watchers.routes.register(
        caller,
        { watch: { dev: { tail: "dev" } } } as never,
        signal,
      );
      // Driving matches() runs cycle() over seqs 1..3 (since checkpoint was 0)
      const res = await watchers.routes.matches(caller, { wait: 0 }, signal);
      expect(res.matches).toEqual([]);
      // Every pre-since row was skipped without spawning `bd show` or listing matches in matchAll
      expect(counts.show).toBe(0);
    } finally {
      watchers.stop();
    }
  });
});
