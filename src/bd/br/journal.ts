/**
 * The events journal the br engine keeps. bd journals each write it makes
 * with `BD_EVENTS_JOURNAL=1` set, and `bd events tail` reads the records
 * back in sequence; br keeps no such journal, so the br engine writes the
 * same records itself, after each write it makes, and reads them back for
 * `events tail`.
 *
 * The journal is a newline-delimited JSON file under `.beads/bb/`, one bare
 * record per line in bd's shape (`{seq, ts, op, issue_id, actor, issue}`),
 * and a `head` file holding the last sequence number written. Appends run
 * under a lock file, so writers in several processes (the backend, an
 * operator's shell through the same engine) still allocate one gapless
 * sequence. Like bd's, the journal is this replica's alone: the directory
 * carries its own `.gitignore`, and writes made with plain `br` (or pulled
 * with git) are not in it.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  fstatSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { join } from "node:path";

/** One record as bd writes it to its journal. */
export interface JournalLine {
  seq: number;
  ts: string;
  op: string;
  issue_id: string;
  actor: string;
  issue: unknown;
}

/** One record to append: the journal assigns its seq and timestamp. */
export type JournalEntry = Omit<JournalLine, "seq" | "ts">;

/** How long one append waits for the lock before it gives up. */
const LOCK_WAIT_MS = 10_000;
/** A lock file older than this was left by a process that died holding it. */
const LOCK_STALE_MS = 30_000;

export function journalDir(trackerDir: string): string {
  return join(trackerDir, ".beads", "bb");
}

function paths(trackerDir: string): {
  dir: string;
  file: string;
  head: string;
  lock: string;
} {
  const dir = journalDir(trackerDir);
  return {
    dir,
    file: join(dir, "events.jsonl"),
    head: join(dir, "events.head"),
    lock: join(dir, "events.lock"),
  };
}

function ensureDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  // The journal is this replica's own, never shared through git.
  writeFileSync(join(dir, ".gitignore"), "*\n");
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function withLock<T>(lock: string, body: () => T): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt += 1) {
    let fd: number | null = null;
    try {
      fd = openSync(lock, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        return body();
      } finally {
        closeSync(fd);
        rmSync(lock, { force: true });
      }
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue; // released between the open and the stat
    }
    if (Date.now() > deadline) {
      throw new Error(
        `the br engine's events journal stayed locked past ${LOCK_WAIT_MS}ms (${lock})`,
      );
    }
    await sleep(Math.min(5 * 2 ** attempt, 100));
  }
}

function readHead(head: string): number {
  try {
    const value = Number(readFileSync(head, "utf8").trim());
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** The last whole record's seq, and whether the file ends mid-line. */
function readTail(file: string): { seq: number; torn: boolean } {
  if (!existsSync(file)) return { seq: 0, torn: false };
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return { seq: 0, torn: false };
    let torn = false;
    for (let span = 64 * 1024; ; span *= 4) {
      const length = Math.min(span, size);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      torn = buffer[length - 1] !== 0x0a;
      // Unless this is the whole file, its first line may be cut.
      const start = length === size ? 0 : buffer.indexOf(0x0a) + 1;
      const last =
        length === size || start > 0
          ? parseLines(buffer.subarray(start).toString("utf8")).at(-1)
          : undefined;
      if (last !== undefined) return { seq: last.seq, torn };
      if (length === size) return { seq: 0, torn };
    }
  } finally {
    closeSync(fd);
  }
}

/** bd writes journal timestamps to the second, in UTC. */
function nowSeconds(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Append records in order, each with the next sequence number. */
export async function appendJournal(
  trackerDir: string,
  entries: readonly JournalEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  const at = paths(trackerDir);
  ensureDir(at.dir);
  await withLock(at.lock, () => {
    // The file outranks the head: a writer killed between the two leaves the
    // head behind, and numbering from it would repeat a sequence.
    const tail = readTail(at.file);
    let seq = Math.max(readHead(at.head), tail.seq);
    const ts = nowSeconds();
    const lines = entries.map((entry) => {
      seq += 1;
      const line: JournalLine = { seq, ts, ...entry };
      return JSON.stringify(line);
    });
    // A torn last line gets its newline first, so it can't swallow ours.
    appendFileSync(at.file, `${tail.torn ? "\n" : ""}${lines.join("\n")}\n`);
    writeFileSync(at.head, `${seq}\n`);
  });
}

/** Whether this tracker's journal has ever recorded. */
export function journalRecorded(trackerDir: string): boolean {
  return readHead(paths(trackerDir).head) > 0;
}

/**
 * The records after `since`, oldest first. A reader in a long-lived process
 * passes its own `cache`, so each read parses only the bytes appended since
 * the last one.
 */
export interface JournalCache {
  offset: number;
  lines: JournalLine[];
}

/** How many parsed records one cache keeps: older ones are read again from the file. */
const CACHE_MAX = 5_000;

export function createJournalCache(): JournalCache {
  return { offset: 0, lines: [] };
}

function parseLines(text: string): JournalLine[] {
  const out: JournalLine[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as JournalLine;
      if (typeof parsed.seq === "number") out.push(parsed);
    } catch {
      // A torn line from a writer killed mid-append: the next line goes on.
    }
  }
  return out;
}

export function tailJournal(
  trackerDir: string,
  since: number,
  cache: JournalCache = createJournalCache(),
): JournalLine[] {
  const { file } = paths(trackerDir);
  if (!existsSync(file)) return [];
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < cache.offset) {
      // The file was replaced under us: start over.
      cache.offset = 0;
      cache.lines = [];
    }
    if (size > cache.offset) {
      const buffer = Buffer.alloc(size - cache.offset);
      readSync(fd, buffer, 0, buffer.length, cache.offset);
      // Only whole lines: a writer may be mid-append past the last newline.
      const end = buffer.lastIndexOf(0x0a);
      if (end >= 0) {
        // concat, not a spread push: a first read can hold more records than
        // a call can take arguments.
        cache.lines = cache.lines.concat(
          parseLines(buffer.subarray(0, end + 1).toString("utf8")),
        );
        cache.offset += end + 1;
        if (cache.lines.length > CACHE_MAX) {
          cache.lines = cache.lines.slice(-CACHE_MAX);
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  const first = cache.lines[0];
  if (first !== undefined && first.seq > since + 1 && first.seq > 1) {
    // The cache was trimmed past `since`: read the whole file this once.
    return parseLines(readFileSync(file, "utf8")).filter(
      (line) => line.seq > since,
    );
  }
  return cache.lines.filter((line) => line.seq > since);
}

/**
 * The engine's own config, for the keys bd keeps about its journal
 * (`events-journal` above all: whether this replica journals by default).
 * A key never set reads as bd answers an unset one: `events-journal` is
 * `true` once the journal has recorded, and `false` before.
 */
function configPath(trackerDir: string): string {
  return join(journalDir(trackerDir), "config.json");
}

function readConfig(trackerDir: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(configPath(trackerDir), "utf8"),
    );
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    }
  } catch {
    // Never written.
  }
  return {};
}

export function readJournalConfig(trackerDir: string, key: string): string {
  const cfg = readConfig(trackerDir);
  if (Object.hasOwn(cfg, key)) return cfg[key]!;
  if (key === "events-journal") {
    return journalRecorded(trackerDir) ? "true" : "false";
  }
  return "";
}

export function writeJournalConfig(
  trackerDir: string,
  key: string,
  value: string,
): void {
  const dir = journalDir(trackerDir);
  ensureDir(dir);
  writeFileSync(
    configPath(trackerDir),
    `${JSON.stringify({ ...readConfig(trackerDir), [key]: value }, null, 2)}\n`,
  );
}
