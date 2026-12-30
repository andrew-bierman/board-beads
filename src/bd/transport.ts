/**
 * The bd subprocess transport: the one module that owns every bd
 * invocation. Nothing else in the codebase spawns a process.
 *
 * Design (mirroring lambe's ShellTransport):
 *   - one subprocess per call, cwd'd at the tracker, bounded by a per-call
 *     timeout that kills the whole process group (bd spawns children);
 *   - every call carries BD_JSON_ENVELOPE=1 and BEADS_ACTOR;
 *   - every failure path becomes a typed error from ./errors.ts, never a
 *     raw crash; signal deaths are their own typed crash;
 *   - issue ids and event cursors flow as opaque strings;
 *   - the events journal contract (tail, truncation, disabled) lives here;
 *   - this module is the single writer: batch writes go through
 *     `bd batch -f` with a grammar restricted to close|update|create|
 *     dep add|dep remove — claims, heartbeats, and guarded updates are
 *     single-op by construction.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  corrupt,
  decodeBatchResult,
  decodeComment,
  decodeIssue,
  formatCommand,
  isJournaledWrite,
  parseEventCursor,
  parseJournalRecords,
  renderBatchLine,
  truncationFromGap,
  type BdBatchFields,
  type BdBatchOp,
  type BdBatchOpResult,
  type BdBatchResult,
  type BdComment,
  type BdEventsPage,
  type BdIssue,
  type BdJournalRecord,
  type BdResult,
  type BdUpdateFields,
  type ExecOutcome,
} from "./codec.ts";
import {
  BdArgumentError,
  BdCrashError,
  BdError,
  BdJournalTruncatedError,
  BdSpawnError,
  BdTransportError,
  classifyBdExit,
  commandLabel,
  unwrapEnvelope,
} from "./errors.ts";
import { parseBdVersion, type BdVersion } from "./version.ts";
import { BrEngine, type BrExec } from "./br/adapter.ts";
import {
  createJournalCache,
  onJournalAppend,
  type JournalCache,
} from "./br/journal.ts";
import { resolveEngine, type Engine, type EngineChoice } from "./engine.ts";

export {
  renderBatchLine,
  truncationFromGap,
  wholeList,
  type BdBatchFields,
  type BdBatchOp,
  type BdBatchOpResult,
  type BdBatchResult,
  type BdComment,
  type BdEventsPage,
  type BdIssue,
  type BdJournalRecord,
  type BdResult,
  type BdUpdateFields,
  type ExecOutcome,
} from "./codec.ts";

/**
 * Default per-invocation bound. bd pays engine startup on every call, and
 * under a loaded box (the full suite runs fixture sets concurrently; at
 * load ~25 a single invocation runs tens of seconds) thirty seconds kills
 * legitimate work and its SIGTERM leaves a lock the next calls trip over.
 * Sixty bounds a truly hung bd without doing that.
 */
const DEFAULT_TIMEOUT_MS = 60_000;
/** How long a timed-out bd gets to exit gracefully (SIGTERM) before SIGKILL. */
const KILL_GRACE_MS = 1_000;
/**
 * How hard one invocation fights a Dolt lock refusal. Dolt serializes a
 * tracker behind a lock file and bd refuses outright rather than waiting,
 * so under several concurrent invocations on one tracker (the full suite
 * runs many fixture trackers at once) a call can lose that race several
 * times in a row. Each retry re-pays the engine start, which spaces the
 * attempts on its own; the backoff adds only the refusal path's short
 * hops. Six attempts rides out multi-second contention windows before the
 * failure classifies.
 */
const LOCK_ATTEMPTS = 6;
const LOCK_BACKOFF_MS = 250;
const LOCK_BACKOFF_MAX_MS = 2_000;
const DOLT_LOCK_RE = /database is locked by another dolt process/i;
/**
 * How long a "never recorded" probe answer stands before the next empty
 * tail asks again — long enough to keep a quiet journal's cadence reads
 * from paying a config spawn each, short enough that journaling switched
 * on under a running process is noticed on its next idle cycle.
 */
const JOURNAL_PROBE_TTL_MS = 10_000;

/** Options for constructing a transport. */
export interface BdTransportOptions {
  /** Tracker workspace directory (bd's cwd for every call). */
  dir: string;
  /** Stable identity stamped on every write via BEADS_ACTOR. */
  actor: string;
  /** The bd binary; defaults to "bd" on PATH. */
  bin?: string;
  /** The br binary, for the br engine; defaults to "br" on PATH. */
  brBin?: string;
  /**
   * Which CLI keeps the tracker: `bd` (Dolt), `br` (beads_rust, SQLite and
   * JSONL), or `auto` (the default) to read it off the tracker's own
   * `.beads/metadata.json` at the first call. Callers always speak bd's
   * argv; on br the engine in ./br/adapter.ts answers it.
   */
  engine?: EngineChoice;
  /** Per-invocation bound in ms; defaults to 60s. */
  timeoutMs?: number;
  /**
   * Carry BD_EVENTS_JOURNAL=1 on every invocation so mutations are
   * journaled even when the workspace default is off. The events reader
   * always sets it on its own reads regardless.
   */
  journal?: boolean;
}

function joinChunks(chunks: string[]): string {
  if (chunks.length === 0) return "";
  if (chunks.length === 1) return chunks[0]!;
  return chunks.join("");
}

/**
 * The transport. Construct one per actor identity; the single-writer
 * contract means callers construct exactly one writing transport.
 */
export class BdTransport {
  readonly #dir: string;
  readonly #beadsDir: string;
  readonly #actor: string;
  readonly #bin: string;
  readonly #brBin: string;
  readonly #engineChoice: EngineChoice;
  #engine: Engine | null = null;
  /** The br engine's journal reader cache, kept for this transport's life. */
  readonly #brJournal: JournalCache = createJournalCache();
  readonly #brExec: BrExec;
  #brEnginePlain: BrEngine | null = null;
  #brEngineJournal: BrEngine | null = null;
  readonly #timeoutMs: number;
  readonly #journal: boolean;
  /**
   * The journalEnabled probe answers, cached: once the journal has
   * recorded (a records page came through, or the probe said true) it can
   * never be "never enabled" again, so true is remembered for good; the
   * false answer rides a short TTL so the workspace can turn journaling on
   * under a running process and still be noticed. The cache exists because
   * every empty tail read would otherwise pay a second bd spawn — the
   * config read — and a quiet journal's tail is exactly what the poller
   * reads on its cadence, so an uncached probe doubles a live backend's
   * idle spawn pressure on the tracker's lock.
   */
  #journalEnabledTrue = false;
  #journalProbeNotBefore = 0;
  readonly #writeListeners = new Set<() => void>();
  #brJournalUnsub: (() => void) | null = null;

  /**
   * Subscribe to successful journaled writes on this tracker so in-process
   * pollers can wake without sleeping out a full cadence interval. On br, also
   * listens to the tracker's journal file appends from any in-process writer.
   */
  onWrite(listener: () => void): () => void {
    this.#writeListeners.add(listener);
    // Pure in-memory registration (no I/O, does not eagerly resolve engine):
    // on br, appendJournal notifies all in-process listeners for this tracker;
    // on bd, run() invokes #notifyWrite() directly after journaled writes.
    if (this.#brJournalUnsub === null) {
      this.#brJournalUnsub = onJournalAppend(this.#dir, () =>
        this.#notifyWrite(),
      );
    }
    return () => {
      this.#writeListeners.delete(listener);
      if (this.#writeListeners.size === 0 && this.#brJournalUnsub !== null) {
        this.#brJournalUnsub();
        this.#brJournalUnsub = null;
      }
    };
  }

  #notifyWrite(): void {
    const size = this.#writeListeners.size;
    if (size === 0) return;
    if (size === 1) {
      const only = this.#writeListeners.values().next().value;
      only?.();
      return;
    }
    for (const listener of [...this.#writeListeners]) listener();
  }

  constructor(options: BdTransportOptions) {
    if (options.dir === "") {
      throw new TypeError("BdTransport requires a tracker directory");
    }
    if (options.actor === "") {
      throw new TypeError("BdTransport requires an actor identity");
    }
    this.#dir = options.dir;
    this.#beadsDir = join(options.dir, ".beads");
    this.#actor = options.actor;
    this.#bin = options.bin ?? "bd";
    this.#brBin = options.brBin ?? "br";
    this.#engineChoice = options.engine ?? "auto";
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#journal = options.journal ?? false;
    this.#brExec = (brArgs) => this.#exec(brArgs, {}, [], this.#brBin);
  }

  /**
   * The engine this transport drives: fixed by the `engine` option, or read
   * off the tracker at the first call for `auto`.
   */
  get engine(): Engine {
    this.#engine ??= resolveEngine(this.#engineChoice, this.#dir);
    return this.#engine;
  }

  /**
   * Run one bd invocation through the envelope, timeout, and classification
   * machinery. This is the only place a bd process is ever spawned: escape
   * hatches (config reads, queries) route through here so they inherit the
   * typed error contract.
   *
   * Dolt serializes a tracker behind a lock file, and bd refuses outright
   * ("database is locked by another dolt process") rather than waiting its
   * turn — under several concurrent invocations on one tracker (the journal
   * consumer's tail beside a route's own write, say) an invocation can lose
   * that race. The refusal is bd failing to load the database at all, so no
   * op has run: a short bounded retry is safe for reads and writes alike.
   * Every other classification keeps its one-shot semantics.
   */
  async run(
    args: readonly string[],
    options: {
      extraEnv?: Readonly<Record<string, string>>;
      /** Environment keys to drop from the transport's own additions (e.g. BD_EVENTS_JOURNAL) so bd reads the workspace's own config. */
      omitEnv?: readonly string[];
    } = {},
  ): Promise<BdResult> {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i]!.includes("\0")) {
        throw new BdArgumentError({
          command: formatCommand(args),
          message: `${commandLabel(args)}: the input carries a NUL byte, which no command argument can hold`,
        });
      }
    }
    if (this.engine === "br") {
      return this.#classify(args, await this.#runBr(args, options));
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await this.#attempt(args, options);
        if (
          this.#writeListeners.size > 0 &&
          isJournaledWrite(args, options, this.#journal)
        ) {
          this.#notifyWrite();
        }
        return result;
      } catch (error) {
        const locked =
          error instanceof BdError &&
          // An exit bd chose, judged on its own words: a call we killed may
          // have written, whatever text it carried.
          error.exitCode !== null &&
          (DOLT_LOCK_RE.test(error.stderr) || DOLT_LOCK_RE.test(error.stdout));
        if (!locked || attempt >= LOCK_ATTEMPTS - 1) throw error;
        // Exponential hops with jitter, capped: the attempts also space
        // themselves by the engine start each one pays, so the jitter only
        // keeps a burst of concurrent callers from retrying in lockstep.
        const hop = Math.min(
          LOCK_BACKOFF_MAX_MS,
          LOCK_BACKOFF_MS * 2 ** attempt,
        );
        const jitter = Math.round(hop * (0.7 + 0.6 * Math.random()));
        await new Promise((resolve) => setTimeout(resolve, jitter));
      }
    }
  }

  /** One spawn-and-classify attempt, shared by the lock-retry loop. */
  async #attempt(
    args: readonly string[],
    options: {
      extraEnv?: Readonly<Record<string, string>>;
      omitEnv?: readonly string[];
    },
  ): Promise<BdResult> {
    const outcome = await this.#exec(
      args,
      options.extraEnv ?? {},
      options.omitEnv ?? [],
    );
    return this.#classify(args, outcome);
  }

  #getBrEngine(actor: string, journal: boolean): BrEngine {
    if (actor === this.#actor) {
      if (journal) {
        this.#brEngineJournal ??= new BrEngine({
          dir: this.#dir,
          actor: this.#actor,
          journal: true,
          journalCache: this.#brJournal,
          exec: this.#brExec,
        });
        return this.#brEngineJournal;
      }
      this.#brEnginePlain ??= new BrEngine({
        dir: this.#dir,
        actor: this.#actor,
        journal: false,
        journalCache: this.#brJournal,
        exec: this.#brExec,
      });
      return this.#brEnginePlain;
    }
    return new BrEngine({
      dir: this.#dir,
      actor,
      journal,
      journalCache: this.#brJournal,
      exec: this.#brExec,
    });
  }

  /**
   * One bd invocation answered by the br engine: the same journaling rule
   * as bd's (the transport's `journal` option or an explicit
   * BD_EVENTS_JOURNAL=1, unless the call drops it), and br spawned through
   * the same bounded, group-killed exec.
   */
  async #runBr(
    args: readonly string[],
    options: {
      extraEnv?: Readonly<Record<string, string>>;
      omitEnv?: readonly string[];
    },
  ): Promise<ExecOutcome> {
    const omitted = options.omitEnv;
    const journal =
      !(omitted !== undefined && omitted.includes("BD_EVENTS_JOURNAL")) &&
      (this.#journal || options.extraEnv?.BD_EVENTS_JOURNAL === "1");
    // A per-call BEADS_ACTOR names who writes, as it does for bd.
    const actor = options.extraEnv?.BEADS_ACTOR ?? this.#actor;
    const engine = this.#getBrEngine(actor, journal);
    try {
      return await engine.run(args);
    } catch (error) {
      // The engine's own files (its journal, its lock) failed under it.
      if (error instanceof BdError) throw error;
      throw new BdTransportError({
        command: formatCommand(args),
        message: `${commandLabel(args)}: the br engine failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** Turn one finished invocation into its result or its typed error. */
  #classify(args: readonly string[], outcome: ExecOutcome): BdResult {
    switch (outcome.kind) {
      case "spawn-error": {
        const command = formatCommand(args);
        const label = commandLabel(args);
        if ((outcome.error as NodeJS.ErrnoException).code === "E2BIG") {
          throw new BdArgumentError({
            command,
            message: `${label}: the input is larger than one command argument can hold`,
          });
        }
        if (!existsSync(this.#dir)) {
          // Spawning in a missing cwd is an ENOENT too: the binary is fine.
          throw new BdTransportError({
            command,
            message: `${label}: the tracker directory does not exist`,
          });
        }
        throw new BdSpawnError({
          command,
          engine: this.engine,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          message: `${label}: ${outcome.error.message}`,
        });
      }
      case "timeout":
        throw new BdTransportError({
          command: formatCommand(args),
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          message: `${commandLabel(args)} timed out after ${this.#timeoutMs}ms (sent SIGTERM, then SIGKILL to the process group)`,
        });
      case "signal":
        throw new BdCrashError({
          command: formatCommand(args),
          exitCode: null,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          signal: outcome.signal,
          message: `${commandLabel(args)} was killed by signal ${outcome.signal}`,
        });
      case "exit":
        if (outcome.code !== 0) {
          throw classifyBdExit(
            args,
            outcome.code,
            outcome.stdout,
            outcome.stderr,
          );
        }
    }
    const unwrapped = unwrapEnvelope(outcome.stdout);
    if (
      unwrapped.data === undefined &&
      (args[0] === "list" || args[0] === "show") &&
      args.includes("--json")
    ) {
      // Read as data this would be an empty tracker.
      throw corrupt(
        formatCommand(args),
        commandLabel(args),
        `expected JSON, got ${outcome.stdout.length} characters that don't parse`,
      );
    }
    return { data: unwrapped.data, raw: outcome.stdout };
  }

  /**
   * Live-probe bd's version: runs the cheap `bd --version`, parses the
   * banner, and classifies every failure path. Capability decisions at
   * bind compare the result with `compareBdVersions` — no hardcoded
   * capability tables live here.
   */
  async version(): Promise<BdVersion> {
    const command = this.engine === "br" ? "br --version" : "bd --version";
    const result = await this.run(["--version"]);
    const parsed = parseBdVersion(result.raw);
    if (!parsed) {
      throw corrupt(
        command,
        command,
        `unrecognizable version output: ${JSON.stringify(result.raw.trim().slice(0, 200))}`,
      );
    }
    return parsed;
  }

  /** Create an issue. */
  async create(input: {
    title: string;
    type?: string;
    priority?: number;
    description?: string;
  }): Promise<BdIssue> {
    const args: string[] = ["create", "--title", input.title, "--json"];
    if (input.type !== undefined) args.push("--type", input.type);
    if (input.priority !== undefined) {
      args.push("--priority", String(input.priority));
    }
    if (input.description !== undefined) {
      args.push("--description", input.description);
    }
    return decodeIssue(args, await this.run(args));
  }

  /** Read one issue (accepts bd's object or one-element array shapes). */
  async show(id: string): Promise<BdIssue> {
    const args = ["show", id, "--json"];
    return decodeIssue(args, await this.run(args));
  }

  /** Update one issue; see {@link BdUpdateFields} for the guarded forms. */
  async update(id: string, fields: BdUpdateFields): Promise<BdIssue> {
    if (id === "") throw new TypeError("update requires a non-empty issue id");
    const args = ["update", id, "--json"];
    if (fields.claim) args.push("--claim");
    if (fields.ifAssignee !== undefined) {
      args.push("--if-assignee", fields.ifAssignee);
    }
    if (fields.status !== undefined) args.push("--status", fields.status);
    if (fields.priority !== undefined) {
      args.push("--priority", String(fields.priority));
    }
    if (fields.title !== undefined) args.push("--title", fields.title);
    if (fields.assignee !== undefined) {
      args.push("--assignee", fields.assignee);
    }
    return decodeIssue(args, await this.run(args));
  }

  /** Claim an issue for this transport's actor. Losers get a claim race. */
  async claim(id: string): Promise<BdIssue> {
    return this.update(id, { claim: true });
  }

  /** Close an issue; the reason rides as bd's close reason. */
  async close(id: string, reason?: string): Promise<BdIssue> {
    if (id === "") throw new TypeError("close requires a non-empty issue id");
    const args = ["close", id, "--json"];
    if (reason !== undefined) args.push("--reason", reason);
    return decodeIssue(args, await this.run(args));
  }

  /** Add a comment to an issue. */
  async comment(id: string, text: string): Promise<BdComment> {
    if (id === "") throw new TypeError("comment requires a non-empty issue id");
    const args = ["comment", id, text, "--json"];
    return decodeComment(args, await this.run(args));
  }

  /** Refresh the lease on a held issue. Loss classifies as not-holder. */
  async heartbeat(id: string): Promise<void> {
    if (id === "") {
      throw new TypeError("heartbeat requires a non-empty issue id");
    }
    await this.run(["heartbeat", id, "--json"]);
  }

  /**
   * Apply batch operations in one `bd batch -f` transaction: one engine
   * start, one commit, rolled back entirely on any failing line. The op
   * union only admits bd's batch grammar. An empty list contacts nothing.
   * The temp file is written 0600 and removed even when bd fails.
   */
  async batch(
    ops: readonly BdBatchOp[],
    options: { extraEnv?: Readonly<Record<string, string>> } = {},
  ): Promise<BdBatchResult> {
    const command = "bd batch -f <file> --json";
    if (ops.length === 0) return { operations: 0, results: [] };
    const lines = ops.map((op) => renderBatchLine(op));
    const path = join(
      tmpdir(),
      `board-beads-batch-${process.pid}-${randomUUID()}.bd`,
    );
    writeFileSync(path, `${lines.join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      return decodeBatchResult(
        command,
        await this.run(["batch", "-f", path, "--json"], options),
      );
    } finally {
      rmSync(path, { force: true });
    }
  }

  /**
   * Read the events journal after an opaque string cursor (the last seen
   * seq; "0" to start). The read always runs under BD_EVENTS_JOURNAL=1.
   * Truncation arrives either as bd's structured envelope or from the
   * gapless-sequence contract; a never-enabled journal is a distinct
   * result, not an error.
   */
  async tailEvents(cursor: string): Promise<BdEventsPage> {
    const command = "bd events tail --since <seq> --json";
    const since = parseEventCursor(cursor, command);
    let result: BdResult;
    try {
      result = await this.run(
        ["events", "tail", "--since", String(since), "--json"],
        { extraEnv: { BD_EVENTS_JOURNAL: "1" } },
      );
    } catch (error) {
      if (error instanceof BdJournalTruncatedError) {
        return { kind: "truncated", floor: error.floor, head: error.head };
      }
      throw error;
    }
    const events = parseJournalRecords(command, result.raw);
    if (events.length === 0) {
      // An empty tail is ambiguous: caught up on an enabled journal, or
      // a journal that has never recorded. Ask bd which — unless the
      // answer is already known (see the field notes above).
      if (!this.#journalEnabledTrue) {
        if (Date.now() < this.#journalProbeNotBefore) {
          return { kind: "disabled" };
        }
        const enabled = await this.journalEnabled();
        if (!enabled) {
          this.#journalProbeNotBefore = Date.now() + JOURNAL_PROBE_TTL_MS;
          return { kind: "disabled" };
        }
        this.#journalEnabledTrue = true;
      }
      return { kind: "records", cursor, events };
    }
    // Rows exist, so the journal has recorded: the never-enabled answer is
    // off the table for the rest of this transport's life.
    this.#journalEnabledTrue = true;
    const gap = truncationFromGap(since, events);
    if (gap) return { kind: "truncated", floor: gap.floor, head: gap.head };
    const last = events.at(-1);
    return { kind: "records", cursor: String(last?.seq ?? since), events };
  }

  /** Whether bd reports the events journal enabled for this workspace. */
  async journalEnabled(): Promise<boolean> {
    // Read without the journal env override: bd echoes the override ("1")
    // instead of the config value when the env is set.
    const result = await this.run(["config", "get", "events-journal"], {
      omitEnv: ["BD_EVENTS_JOURNAL"],
    });
    return result.raw.trim() === "true";
  }

  /** Spawn one bd child, bounded and group-killed; never throws. */
  #exec(
    args: readonly string[],
    extraEnv: Readonly<Record<string, string>>,
    omitEnv: readonly string[],
    bin: string = this.#bin,
  ): Promise<ExecOutcome> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      BD_JSON_ENVELOPE: "1",
      BEADS_ACTOR: this.#actor,
      // Pin BEADS_DIR to this transport's tracker rather than deleting it:
      // an ambient BEADS_DIR would redirect to another tracker, and leaving it
      // unset lets bd walk up parent directories to an ancestor `.beads` when
      // `this.#dir/.beads` is missing or unreadable.
      BEADS_DIR: this.#beadsDir,
      ...(this.#journal ? { BD_EVENTS_JOURNAL: "1" } : {}),
      ...extraEnv,
    };
    // br's own overrides do the same for a br tracker.
    delete env.BEADS_DB;
    delete env.BD_DB;
    delete env.BD_DATABASE;
    delete env.BEADS_JSONL;
    for (const key of omitEnv) delete env[key];
    return new Promise((resolve) => {
      // Args always travel as argv — spawn never sees a shell, so no
      // argument's text is ever interpolated.
      // detached puts the child in its own process group so the timeout
      // kills bd's descendants (embedded dolt) too, not just bd's pid.
      const start = () =>
        spawn(bin, [...args], {
          cwd: this.#dir,
          env,
          stdio: ["ignore", "pipe", "pipe"] as const,
          detached: process.platform !== "win32",
        });
      let child: ReturnType<typeof start>;
      try {
        child = start();
      } catch (error) {
        // Some refusals (an oversized argument) throw instead of emitting.
        resolve({
          kind: "spawn-error",
          error: error instanceof Error ? error : new Error(String(error)),
          stdout: "",
          stderr: "",
        });
        return;
      }
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      let settled = false;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutChunks.push(chunk);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrChunks.push(chunk);
      });
      const finish = (outcome: ExecOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        resolve(outcome);
      };
      child.on("error", (error: Error) => {
        finish({
          kind: "spawn-error",
          error,
          stdout: joinChunks(stdoutChunks),
          stderr: joinChunks(stderrChunks),
        });
      });
      child.on("close", (code, signal) => {
        const stdout = joinChunks(stdoutChunks);
        const stderr = joinChunks(stderrChunks);
        if (timedOut) {
          finish({ kind: "timeout", stdout, stderr });
        } else if (code === null && signal !== null) {
          finish({ kind: "signal", signal, stdout, stderr });
        } else {
          finish({
            kind: "exit",
            code: code ?? -1,
            stdout,
            stderr,
          });
        }
      });
      timer = setTimeout(() => {
        timedOut = true;
        this.#killTree(child, "SIGTERM");
        killTimer = setTimeout(() => {
          this.#killTree(child, "SIGKILL");
          // A descendant that left the process group (its own session) can
          // outlive the kill and keep the pipes open, so "close" never
          // comes. Give up on the pipes rather than hang the caller forever.
          killTimer = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish({
              kind: "timeout",
              stdout: joinChunks(stdoutChunks),
              stderr: joinChunks(stderrChunks),
            });
          }, KILL_GRACE_MS);
        }, KILL_GRACE_MS);
      }, this.#timeoutMs);
    });
  }

  /** Signal the child's whole process group, falling back to the child. */
  #killTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid !== undefined && process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // The group is already gone; the child is exiting.
      }
    }
    child.kill(signal);
  }
}
