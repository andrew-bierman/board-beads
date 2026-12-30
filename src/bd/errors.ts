/**
 * Typed errors for bd's exit contract. Every failed bd invocation — and
 * every unparseable success — classifies into one of these classes, so
 * callers branch on types instead of parsing bd's text.
 *
 * bd 1.3.4's contract, as observed:
 *   - exit 13: a guarded compare-and-set whose guard no longer holds. This
 *     is the guarded arm of a claim race; {@link BdLostGuardError} and
 *     {@link BdClaimRaceError} share the {@link BdLostRaceError} base so
 *     callers treat both arms uniformly.
 *   - exit 14: the workspace is frozen for migration; writes must retry
 *     later. The backoff cadence is the caller's decision.
 *   - exit 1 with "already claimed by" in the body: a plain claim race.
 *   - exit 1 on an `unclaim --if-assignee`: its guard failed; bd uses exit 13
 *     only for update's guards.
 *   - exit 1 on a heartbeat: bd distinguishes heartbeat loss ONLY by
 *     message text (the exit code is a plain 1), so the loss texts are
 *     matched here.
 *   - exit 1 with an {"events_journal_truncated"} envelope: the events
 *     checkpoint is below the retained window.
 *   - anything else: a transport error.
 */

/** Shared fields every bd error carries about the invocation that failed. */
export interface BdErrorFields {
  /** The command line that was attempted, e.g. "bd update bd-1 --claim". */
  command: string;
  /** bd's exit code; null when bd never exited cleanly (signal, timeout, spawn failure). */
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  message: string;
}

/** Base class for every typed bd failure. */
export class BdError extends Error {
  /** The command line that was attempted. */
  readonly command: string;
  /** bd's exit code; null when bd never exited on its own. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(fields: BdErrorFields) {
    super(fields.message);
    this.name = new.target.name;
    this.command = fields.command;
    this.exitCode = fields.exitCode ?? null;
    this.stdout = fields.stdout ?? "";
    this.stderr = fields.stderr ?? "";
  }
}

/**
 * Base class for both arms of a lost claim: the guarded compare-and-set
 * (exit 13) and the plain race (exit 1, "already claimed by"). Catch this
 * to treat the two uniformly.
 */
export class BdLostRaceError extends BdError {}

/**
 * The guarded arm of a claim race: the guard precondition no longer holds.
 * Exit 13 on an update, a plain exit 1 on an unclaim.
 */
export class BdLostGuardError extends BdLostRaceError {}

/** The plain arm of a claim race: exit 1 with bd's "already claimed by" body. */
export class BdClaimRaceError extends BdLostRaceError {}

/**
 * The workspace is frozen for migration: exit 14. Writes must retry later;
 * the backoff cadence is the caller's decision.
 */
export class BdFrozenError extends BdError {
  /** Always true; present so callers can branch without instanceof chains. */
  readonly retryable = true as const;
}

/**
 * Heartbeat loss: the caller no longer holds the claim. bd reports this as
 * a plain exit 1 and distinguishes it only by message text.
 */
export class BdNotHolderError extends BdError {}

/**
 * bd died by signal (crash, external kill). Distinct from a timeout: our
 * own bound kills bd deliberately and surfaces a transport error instead.
 */
export class BdCrashError extends BdError {
  /** The signal that killed the process, when known. */
  readonly signal: string | null;

  constructor(fields: BdErrorFields & { signal: string | null }) {
    super(fields);
    this.signal = fields.signal;
  }
}

/**
 * bd exited successfully but its output is unparseable as the shape the
 * call requires. Guards against bd version drift ahead of any decode.
 */
export class BdCorruptOutputError extends BdError {}

/**
 * The events journal checkpoint is below the retained window: records
 * under the floor were pruned. The consumer must re-baseline.
 */
export class BdJournalTruncatedError extends BdError {
  /** The lowest retained sequence; records below it are gone. */
  readonly floor: number;
  /** The highest sequence bd knows of, when it reported one. */
  readonly head: number | null;

  constructor(fields: BdErrorFields & { floor: number; head: number | null }) {
    super(fields);
    this.floor = fields.floor;
    this.head = fields.head;
  }
}

/** Everything else bd can fail with: unknown exits, spawn failures, timeouts. */
export class BdTransportError extends BdError {}

/** The engine's binary could not be started: absent, or not executable. */
export class BdSpawnError extends BdTransportError {
  /** Which CLI was meant to run. */
  readonly engine: "bd" | "br";

  constructor(fields: BdErrorFields & { engine: "bd" | "br" }) {
    super(fields);
    this.engine = fields.engine;
  }
}

/**
 * The invocation could not be made because of what it carried: a NUL byte,
 * or an argument past the kernel's size limit. No process ran and nothing
 * was written, and sending the same input again fails the same way.
 */
export class BdArgumentError extends BdTransportError {}

/** Narrow an unknown value to a plain object record, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

const LABEL_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ERROR_LINE_RE = /^error\b/i;
const WARNING_PREFIX_RE = /^(warning|fix|or):/i;

/**
 * Extract the payload from bd's {"data": ..., "schema_version": ...} JSON
 * envelope, tolerating non-envelope bytes: non-JSON output and JSON without
 * a "data" key pass through untouched as `data: undefined` / the parsed
 * value itself.
 */
export function unwrapEnvelope(raw: string): {
  data: unknown;
  raw: string;
  envelope: boolean;
} {
  const len = raw.length;
  let start = 0;
  let hasNonJsonWhitespace = false;
  while (start < len) {
    const code = raw.charCodeAt(start);
    if (code === 32 || code === 10 || code === 13 || code === 9) {
      start += 1;
      continue;
    }
    if (code < 0x80) break;
    if (raw[start]!.trim() === "") {
      hasNonJsonWhitespace = true;
      start += 1;
      continue;
    }
    break;
  }
  if (start >= len) return { data: undefined, raw, envelope: false };
  const first = raw.charCodeAt(start);
  if (first !== 123 && first !== 91) {
    return { data: undefined, raw, envelope: false };
  }
  if (
    !hasNonJsonWhitespace &&
    raw.charCodeAt(len - 1) >= 0x80 &&
    raw[len - 1]!.trim() === ""
  ) {
    hasNonJsonWhitespace = true;
  }
  let parsed: unknown;
  try {
    // JSON.parse natively skips ASCII JSON whitespace without copying multi-MB payloads.
    parsed = JSON.parse(hasNonJsonWhitespace ? raw.trim() : raw);
  } catch {
    return { data: undefined, raw, envelope: false };
  }
  const record = asRecord(parsed);
  if (record && record.data !== undefined) {
    return { data: record.data, raw, envelope: true };
  }
  return { data: parsed, raw, envelope: false };
}

/** Verbs whose second word is part of the command's name. */
const VERB_GROUPS: ReadonlySet<string> = new Set([
  "config",
  "dep",
  "events",
  "label",
]);

/**
 * An invocation's name for error messages: the verb and the issue it names,
 * never the values it carries. Messages reach callers and are matched for
 * hints, so a post's text or a metadata blob must not be in them; the whole
 * argv stays on the error's `command`.
 */
export function commandLabel(args: readonly string[]): string {
  const words = args.slice(0, VERB_GROUPS.has(args[0] ?? "") ? 2 : 1);
  const target = args[words.length];
  if (
    words[0] !== "create" &&
    target !== undefined &&
    LABEL_TARGET_RE.test(target)
  ) {
    words.push(target);
  }
  return ["bd", ...words].join(" ");
}

/**
 * What bd said went wrong, in one line: the error its JSON answer carries,
 * else its first line that isn't an operator warning (bd prints those ahead
 * of the failure).
 */
function failureText(
  stdout: string,
  stderr: string,
  envelopeData: unknown,
): string {
  const error = asRecord(envelopeData)?.error;
  if (typeof error === "string") return error;
  const nested = asRecord(error)?.message;
  if (typeof nested === "string") return nested;
  let fallback = "";
  for (const source of [stderr, stdout]) {
    if (source === "") continue;
    let start = 0;
    const len = source.length;
    while (start <= len) {
      const nl = source.indexOf("\n", start);
      const end = nl === -1 ? len : nl;
      const line = source.slice(start, end).trim();
      if (line !== "") {
        if (ERROR_LINE_RE.test(line)) return line;
        if (fallback === "" && !WARNING_PREFIX_RE.test(line)) {
          fallback = line;
        }
      }
      if (nl === -1) break;
      start = nl + 1;
    }
  }
  return fallback;
}

/**
 * Detect the structured truncation reply bd sends on a failed events read:
 * exit 1 whose stdout envelope carries code "events_journal_truncated" and
 * the retained window.
 */
function truncationEnvelope(envelopeData: unknown): {
  floor: number;
  head: number | null;
} | null {
  const record = asRecord(envelopeData);
  if (!record || record.code !== "events_journal_truncated") return null;
  if (typeof record.floor !== "number") return null;
  return {
    floor: record.floor,
    head: typeof record.head === "number" ? record.head : null,
  };
}

/**
 * The heartbeat-loss sentences (there is no exit code for them): bd's two,
 * and the br engine's. Whole phrases, because bd puts the issue id in every
 * heartbeat failure and an id like `release-1` is not a lost lease.
 */
const HEARTBEAT_LOSS_PATTERN =
  /issue already claimed|issue not claimable|claim is no longer held/i;

/** bd's refusals of a claim or unclaim another actor's hold defeats. */
const CLAIM_RACE_PATTERN =
  /already claimed by|issue already claimed: already assigned to|issue claimed by a different actor/;
/** `unclaim --if-assignee` whose guard failed: a plain exit 1, unlike update's 13. */
const UNCLAIM_GUARD_PATTERN = /assignee mismatch: /;

/**
 * Classify one failed bd invocation into a typed error. `args` is the argv
 * bd was invoked with (the verb drives the heartbeat-loss arm); `code`,
 * `stdout`, and `stderr` are the child's outcome. Never throws.
 */
export function classifyBdExit(
  args: readonly string[],
  code: number,
  stdout: string,
  stderr: string,
): BdError {
  const verb = args[0] ?? "";
  const command = ["bd", ...args].join(" ");
  const label = commandLabel(args);
  if (code === 13) {
    return new BdLostGuardError({
      command,
      exitCode: code,
      stdout,
      stderr,
      message: `${label}: guard precondition no longer held (exit 13)`,
    });
  }
  const envelopeData = unwrapEnvelope(stdout).data;
  const said = failureText(stdout, stderr, envelopeData);
  if (code === 14) {
    return new BdFrozenError({
      command,
      exitCode: code,
      stdout,
      stderr,
      message: `${label}: workspace is frozen for migration; retry later (exit 14): ${said}`,
    });
  }
  if (code === 1) {
    const truncated = truncationEnvelope(envelopeData);
    if (truncated) {
      return new BdJournalTruncatedError({
        command,
        exitCode: code,
        stdout,
        stderr,
        floor: truncated.floor,
        head: truncated.head,
        message: `${label}: events journal truncated: checkpoint is below the retained window (floor ${truncated.floor})`,
      });
    }
    const body = `${stdout}\n${stderr}`;
    if (verb === "unclaim" && UNCLAIM_GUARD_PATTERN.test(body)) {
      return new BdLostGuardError({
        command,
        exitCode: code,
        stdout,
        stderr,
        message: `${label}: guard precondition no longer held: ${said}`,
      });
    }
    if (verb !== "heartbeat" && CLAIM_RACE_PATTERN.test(body)) {
      return new BdClaimRaceError({
        command,
        exitCode: code,
        stdout,
        stderr,
        message: `${label}: claim lost to another actor: ${said}`,
      });
    }
    if (verb === "heartbeat" && HEARTBEAT_LOSS_PATTERN.test(body)) {
      return new BdNotHolderError({
        command,
        exitCode: code,
        stdout,
        stderr,
        message: `${label}: the claim is no longer ours: ${said}`,
      });
    }
  }
  return new BdTransportError({
    command,
    exitCode: code,
    stdout,
    stderr,
    message: `${label} failed with exit code ${code}: ${said}`,
  });
}
