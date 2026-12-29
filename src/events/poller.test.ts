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
