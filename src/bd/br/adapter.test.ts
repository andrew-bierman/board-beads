/**
 * The br engine against a real br tracker (no mocks): what it keeps where
 * br has no field of its own, and the races its compare-and-set writes
 * must win. Runs whatever BB_ENGINE says, and skips when br isn't installed.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBdFixture,
  type BdFixture,
} from "../../../test/helpers/bd-fixture.ts";
import {
  BdClaimRaceError,
  BdLostGuardError,
  BdTransportError,
} from "../errors.ts";
import { BdTransport } from "../transport.ts";
import { detectEngine, resolveEngine } from "../engine.ts";
import { appendJournal, tailJournal, type JournalEntry } from "./journal.ts";
import { decodeBrLabel, encodeBrLabel } from "./labels.ts";

const hasBr = spawnSync("br", ["--version"]).status === 0;
const withBr = hasBr ? describe : describe.skip;

describe("br label spelling", () => {
  test("round-trips every label this backend writes, in br's alphabet", () => {
    for (const label of [
      "bb.state=inbox",
      "board.task=ready",
      "board.author.x=agent:claude/sub",
      "plain-label",
      "under_score",
      "café ☕",
      "",
    ]) {
      const stored = encodeBrLabel(label);
      expect(stored).toMatch(/^[A-Za-z0-9_:-]*$/);
      expect(decodeBrLabel(stored)).toBe(label);
    }
  });

  test("leaves a label that needs no escaping as it is", () => {
    expect(encodeBrLabel("needs-review")).toBe("needs-review");
    expect(encodeBrLabel("scope:api")).toBe("scope:api");
  });

  test("answers a hand-written label that isn't a spelling as it is", () => {
    expect(decodeBrLabel("tech_debt")).toBe("tech_debt");
    expect(decodeBrLabel("x_zz")).toBe("x_zz");
  });
});

describe("engine detection", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "board-beads-engine-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const tracker = (name: string, metadata: string | null): string => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".beads"), { recursive: true });
    if (metadata !== null) {
      writeFileSync(join(dir, ".beads", "metadata.json"), metadata);
    }
    return dir;
  };

  test("reads bd's Dolt metadata as bd and br's SQLite metadata as br", () => {
    expect(
      detectEngine(
        tracker(
          "bd",
          '{"database":"dolt","backend":"dolt","dolt_mode":"embedded"}',
        ),
      ),
    ).toBe("bd");
    expect(
      detectEngine(
        tracker("br", '{"database":"beads.db","jsonl_export":"issues.jsonl"}'),
      ),
    ).toBe("br");
  });

  test("a tracker that says neither, or isn't there, resolves to bd under auto", () => {
    expect(detectEngine(tracker("none", null))).toBeNull();
    expect(detectEngine(tracker("junk", "not json"))).toBeNull();
    expect(resolveEngine("auto", join(root, "missing"))).toBe("bd");
    expect(resolveEngine("br", join(root, "missing"))).toBe("br");
  });
});

withBr("br engine (real br)", () => {
  let fixture: BdFixture;
  let alice: BdTransport;
  let bob: BdTransport;

  beforeAll(async () => {
    fixture = await createBdFixture(undefined, { engine: "br" });
    alice = new BdTransport({
      dir: fixture.dir,
      actor: "alice",
      journal: true,
    });
    bob = new BdTransport({ dir: fixture.dir, actor: "bob", journal: true });
  }, 60_000);
  afterAll(() => fixture?.close());

  const createWith = async (
    metadata: Record<string, unknown>,
  ): Promise<string> => {
    const made = await alice.run([
      "create",
      "--title=engine probe",
      `--metadata=${JSON.stringify(metadata)}`,
      "--json",
    ]);
    const id = (made.data as { id?: unknown }).id;
    if (typeof id !== "string") throw new Error("create answered no id");
    return id;
  };

  const metadataOf = async (id: string): Promise<Record<string, unknown>> => {
    const shown = await alice.run(["show", id, "--json"]);
    const rows = shown.data as { metadata?: Record<string, unknown> }[];
    return rows[0]?.metadata ?? {};
  };

  test("detects the tracker as br under auto", () => {
    expect(alice.engine).toBe("br");
  });

  test("merges metadata keys, as bd does: a write keeps the keys it doesn't name", async () => {
    const id = await createWith({ "bb.v": 1, "bb.a": "one" });
    await alice.run(["update", id, "--metadata", '{"bb.b":2}', "--json"]);
    expect(await metadataOf(id)).toEqual({
      "bb.v": 1,
      "bb.a": "one",
      "bb.b": 2,
    });
  });

  test("concurrent metadata writes to one issue all land", async () => {
    const id = await createWith({ "bb.v": 1 });
    const writers = Array.from({ length: 6 }, (_, at) =>
      (at % 2 === 0 ? alice : bob).run([
        "update",
        id,
        "--metadata",
        JSON.stringify({ [`bb.k${at}`]: at }),
        "--json",
      ]),
    );
    await Promise.all(writers);
    const kept = await metadataOf(id);
    for (let at = 0; at < 6; at += 1) expect(kept[`bb.k${at}`]).toBe(at);
  }, 60_000);

  test("two actors claim one issue at once: exactly one wins", async () => {
    const id = await createWith({ "bb.v": 1 });
    const results = await Promise.allSettled([
      alice.run(["update", id, "--claim", "--json"]),
      bob.run(["update", id, "--claim", "--json"]),
    ]);
    const won = results.filter((one) => one.status === "fulfilled");
    const lost = results.filter((one) => one.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      BdClaimRaceError,
    );
  }, 60_000);

  test("a claim carries bd's lease stamps, and unclaim guarded on another holder exits 13", async () => {
    const id = await createWith({ "bb.v": 1 });
    const claimed = await alice.run(["update", id, "--claim", "--json"]);
    const row = (claimed.data as Record<string, unknown>[])[0] ?? {};
    const ttl =
      Date.parse(String(row.lease_expires_at)) -
      Date.parse(String(row.heartbeat_at));
    expect(ttl).toBe(300_000);
    await expect(
      bob.run(["unclaim", id, "--if-assignee", "bob", "--json"]),
    ).rejects.toBeInstanceOf(BdLostGuardError);
    await alice.run(["unclaim", id, "--if-assignee", "alice", "--json"]);
    const after = (await alice.run(["show", id, "--json"])).data as Record<
      string,
      unknown
    >[];
    expect(after[0]?.assignee ?? null).toBeNull();
    expect(after[0]?.lease_expires_at).toBeUndefined();
  }, 60_000);

  test("keeps an issue's own design notes beside the metadata it adds", async () => {
    const made = spawnSync(
      fixture.bdPath,
      ["create", "--title", "hand-made", "--json"],
      { cwd: fixture.dir, encoding: "utf8" },
    );
    const id = (JSON.parse(made.stdout) as { id: string }).id;
    spawnSync(
      fixture.bdPath,
      ["update", id, "--design", "keep these notes", "--json"],
      { cwd: fixture.dir, encoding: "utf8" },
    );
    await alice.run(["update", id, "--metadata", '{"bb.v":1}', "--json"]);
    const shown = (await alice.run(["show", id, "--json"])).data as Record<
      string,
      unknown
    >[];
    expect(shown[0]?.design).toBe("keep these notes");
    expect(shown[0]?.metadata).toEqual({ "bb.v": 1 });
  }, 60_000);

  test("journals its writes in bd's record shape, gapless, and labels read back as written", async () => {
    const before = await alice.tailEvents("0");
    const from = before.kind === "records" ? Number(before.cursor) : 0;
    const id = await createWith({ "bb.v": 1 });
    await alice.run(["label", "add", id, "bb.state=inbox"]);
    const page = await alice.tailEvents(String(from));
    expect(page.kind).toBe("records");
    if (page.kind !== "records") return;
    const mine = page.events.filter((one) => one.issueId === id);
    expect(mine.map((one) => one.op)).toEqual(["create", "update"]);
    expect(mine.map((one) => one.seq)).toEqual(
      mine.map((_, at) => (mine[0]?.seq ?? 0) + at),
    );
    const last = mine.at(-1)?.issue as { labels?: string[] };
    expect(last.labels).toEqual(["bb.state=inbox"]);
  }, 60_000);

  test("keeps labels too long for br: on create, label add, update, filters, and list-all", async () => {
    const deep = "bb.channel=conformance/grants/kept/a-long-channel-path";
    const value = `note=${"x".repeat(80)}`;
    expect(encodeBrLabel(deep).length).toBeGreaterThan(50);
    const labelsOf = async (id: string): Promise<string[]> => {
      const shown = await alice.run(["show", id, "--json"]);
      const rows = shown.data as { labels?: string[] }[];
      return [...(rows[0]?.labels ?? [])].sort();
    };
    const made = await alice.run([
      "create",
      "--title=long labels",
      `--labels=short,${deep}`,
      "--json",
    ]);
    const id = (made.data as { id?: unknown }).id;
    if (typeof id !== "string") throw new Error("create answered no id");
    expect(await labelsOf(id)).toEqual([deep, "short"].sort());

    await alice.run(["label", "add", id, value]);
    expect(await labelsOf(id)).toEqual([deep, "short", value].sort());
    await alice.run(["label", "remove", id, deep]);
    expect(await labelsOf(id)).toEqual(["short", value].sort());
    await alice.run(["update", id, `--add-label=${deep}`, "--json"]);
    expect(await labelsOf(id)).toEqual([deep, "short", value].sort());

    const filtered = await alice.run(["list", "--label", deep, "--json"]);
    expect((filtered.data as { id: string }[]).map((row) => row.id)).toEqual([
      id,
    ]);
    const all = await alice.run(["label", "list-all", "--json"]);
    const counts = new Map(
      (all.data as { label: string; count: number }[]).map((row) => [
        row.label,
        row.count,
      ]),
    );
    expect(counts.get(deep)).toBe(1);
    expect(counts.get(value)).toBe(1);
    expect(counts.get("short")).toBeGreaterThanOrEqual(1);

    await alice.run(["update", id, "--set-labels=short", "--json"]);
    expect(await labelsOf(id)).toEqual(["short"]);
  }, 60_000);

  test("a batch that fails partway leaves none of its creates behind", async () => {
    const listed = async (): Promise<string[]> =>
      ((await alice.run(["list", "--json"])).data as { title: string }[]).map(
        (row) => row.title,
      );
    await expect(
      alice.batch([
        { op: "create", type: "task", priority: 2, title: "batch canary" },
        { op: "dep-add", from: "tracker-nope", to: "tracker-nada" },
      ]),
    ).rejects.toThrow();
    expect(await listed()).not.toContain("batch canary");
  }, 60_000);

  test("a claim's lease shows only while the claim is held", async () => {
    const id = (await alice.create({ title: "lease ends" })).id;
    await alice.claim(id);
    await alice.close(id);
    const shown = await alice.run(["show", id, "--json"]);
    expect(
      (shown.data as Record<string, unknown>[])[0]?.lease_expires_at,
    ).toBeUndefined();
  }, 30_000);

  test("a list filter the engine doesn't know is refused, not ignored", async () => {
    await expect(
      alice.run(["list", "--created-after", "2026-01-01", "--json"]),
    ).rejects.toThrow("--created-after");
  }, 30_000);

  test("an events journal that can't be written fails typed", async () => {
    const other = await createBdFixture(undefined, { engine: "br" });
    try {
      writeFileSync(join(other.dir, ".beads", "bb"), "in the way");
      const writer = new BdTransport({
        dir: other.dir,
        actor: "x",
        journal: true,
      });
      await expect(writer.create({ title: "x" })).rejects.toBeInstanceOf(
        BdTransportError,
      );
    } finally {
      other.close();
    }
  }, 30_000);
});

describe("br events journal file", () => {
  const entry = (id: string): JournalEntry => ({
    op: "update",
    issue_id: id,
    actor: "x",
    issue: null,
  });
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "board-beads-journal-"));
    mkdirSync(join(dir, ".beads"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string): string => join(dir, ".beads", "bb", name);

  test("a writer killed before it moved the head doesn't make a sequence repeat", async () => {
    await appendJournal(dir, [entry("a"), entry("b")]);
    writeFileSync(file("events.head"), "1\n");
    await appendJournal(dir, [entry("c")]);
    expect(tailJournal(dir, 0).map((line) => line.seq)).toEqual([1, 2, 3]);
    rmSync(file("events.head"));
    await appendJournal(dir, [entry("d")]);
    expect(tailJournal(dir, 3).map((line) => line.issue_id)).toEqual(["d"]);
  });

  test("a line torn by a killed writer doesn't swallow the next record", async () => {
    await appendJournal(dir, [entry("a")]);
    appendFileSync(file("events.jsonl"), '{"seq":2,"ts":"20');
    await appendJournal(dir, [entry("b")]);
    expect(
      tailJournal(dir, 0).map((line) => [line.seq, line.issue_id]),
    ).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
  });

  test("a last record longer than one read still gives its sequence", async () => {
    await appendJournal(dir, [{ ...entry("big"), issue: "x".repeat(300_000) }]);
    rmSync(file("events.head"));
    await appendJournal(dir, [entry("next")]);
    expect(tailJournal(dir, 1).map((line) => line.seq)).toEqual([2]);
  });

  test("a long journal reads whole on the first tail", async () => {
    await appendJournal(dir, [entry("a")]);
    const count = 300_000;
    const lines: string[] = [];
    for (let seq = 2; seq <= count; seq += 1) lines.push(`{"seq":${seq}}`);
    appendFileSync(file("events.jsonl"), `${lines.join("\n")}\n`);
    expect(tailJournal(dir, 0)).toHaveLength(count);
  });
});
