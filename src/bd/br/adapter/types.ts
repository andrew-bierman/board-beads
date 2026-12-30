import type { JournalCache } from "../journal.ts";

/** One finished child process, as the transport classifies it. */
export type BrOutcome =
  | { kind: "exit"; code: number; stdout: string; stderr: string }
  | { kind: "signal"; signal: string; stdout: string; stderr: string }
  | { kind: "timeout"; stdout: string; stderr: string }
  | { kind: "spawn-error"; error: Error; stdout: string; stderr: string };

/** Runs br once with these args (never throws: every failure is an outcome). */
export type BrExec = (args: readonly string[]) => Promise<BrOutcome>;

export interface BrEngineContext {
  /** The tracker directory: where the journal lives. */
  dir: string;
  /** Who writes: bd's BEADS_ACTOR, br's `--actor`. */
  actor: string;
  /** Whether this invocation journals its writes (bd's BD_EVENTS_JOURNAL=1). */
  journal: boolean;
  exec: BrExec;
  /** A long-lived reader's journal cache, so a tail parses only new bytes. */
  journalCache?: JournalCache;
}

/** The lease bd grants a claim (measured on bd 1.3.4); br has none of its own. */
export const BR_LEASE_MS = 300_000;

/** What the engine keeps in a br issue's `design` field. */
export interface Envelope {
  metadata: Record<string, unknown> | null;
  lease: {
    heartbeat_at: string;
    lease_expires_at: string;
    started_at: string;
  } | null;
  /** The design text the issue had before the engine wrote to it. */
  text: string | null;
  /** Labels too long for br's own (bd spelling), kept here instead. */
  labels: string[];
}

export type Row = Record<string, unknown>;

/** An issue read: the row, or the outcome to answer instead. */
export type Shown = { row: Row } | { missing: BrOutcome };

/** One parsed bd argv: its positionals, its flags (repeatable), its switches. */
export interface ParsedArgs {
  positional: string[];
  values: Map<string, string[]>;
  switches: Set<string>;
}

export const ok = (stdout: string): BrOutcome => ({
  kind: "exit",
  code: 0,
  stdout,
  stderr: "",
});

export const fail = (code: number, message: string): BrOutcome => ({
  kind: "exit",
  code,
  stdout: "",
  stderr: `Error: ${message}\n`,
});

/** bd's JSON envelope around a payload (BD_JSON_ENVELOPE=1). */
export const envelope = (data: unknown): string =>
  `${JSON.stringify({ data, schema_version: 1 })}\n`;

export function asRecord(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

export function isRow(value: unknown): value is Row {
  return asRecord(value) !== null;
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text.trim());
  } catch {
    return null;
  }
}

/** bd's timestamps for leases: to the second, UTC. */
export function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
