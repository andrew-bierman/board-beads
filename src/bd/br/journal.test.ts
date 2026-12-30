import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendJournal,
  createJournalCache,
  journalDir,
  journalRecorded,
  onJournalAppend,
  readJournalConfig,
  tailJournal,
  writeJournalConfig,
} from "./journal.ts";

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-journal-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("br events journal", () => {
  test("appends gapless sequences and tails with cache", async () => {
    const dir = makeDir();
    expect(journalRecorded(dir)).toBe(false);
    expect(tailJournal(dir, 0)).toEqual([]);

    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: { id: "br-1" } },
      { op: "update", issue_id: "br-1", actor: "a1", issue: { id: "br-1" } },
    ]);
    expect(journalRecorded(dir)).toBe(true);

    const cache = createJournalCache();
    expect(tailJournal(dir, 0, cache).map((l) => l.seq)).toEqual([1, 2]);
    expect(tailJournal(dir, 2, cache)).toEqual([]);

    await appendJournal(dir, [
      { op: "close", issue_id: "br-1", actor: "a1", issue: { id: "br-1" } },
    ]);
    expect(tailJournal(dir, 2, cache).map((l) => l.seq)).toEqual([3]);
  });

  test("recovers from a torn trailing line and stale head", async () => {
    const dir = makeDir();
    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    const file = join(journalDir(dir), "events.jsonl");
    const head = join(journalDir(dir), "events.head");
    // Simulate a crash mid-append and a stale head file.
    appendFileSync(file, '{"seq":2,"ts":"2026-12-29T00:00:00Z"');
    writeFileSync(head, "0\n");

    await appendJournal(dir, [
      { op: "update", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    const lines = tailJournal(dir, 0);
    expect(lines.map((l) => l.seq)).toEqual([1, 2]);
  });

  test("resets cache if journal file shrinks", async () => {
    const dir = makeDir();
    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: null },
      { op: "update", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    const cache = createJournalCache();
    expect(tailJournal(dir, 0, cache).length).toBe(2);

    const file = join(journalDir(dir), "events.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ seq: 1, ts: "2026-12-29T00:00:00Z", op: "create", issue_id: "br-2", actor: "a1", issue: null })}\n`,
    );
    const reset = tailJournal(dir, 0, cache);
    expect(reset.map((l) => l.issue_id)).toEqual(["br-2"]);
  });

  test("readJournalConfig ignores prototype keys and tracks events-journal", async () => {
    const dir = makeDir();
    expect(readJournalConfig(dir, "events-journal")).toBe("false");
    expect(readJournalConfig(dir, "constructor")).toBe("");
    expect(readJournalConfig(dir, "toString")).toBe("");

    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    expect(readJournalConfig(dir, "events-journal")).toBe("true");

    writeJournalConfig(dir, "events-journal", "false");
    expect(readJournalConfig(dir, "events-journal")).toBe("false");
  });

  test("notifies in-process listeners on append and serves binary-searched tails", async () => {
    const dir = makeDir();
    let wakes = 0;
    const unsub = onJournalAppend(dir, () => {
      wakes += 1;
    });
    const cache = createJournalCache();
    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: null },
      { op: "update", issue_id: "br-1", actor: "a1", issue: null },
      { op: "update", issue_id: "br-2", actor: "a1", issue: null },
      { op: "close", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    expect(wakes).toBe(1);
    expect(tailJournal(dir, 0, cache).map((l) => l.seq)).toEqual([1, 2, 3, 4]);
    expect(tailJournal(dir, 2, cache).map((l) => l.seq)).toEqual([3, 4]);
    expect(tailJournal(dir, 4, cache)).toEqual([]);

    unsub();
    await appendJournal(dir, [
      { op: "create", issue_id: "br-3", actor: "a1", issue: null },
    ]);
    expect(wakes).toBe(1);
    expect(tailJournal(dir, 3, cache).map((l) => l.seq)).toEqual([4, 5]);
  });

  test("throws when journal becomes unreadable even if size is unchanged", async () => {
    if (typeof process.geteuid === "function" && process.geteuid() === 0)
      return;
    const dir = makeDir();
    const cache = createJournalCache();
    await appendJournal(dir, [
      { op: "create", issue_id: "br-1", actor: "a1", issue: null },
    ]);
    expect(tailJournal(dir, 0, cache).map((l) => l.seq)).toEqual([1]);

    const file = join(journalDir(dir), "events.jsonl");
    chmodSync(file, 0o000);
    try {
      expect(() => tailJournal(dir, 1, cache)).toThrow();
    } finally {
      chmodSync(file, 0o600);
    }
  });
});
