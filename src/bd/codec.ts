/**
 * Pure codecs, types, and argv/journal helpers for the bd subprocess transport.
 * Kept free of process/filesystem I/O so BdTransport focuses on execution,
 * retries, and engine dispatch.
 */
import {
  BdCorruptOutputError,
  BdTransportError,
  commandLabel,
} from "./errors.ts";

/** One successful bd invocation: the unwrapped envelope data plus raw bytes. */
export interface BdResult {
  /**
   * The envelope's "data" payload when bd sent one; the parsed JSON when
   * the output was non-envelope JSON; undefined for non-JSON output.
   */
  data: unknown;
  /** The untouched stdout. */
  raw: string;
}

/** The subset of a bd issue the transport decodes. */
export interface BdIssue {
  id: string;
  title: string;
  status: string;
  priority: number;
  issueType?: string;
  assignee?: string | null;
  description?: string;
  dependencyCount?: number | null;
}

/** The subset of a bd comment the transport decodes. */
export interface BdComment {
  id: string;
  issueId: string;
  author: string;
  text: string;
}

/** Fields for a single-op update. `claim` and `ifAssignee` are single-op only. */
export interface BdUpdateFields {
  status?: string;
  priority?: number;
  title?: string;
  assignee?: string;
  /** Atomic claim (compare-and-set by holder). */
  claim?: boolean;
  /**
   * Guard the update on the current assignee: a mismatch exits 13 and
   * surfaces as a lost guard. With `status: "in_progress"` this is the
   * guarded form of a claim.
   */
  ifAssignee?: string;
}

/**
 * Field updates expressible through the batch grammar (close|update|create|
 * dep add|dep remove). The shape cannot carry claims, guards, or metadata,
 * so callers cannot queue an op bd's batch would refuse.
 */
export interface BdBatchFields {
  status?: string;
  priority?: number;
  title?: string;
  assignee?: string;
  /** Override the closed-children refusal on a status move to closed. */
  force?: boolean;
}

/**
 * One batch operation. The union only admits bd's batch grammar; anything
 * that must go single-op (claims, heartbeats, guarded updates) is not
 * expressible here.
 */
export type BdBatchOp =
  | { op: "close"; id: string; reason?: string }
  | { op: "update"; id: string; fields: BdBatchFields }
  | { op: "create"; type: string; priority: number; title: string }
  | { op: "dep-add"; from: string; to: string; type?: string }
  | { op: "dep-remove"; from: string; to: string };

/** One applied batch line, as bd reports it. */
export interface BdBatchOpResult {
  line: number | null;
  op: string;
  target: string;
}

/** The applied-batch summary bd reports. */
export interface BdBatchResult {
  operations: number;
  results: BdBatchOpResult[];
}

/** One bare events-journal record (bd emits NDJSON, no envelope). */
export interface BdJournalRecord {
  seq: number;
  ts: string;
  /** create|update|close|delete|dep_add|dep_remove|comment in practice. */
  op: string;
  issueId: string;
  actor: string;
  /** The full issue snapshot bd attaches; left opaque here. */
  issue: unknown;
}

/**
 * One events read. "records" carries the gapless page after the cursor;
 * "truncated" means the checkpoint fell below the retention floor and the
 * consumer must re-baseline: `floor` is the lowest retained seq, so the
 * survivors read from the cursor `floor - 1`; "disabled" means the journal
 * has never been recording on this workspace.
 */
export type BdEventsPage =
  | { kind: "records"; cursor: string; events: BdJournalRecord[] }
  | { kind: "truncated"; floor: number; head: number | null }
  | { kind: "disabled" };

/** Outcome of one child process, before classification. */
export type ExecOutcome =
  | { kind: "exit"; code: number; stdout: string; stderr: string }
  | { kind: "signal"; signal: string; stdout: string; stderr: string }
  | { kind: "timeout"; stdout: string; stderr: string }
  | { kind: "spawn-error"; error: Error; stdout: string; stderr: string };

const BATCH_SAFE_TOKEN_RE = /^[A-Za-z0-9@:._/+=<>-]+$/;
const BATCH_ESCAPE_RE = /([\\"])/g;

/** Format an argv list lazily on error paths so happy paths skip large joins. */
export function formatCommand(args: readonly string[]): string {
  return ["bd", ...args].join(" ");
}

/** Build the typed corrupt-output error for a given command. */
export function corrupt(
  command: string,
  label: string,
  detail: string,
): BdCorruptOutputError {
  return new BdCorruptOutputError({
    command,
    exitCode: 0,
    message: `${label}: corrupt bd output: ${detail}`,
  });
}

/** Narrow an unknown value to a plain object record, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Decode bd's issue payload, tolerating both shapes bd uses across
 * create/update/show/claim: a single object or a one-element array.
 */
export function decodeIssue(
  args: readonly string[],
  result: BdResult,
): BdIssue {
  const data = result.data;
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length !== 1) {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      `expected one issue, got ${rows.length}`,
    );
  }
  const row = asRecord(rows[0]);
  if (!row) {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      "issue payload is not an object",
    );
  }
  const id = row.id;
  if (typeof id !== "string" || id === "") {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      "issue payload has no id",
    );
  }
  return {
    id,
    title: typeof row.title === "string" ? row.title : "",
    status: typeof row.status === "string" ? row.status : "",
    priority: typeof row.priority === "number" ? row.priority : 0,
    issueType: typeof row.issue_type === "string" ? row.issue_type : undefined,
    assignee: typeof row.assignee === "string" ? row.assignee : null,
    description:
      typeof row.description === "string" ? row.description : undefined,
    dependencyCount:
      typeof row.dependency_count === "number" ? row.dependency_count : null,
  };
}

/** Decode bd's comment payload (object, or one-element array). */
export function decodeComment(
  args: readonly string[],
  result: BdResult,
): BdComment {
  const data = result.data;
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length !== 1) {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      `expected one comment, got ${rows.length}`,
    );
  }
  const row = asRecord(rows[0]);
  if (!row) {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      "comment payload is not an object",
    );
  }
  const id = typeof row.id === "string" ? row.id : "";
  const issueId = typeof row.issue_id === "string" ? row.issue_id : "";
  const text = typeof row.text === "string" ? row.text : "";
  if (id === "" || issueId === "") {
    throw corrupt(
      formatCommand(args),
      commandLabel(args),
      "comment payload has no id or issue_id",
    );
  }
  return {
    id,
    issueId,
    author: typeof row.author === "string" ? row.author : "",
    text,
  };
}

/** Decode bd's batch summary. */
export function decodeBatchResult(
  command: string,
  result: BdResult,
): BdBatchResult {
  const row = asRecord(result.data);
  if (!row) throw corrupt(command, command, "batch result is not an object");
  const rows = Array.isArray(row.results) ? row.results : [];
  const results: BdBatchOpResult[] = rows.map((entry) => {
    const record = asRecord(entry);
    return {
      line: record && typeof record.line === "number" ? record.line : null,
      op: record && typeof record.op === "string" ? record.op : "",
      target: record && typeof record.target === "string" ? record.target : "",
    };
  });
  return {
    operations:
      typeof row.operations === "number" ? row.operations : results.length,
    results,
  };
}

/**
 * Render one token for the batch grammar, quoting when needed.
 *
 * bd's batch grammar is line-oriented: only a newline splits the line
 * mid-operation, and bd's parser answers with an opaque parse error that
 * rolls the whole transaction back. Refuse it up front, naming the problem,
 * so the batch never reaches bd. Other control characters travel byte-exact
 * inside quotes — verified against bd 1.3.4, including a carriage return and
 * a tab — and are deliberately allowed through.
 */
function renderToken(value: string): string {
  if (value.includes("\n")) {
    throw new TypeError(
      "batch tokens cannot carry newline characters: bd's batch grammar is line-oriented, and a token with one would split its line and roll back the batch",
    );
  }
  if (BATCH_SAFE_TOKEN_RE.test(value)) return value;
  return `"${value.replace(BATCH_ESCAPE_RE, "\\$1")}"`;
}

function requireId(value: string, what: string): string {
  if (value === "") {
    throw new TypeError(`batch ${what} requires a non-empty id`);
  }
  return value;
}

/**
 * A `list` read's argv as the board means it: every issue the filters name,
 * whatever its status and however many there are. bd's own defaults hide
 * closed issues (`--id` included) and stop at 50 rows, so a read that leaves
 * them standing loses a finished task's thread and a long channel's tail.
 * A read that names a status keeps its own; `open` asks for bd's default
 * view (nothing closed) on purpose.
 */
export function wholeList(
  args: readonly string[],
  options?: { open?: boolean },
): string[] {
  if (args[0] !== "list") return [...args];
  let hasStatusOrAll = options?.open === true;
  let hasLimit = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (
      !hasStatusOrAll &&
      (arg === "--all" ||
        arg === "--status" ||
        arg === "-s" ||
        arg.startsWith("--all=") ||
        arg.startsWith("--status=") ||
        arg.startsWith("-s="))
    ) {
      hasStatusOrAll = true;
    }
    if (
      !hasLimit &&
      (arg === "--limit" ||
        arg === "-n" ||
        arg.startsWith("--limit=") ||
        arg.startsWith("-n="))
    ) {
      hasLimit = true;
    }
    if (hasStatusOrAll && hasLimit) break;
  }
  const out = [...args];
  if (!hasStatusOrAll) out.push("--all");
  if (!hasLimit) out.push("--limit", "0");
  return out;
}

/**
 * Render one batch operation into a grammar line. Caller-shape errors
 * (empty ids, a fieldless update) throw TypeError before bd runs.
 */
export function renderBatchLine(op: BdBatchOp): string {
  switch (op.op) {
    case "close": {
      const id = requireId(op.id, "close");
      const reason =
        op.reason === undefined ? "" : ` ${renderToken(op.reason)}`;
      return `close ${renderToken(id)}${reason}`;
    }
    case "update": {
      const id = requireId(op.id, "update");
      const parts: string[] = [];
      if (op.fields.status !== undefined) {
        parts.push(`status=${renderToken(op.fields.status)}`);
      }
      if (op.fields.priority !== undefined) {
        parts.push(`priority=${op.fields.priority}`);
      }
      if (op.fields.title !== undefined) {
        parts.push(`title=${renderToken(op.fields.title)}`);
      }
      if (op.fields.assignee !== undefined) {
        parts.push(`assignee=${renderToken(op.fields.assignee)}`);
      }
      if (op.fields.force !== undefined) {
        parts.push(`force=${op.fields.force}`);
      }
      if (parts.length === 0) {
        throw new TypeError("batch update requires at least one field");
      }
      return `update ${renderToken(id)} ${parts.join(" ")}`;
    }
    case "create":
      return `create ${renderToken(op.type)} ${op.priority} ${renderToken(op.title)}`;
    case "dep-add": {
      const from = requireId(op.from, "dep-add");
      const to = requireId(op.to, "dep-add");
      const type = op.type === undefined ? "" : ` ${renderToken(op.type)}`;
      return `dep add ${renderToken(from)} ${renderToken(to)}${type}`;
    }
    case "dep-remove": {
      const from = requireId(op.from, "dep-remove");
      const to = requireId(op.to, "dep-remove");
      return `dep remove ${renderToken(from)} ${renderToken(to)}`;
    }
  }
}

/**
 * Detect journal truncation from the gapless-sequence contract: bd's
 * journal seqs are gapless, so a first returned seq greater than
 * `since + 1` means records below the retention floor were dropped.
 * Returns the floor (the lowest retained seq, as bd's own truncation answer
 * reports it) and head (the newest seq present), or null when the page is
 * contiguous. A reader resumes from `floor - 1`.
 */
export function truncationFromGap(
  since: number,
  records: ReadonlyArray<{ seq: number }>,
): { floor: number; head: number } | null {
  if (records.length === 0) return null;
  let floor = records[0]!.seq;
  let head = floor;
  for (let i = 1; i < records.length; i += 1) {
    const seq = records[i]!.seq;
    if (seq < floor) floor = seq;
    if (seq > head) head = seq;
  }
  return floor > since + 1 ? { floor, head } : null;
}

/** Parse an opaque event cursor string into bd's numeric --since. */
export function parseEventCursor(cursor: string, command: string): number {
  const value = Number(cursor);
  if (cursor.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new BdTransportError({
      command,
      message: `invalid events cursor ${JSON.stringify(cursor)}: expected a non-negative integer string`,
    });
  }
  return value;
}

/** Parse the journal's bare NDJSON records, skipping human note lines. */
export function parseJournalRecords(
  command: string,
  raw: string,
): BdJournalRecord[] {
  const records: BdJournalRecord[] = [];
  // Records carry whole issues: name a bad one by its place, not its text.
  const where = (): string => {
    const last = records.at(-1);
    return last === undefined ? "the first read" : `after seq ${last.seq}`;
  };
  let sorted = true;
  let prevSeq = -Infinity;
  let start = 0;
  const len = raw.length;
  while (start <= len) {
    const nl = raw.indexOf("\n", start);
    const end = nl === -1 ? len : nl;
    const text = raw.slice(start, end).trim();
    if (text !== "" && text.charCodeAt(0) === 123) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw corrupt(
          command,
          command,
          `unparseable journal record (${where()})`,
        );
      }
      const row = asRecord(parsed);
      if (!row) {
        throw corrupt(
          command,
          command,
          `unparseable journal record (${where()})`,
        );
      }
      const seq = typeof row.seq === "number" ? row.seq : null;
      const ts = typeof row.ts === "string" ? row.ts : null;
      const op = typeof row.op === "string" ? row.op : null;
      const issueId = typeof row.issue_id === "string" ? row.issue_id : null;
      const actor = typeof row.actor === "string" ? row.actor : "";
      if (seq === null || ts === null || op === null || issueId === null) {
        throw corrupt(
          command,
          command,
          `journal record missing seq/ts/op/issue_id (${where()})`,
        );
      }
      if (seq < prevSeq) sorted = false;
      prevSeq = seq;
      records.push({
        seq,
        ts,
        op,
        issueId,
        actor,
        // The issue snapshot bd attaches, kept as it came (an object today, a
        // JSON string tolerated): rows carry their own label state, which is
        // what replayed event walks classify from.
        issue: row.issue ?? null,
      });
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  if (!sorted) records.sort((a, b) => a.seq - b.seq);
  return records;
}

/** Verbs that append a record to the events journal when journaling is active. */
const JOURNALED_WRITE_VERBS = new Set([
  "create",
  "update",
  "close",
  "reopen",
  "delete",
  "comment",
  "unclaim",
  "batch",
]);

export function isJournaledWrite(
  args: readonly string[],
  options: {
    extraEnv?: Readonly<Record<string, string>>;
    omitEnv?: readonly string[];
  },
  defaultJournal: boolean,
): boolean {
  if (options.omitEnv?.includes("BD_EVENTS_JOURNAL")) return false;
  if (!defaultJournal && options.extraEnv?.BD_EVENTS_JOURNAL !== "1") {
    return false;
  }
  const [verb, sub] = args;
  if (verb === undefined) return false;
  if (JOURNALED_WRITE_VERBS.has(verb)) return true;
  if (verb === "dep" && (sub === "add" || sub === "remove")) return true;
  if (verb === "label" && (sub === "add" || sub === "remove")) return true;
  return false;
}
