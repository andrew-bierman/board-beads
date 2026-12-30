import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import {
  createBdFixture,
  fixtureEngine,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { BdTransport, type BdJournalRecord } from "../bd/transport.ts";
import { createLabels } from "../model/labels.ts";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import { createEventRoutes } from "../routes/events.ts";
import {
  createEventPoller,
  createEventTranslator,
  createMessageHistory,
  createMessageLoader,
  createMoveLedger,
  type EventPoller,
  type RowOutcome,
} from "./poller.ts";

const codec = createMetadataCodec();
const labels = createLabels();
const ID = "tracker-i2j";
const CREATED = "f8d4b2924791f1a2ab16c532";
const CLAIMED = "38abbde90088381a2ab16e2f2";

/**
 * The journal bd 1.3.4 wrote for one task created and then claimed: seqs,
 * second-precision timestamps, and which labels, nonce, and move each row's
 * snapshot wears are as recorded.
 */
function row(
  seq: number,
  ts: string,
  at: { labels?: string[]; mv?: string; move?: "created" | "claimed" },
): BdJournalRecord {
  const encoded = codec.encodeMessage(
    initialMessageMeta({ channel: "ops", thread: ID }),
  );
  if (!encoded.ok) throw new Error("metadata refused");
  const move =
    at.move === "created"
      ? { n: CREATED, events: [{ type: "task.created", state: "ready" }] }
      : {
          n: CLAIMED,
          events: [{ type: "task.claimed", state: "claimed", from: "ready" }],
        };
  return {
    seq,
    ts: `2026-12-25T02:45:${ts}Z`,
    op: at.mv === undefined ? "create" : "update",
    issueId: ID,
    actor: "worker",
    issue: {
      id: ID,
      title: "do it",
      description: "do it",
      status: "open",
      created_at: "2026-12-25T02:45:26Z",
      created_by: "worker",
      ...(at.mv !== undefined && {
        metadata: {
          ...encoded.value,
          "bb.mv": at.mv,
          ...(at.move !== undefined && { "bb.move": move }),
        },
      }),
      ...(at.labels !== undefined && { labels: at.labels }),
    },
  } as BdJournalRecord;
}

const OWN = ["bb.channel=ops", "bb.root"];
const READY = [...OWN, "board.task=ready"];
const TAKEN = [...OWN, "board.task=claimed"];
const JOURNAL: BdJournalRecord[] = [
  row(9, "26", {}),
  row(10, "27", { mv: CREATED }),
  row(11, "27", { mv: CREATED, labels: ["bb.channel=ops"] }),
  row(12, "27", { mv: CREATED, labels: OWN }),
  row(13, "27", { mv: CREATED, labels: READY }),
  row(14, "28", { mv: CREATED, move: "created", labels: READY }),
  row(15, "33", { mv: CREATED, move: "created", labels: READY }),
  row(16, "34", { mv: CLAIMED, move: "created", labels: READY }),
  row(17, "34", { mv: CLAIMED, move: "created", labels: OWN }),
  row(18, "34", { mv: CLAIMED, move: "created", labels: TAKEN }),
  row(19, "35", { mv: CLAIMED, move: "claimed", labels: TAKEN }),
];

/** Reads rows as one consumer; every row here classifies without bd. */
function reader(): (rows: BdJournalRecord[]) => Promise<string[]> {
  const ledger = createMoveLedger(codec);
  const history = createMessageHistory({ codec, labels });
  for (const one of JOURNAL) {
    ledger.observe(one);
    history.observe(one);
  }
  const translator = createEventTranslator({
    loadMessage: createMessageLoader({
      codec,
      labels,
      transport: {
        run: () => Promise.reject(new Error("a snapshot row spawned bd")),
      },
    }),
    codec,
    labels,
    ledger,
    history,
  });
  const said = (seq: number, outcome: RowOutcome): string[] => {
    if (outcome.kind !== "event") return [];
    const types = (outcome.taskEvents ?? []).map((one) => one.view.type);
    if (outcome.viewIsTaskEvent !== true) types.unshift(outcome.view.type);
    return types.map((type) => `${seq} ${type}`);
  };
  return async (rows) => {
    const out: string[] = [];
    for (const one of rows) {
      out.push(...said(one.seq, await translator.translate(one)));
    }
    return out;
  };
}

describe("row classification over a recorded journal", () => {
  const WHOLE = [
    "14 task.created",
    "17 labels.changed",
    "18 labels.changed",
    "19 task.claimed",
  ];

  test("each move is said once, by its own row, and the creating write's rows say nothing else", async () => {
    expect(await reader()(JOURNAL.slice(1))).toEqual(WHOLE);
  });

  test("a second read, and a read from any cursor, says the same of each row", async () => {
    const read = reader();
    await read(JOURNAL.slice(1));
    expect(await read(JOURNAL.slice(1))).toEqual(WHOLE);
    // From inside the claim's rows: the previous move they wear stays quiet.
    expect(await read(JOURNAL.slice(8))).toEqual(WHOLE.slice(1));
    expect(await reader()(JOURNAL.slice(9))).toEqual(WHOLE.slice(2));
  });
});

describe("poller ring buffer and write-nudge fast paths", () => {
  test("recordsAfter serves contiguous buffered rows and clears on truncation", async () => {
    let stage = 0;
    const poller = createEventPoller({
      tail: async (cursor) => {
        if (stage === 0) {
          return {
            kind: "records",
            cursor: "11",
            events: JOURNAL.slice(0, 3),
          };
        }
        if (stage === 1) {
          return {
            kind: "records",
            cursor: "13",
            events: JOURNAL.slice(3, 5),
          };
        }
        if (cursor === "13") {
          return { kind: "truncated", floor: 15, head: 15 };
        }
        return { kind: "records", cursor: "15", events: [JOURNAL[6]!] };
      },
      loadMessage: async () => null,
      cadenceMs: 60_000,
    });
    try {
      await poller.tick();
      expect(poller.head()).toBe("11");
      expect(
        poller.recordsAfter("9")?.events.map((entry) => entry.seq),
      ).toEqual([10, 11]);
      expect(poller.recordsAfter("11")).toBeNull();

      stage = 1;
      await poller.tick();
      expect(poller.head()).toBe("13");
      expect(
        poller.recordsAfter("10")?.events.map((entry) => entry.seq),
      ).toEqual([11, 12, 13]);

      stage = 2;
      await poller.tick();
      expect(poller.status).toBe("truncated");
      expect(poller.recordsAfter("10")).toBeNull();
    } finally {
      await poller.stop();
    }
  });

  test("subscribeWrite nudges a waiting long-poll without sleeping out the cadence", async () => {
    let writeHook: (() => void) | undefined;
    let rows: BdJournalRecord[] = [];
    let tailCalls = 0;
    const poller = createEventPoller({
      tail: async (cursor) => {
        tailCalls += 1;
        const since = Number(cursor);
        const page = rows.filter((entry) => entry.seq > since);
        const head = page.at(-1)?.seq ?? since;
        return { kind: "records", cursor: String(head), events: page };
      },
      loadMessage: async () => null,
      cadenceMs: 60_000,
      subscribeWrite: (fn) => {
        writeHook = fn;
        return () => {
          writeHook = undefined;
        };
      },
    });
    const fireWrite = (): void => {
      writeHook?.();
    };
    try {
      poller.start();
      await poller.tick();
      expect(writeHook).toBeDefined();
      const callsBefore = tailCalls;

      // With no waiters or subscribers, nudging does not spawn a tail.
      fireWrite();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(tailCalls).toBe(callsBefore);

      // With a waiter parked on head "0", a write nudge wakes immediately.
      const started = Date.now();
      const waiting = poller.waitBeyond("0", 10_000);
      rows = [JOURNAL[0]!];
      fireWrite();
      const woken = await waiting;
      expect(woken).toBeTrue();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(poller.head()).toBe("9");
      expect(poller.recordsAfter("0")?.events.map((e) => e.seq)).toEqual([9]);
    } finally {
      await poller.stop();
      expect(writeHook).toBeUndefined();
    }
  });

  test("events route reuses poller ring buffer on wake and skips redundant head tail", async () => {
    const encoded = codec.encodeMessage(
      initialMessageMeta({ channel: "ops", thread: "m-1" }),
    );
    if (!encoded.ok) throw new Error("metadata refused");
    const encoded2 = codec.encodeMessage(
      initialMessageMeta({ channel: "ops", thread: "m-2" }),
    );
    if (!encoded2.ok) throw new Error("metadata refused");
    const makeCreate = (
      seq: number,
      id: string,
      meta: unknown,
    ): BdJournalRecord =>
      ({
        seq,
        ts: "2026-12-29T00:00:00Z",
        op: "create",
        issueId: id,
        actor: "alice",
        issue: {
          id,
          title: id,
          description: id,
          status: "open",
          created_at: "2026-12-29T00:00:00Z",
          created_by: "alice",
          metadata: meta,
          labels: ["bb.channel=ops", "bb.root"],
        },
      }) as BdJournalRecord;

    const rows: BdJournalRecord[] = [makeCreate(1, "m-1", encoded.value)];
    let tailCalls = 0;
    const listeners = new Set<() => void>();
    const transport = {
      run: async () => ({ data: [], raw: "[]" }),
      tailEvents: async (cursor: string) => {
        tailCalls += 1;
        const since = Number(cursor);
        const slice = rows.filter((entry) => entry.seq > since);
        const head = slice.at(-1)?.seq ?? since;
        return {
          kind: "records" as const,
          cursor: String(head),
          events: slice,
        };
      },
      onWrite: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const routes = createEventRoutes({
      transport,
      codec,
      labels,
      cadenceMs: 60_000,
    });
    const caller = { self: null, origin: {} };
    try {
      routes.poller.start();
      await routes.poller.tick();

      // after === undefined: poller.tick() + delivering readPage() (no extra headPage tail).
      const beforeCalls = tailCalls;
      const pending = routes.events(
        caller,
        { wait: 10 },
        new AbortController().signal,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Append m-2 and trigger write notification: wakes poller immediately
      // (1 tail inside poller) and readPage consumes from poller ring buffer (0 extra tails).
      rows.push(makeCreate(2, "m-2", encoded2.value));
      for (const fn of listeners) fn();
      const page = await pending;
      expect(page.events.map((e) => e.message?.id)).toEqual(["m-2"]);
      expect(page.cursor).toBe("2");
      // 1 (poller.tick in after===undefined; initial empty readPage skipped) + 1 (nudged poller cycle) = 2 total!
      expect(tailCalls - beforeCalls).toBe(2);
    } finally {
      await routes.poller.stop();
    }
  });
});

describe("the poller over a real journal", () => {
  const fixtures: BdFixture[] = [];
  const pollers: EventPoller[] = [];
  afterAll(async () => {
    for (const one of pollers) await one.stop();
    for (const one of fixtures) one.close();
  });

  async function rig(): Promise<{
    fixture: BdFixture;
    transport: BdTransport;
    mount: () => EventPoller & { seen: () => number };
  }> {
    const fixture = await createBdFixture();
    fixtures.push(fixture);
    const transport = new BdTransport({
      dir: fixture.dir,
      actor: "poller-test",
      journal: true,
      timeoutMs: 120_000,
    });
    return {
      fixture,
      transport,
      mount: () => {
        const history = createMessageHistory({ codec, labels });
        const poller = createEventPoller({
          tail: (cursor) => transport.tailEvents(cursor),
          loadMessage: createMessageLoader({ transport, codec, labels }),
          codec,
          labels,
          history,
          // Slow enough that only the test's own ticks run.
          cadenceMs: 60_000,
        });
        pollers.push(poller);
        return Object.assign(
          Object.create(
            Object.getPrototypeOf(poller),
            Object.getOwnPropertyDescriptors(poller),
          ) as EventPoller,
          { seen: () => history.through },
        );
      },
    };
  }

  async function write(fixture: BdFixture, title: string): Promise<void> {
    const done = await fixture.run(["create", "--title", title, "--json"]);
    expect(done.code).toBe(0);
  }

  async function prune(fixture: BdFixture, before: number): Promise<void> {
    for (const args of [
      ["config", "set", "events-journal-retain-days", "0"],
      ["config", "set", "events-journal-retain-rows", "0"],
      ["events", "prune", "--before", String(before)],
    ]) {
      expect((await fixture.run(args)).code).toBe(0);
    }
  }

  const bdOnly = fixtureEngine() === "bd" ? test : test.skip;

  bdOnly(
    "a pruned journal still hands over every row it kept, at start and after falling behind",
    async () => {
      const { fixture, mount } = await rig();
      for (const title of ["one", "two", "three"]) await write(fixture, title);
      const behind = mount();
      await behind.tick();
      expect(behind.head()).toBe("3");
      for (const title of ["four", "five", "six"]) await write(fixture, title);
      await prune(fixture, 6);

      const fresh = mount();
      const floors: number[] = [];
      fresh.onTruncated((info) => floors.push(info.floor));
      await fresh.tick();
      expect(floors).toEqual([6]);
      expect(fresh.status).toBe("live");
      expect(fresh.head()).toBe("6");
      expect(fresh.seen()).toBe(6);

      const seqs: number[] = [];
      behind.onRecord((signal) => seqs.push(signal.seq));
      await behind.tick();
      expect(behind.status).toBe("truncated");
      await behind.tick();
      expect(behind.status).toBe("live");
      expect(seqs).toEqual([6]);
    },
    180_000,
  );

  test("a journal that can't be read is said once, and the next good read carries on", async () => {
    // Root ignores permission bits, so chmod 0000 leaves the journal readable
    // and there is nothing to make unreadable; CI's runner user exercises it.
    if (typeof process.geteuid === "function" && process.geteuid() === 0)
      return;
    const { fixture, mount } = await rig();
    await write(fixture, "one");
    const poller = mount();
    await poller.tick();
    expect(poller.failing).toBeFalse();

    const at =
      fixture.engine === "br"
        ? join(fixture.dir, ".beads", "bb", "events.jsonl")
        : join(fixture.dir, ".beads");
    chmodSync(at, 0o000);
    for (let i = 0; i < 3; i += 1) await poller.tick();
    expect(poller.failing).toBeTrue();
    expect(poller.head()).toBe("1");
    expect(poller.warnings.map((entry) => entry.code)).toEqual([
      "journal_unreadable",
    ]);

    chmodSync(at, 0o700);
    await write(fixture, "two");
    await poller.tick();
    expect(poller.failing).toBeFalse();
    expect(poller.head()).toBe("2");
  }, 180_000);
});
