/**
 * Reconciliation: the writer mode for a tracker this backend doesn't write
 * alone. In single-writer mode (the default) the event feed is the events
 * journal, so a change made around the backend — a direct `bd`/`br`
 * command, another tool, a `git pull` of another replica's work — never
 * reaches it. With `writers: "reconcile"`, this loop finds those changes
 * and carries them into the feed.
 *
 * How it tells the backend's writes from everyone else's:
 *   - the first pass takes its baseline only after the poller has read the
 *     journal: the poller's first read starts at the journal's head and
 *     hands none of the rows below it on, so a write of the backend's own
 *     made between an earlier baseline and that read would never be
 *     explained;
 *   - every `intervalMs` it lists the tracker (one read) and takes a
 *     fingerprint of each board message: its text, title, status,
 *     assignee, labels, and metadata, nothing that only times it;
 *   - the poller hands it every journal row the backend's own writes made,
 *     with the issue as that write left it; a message whose fingerprint
 *     matches a journaled one is explained, and becomes the new baseline;
 *   - a message that differs from both is changed out of band — once the
 *     difference has stood for two passes, a second at least, and the poller
 *     has read the journal since, so a write of the backend's own is never
 *     mistaken for one, however far behind the poller was.
 *
 * What it does about one: a journaled write of its own to the message —
 * the `<ns>.rc` metadata key, `{op, n}` — whose journal row carries the
 * message exactly as it now stands. The poller reads that row like any
 * other: an edit, a delete, a reaction, or a label change comes out as its
 * event; a message the feed has never seen (`op: "created"`) as
 * `message.posted`, after which the stamp is cleared so no later row says
 * it again. Nothing is written to a message whose change the backend made.
 *
 * Limits, stated: a message deleted outright (not tombstoned) leaves
 * nothing to stamp, and is dropped from the baseline silently; and a
 * change the backend and someone else both made to one message between two
 * passes reads as the backend's.
 */
import { randomUUID } from "node:crypto";
import type { BdResult } from "../bd/transport.ts";
import type { MetadataCodec } from "../model/types.ts";
import type { EventPoller } from "./poller.ts";

export interface ReconcilerDeps {
  /** The store's runner: `actor` names who writes, as every route's write does. */
  run: (args: string[], actor?: string) => Promise<BdResult>;
  /** A read that is never journaled. */
  read: (args: string[]) => Promise<BdResult>;
  codec: MetadataCodec;
  poller: Pick<EventPoller, "onRecord" | "tick" | "failing">;
  systemActor: string;
  /** How often it looks, in ms. */
  intervalMs?: number;
}

export interface Reconciler {
  start(): void;
  stop(): void;
  /** One pass, now: what the timer runs. Answers how many changes it carried into the feed. */
  tick(): Promise<number>;
}

const DEFAULT_INTERVAL_MS = 5_000;
/**
 * How long a difference must stand, however short the interval: the br
 * engine journals a write just after making it, so for a moment the tracker
 * holds a write of the backend's own that no journal explains.
 */
const SETTLE_MS = 1_000;
/** How many of one message's journaled states are kept between passes. */
const JOURNALED_MAX = 64;

type Row = Record<string, unknown>;

function asRecord(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function stableStringArray(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return "[]";
  if (raw.length === 1) {
    return typeof raw[0] === "string" ? `[${JSON.stringify(raw[0])}]` : "[]";
  }
  const labels: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const one = raw[i];
    if (typeof one === "string") labels.push(one);
  }
  if (labels.length === 0) return "[]";
  if (labels.length === 1) return `[${JSON.stringify(labels[0]!)}]`;
  labels.sort();
  let out = `[${JSON.stringify(labels[0]!)}`;
  for (let i = 1; i < labels.length; i += 1) {
    out += `,${JSON.stringify(labels[i]!)}`;
  }
  return `${out}]`;
}

/** JSON with object keys sorted, so equal values print equal. */
function stable(value: unknown, omitKey?: string): string {
  if (value === null || value === undefined) return "null";
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.length === 1) return `[${stable(value[0])}]`;
    let out = `[${stable(value[0])}`;
    for (let i = 1; i < value.length; i += 1) {
      out += `,${stable(value[i])}`;
    }
    return `${out}]`;
  }
  const record = asRecord(value);
  if (record !== null) {
    const keys = Object.keys(record);
    if (keys.length === 0) return "{}";
    if (keys.length === 1) {
      const only = keys[0]!;
      return only === omitKey
        ? "{}"
        : `{${JSON.stringify(only)}:${stable(record[only])}}`;
    }
    keys.sort();
    let out = "{";
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (key === omitKey) continue;
      if (!first) out += ",";
      first = false;
      out += `${JSON.stringify(key)}:${stable(record[key])}`;
    }
    return `${out}}`;
  }
  return JSON.stringify(value);
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const ns = deps.codec.namespace;
  const roleKey = `${ns}.role`;
  const stampKey = `${ns}.rc`;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  /** id → the fingerprint the feed already accounts for. */
  const baseline = new Map<string, string>();
  /** id → the fingerprints of the backend's journaled writes to it since the baseline, oldest first. */
  const journaled = new Map<string, string[]>();
  /** id → an unexplained fingerprint and when it was first seen, waiting to stand. */
  const pending = new Map<string, { print: string; since: number }>();
  let primed = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let unsubscribe: (() => void) | null = null;

  /** A message's board-visible state, or null for an issue that isn't one. */
  const fingerprint = (issue: unknown): string | null => {
    const row = asRecord(issue);
    if (row === null) return null;
    const metadata = asRecord(row.metadata);
    if (metadata === null || metadata[roleKey] !== "message") return null;
    return (
      `{"assignee":${JSON.stringify(typeof row.assignee === "string" ? row.assignee : "")}` +
      `,"description":${JSON.stringify(typeof row.description === "string" ? row.description : "")}` +
      `,"labels":${stableStringArray(row.labels)}` +
      `,"metadata":${stable(metadata, stampKey)}` +
      `,"status":${JSON.stringify(typeof row.status === "string" ? row.status : "")}` +
      `,"title":${JSON.stringify(typeof row.title === "string" ? row.title : "")}}`
    );
  };

  const listed = async (): Promise<Row[]> => {
    const result = await deps.read([
      "list",
      "--all",
      "--limit",
      "0",
      "--has-metadata-key",
      roleKey,
      "--json",
    ]);
    const data = result.data;
    if (!Array.isArray(data)) return [];
    const rows: Row[] = [];
    for (let i = 0; i < data.length; i += 1) {
      const row = asRecord(data[i]);
      if (row !== null) rows.push(row);
    }
    return rows;
  };

  const stamp = async (
    id: string,
    op: "created" | "changed",
    author: string | undefined,
  ): Promise<void> => {
    const marker = { op, n: randomUUID().slice(0, 8) };
    await deps.run(
      [
        "update",
        id,
        "--metadata",
        JSON.stringify({ [stampKey]: marker }),
        "--json",
      ],
      author ?? deps.systemActor,
    );
  };

  /** Clears a `created` stamp: the posted row is written, and no later row may say it again. */
  const unstamp = async (id: string): Promise<void> => {
    await deps.run(
      ["update", id, "--unset-metadata", stampKey, "--json"],
      deps.systemActor,
    );
  };

  /**
   * Whether the backend's own journal explains this state. The states before
   * it are dropped: one of them seen again later is someone else's revert.
   */
  const explained = (id: string, print: string): boolean => {
    const prints = journaled.get(id);
    if (prints === undefined) return false;
    const at = prints.lastIndexOf(print);
    if (at < 0) return false;
    if (at + 1 === prints.length) journaled.delete(id);
    else journaled.set(id, prints.slice(at + 1));
    return true;
  };

  async function pass(): Promise<number> {
    // The poller's first read hands on none of the rows it finds, so the
    // baseline is taken after it: a write the backend made in between would
    // differ from the baseline with no journal row to explain it.
    if (!primed) {
      await deps.poller.tick();
      if (deps.poller.failing) return 0;
    }
    const rows = await listed();
    const passNow = Date.now();
    const present = new Set<string>();
    /** The first refused write: the other messages are carried regardless. */
    let refused: { error: unknown } | null = null;
    const changes: { id: string; print: string; row: Row }[] = [];
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : null;
      const print = fingerprint(row);
      if (id === null || print === null) continue;
      present.add(id);
      // A `created` stamp still standing is one whose clearing never landed
      // (the process died between the two writes, or the second was refused).
      if (
        (!primed || baseline.has(id)) &&
        asRecord(asRecord(row.metadata)?.[stampKey])?.op === "created"
      ) {
        await unstamp(id).catch((error: unknown) => {
          refused ??= { error };
        });
      }
      if (!primed) {
        baseline.set(id, print);
        continue;
      }
      // Asked first: a journaled state is spent even when it is the baseline.
      if (explained(id, print) || baseline.get(id) === print) {
        baseline.set(id, print);
        pending.delete(id);
        continue;
      }
      const waiting = pending.get(id);
      if (waiting?.print !== print) {
        pending.set(id, { print, since: passNow });
        continue;
      }
      if (passNow - waiting.since < SETTLE_MS) continue;
      changes.push({ id, print, row });
    }
    let carried = 0;
    // The list above may hold a write whose row the poller has yet to read.
    if (changes.length > 0) await deps.poller.tick();
    // A journal that can't be read explains nothing: the changes wait.
    if (deps.poller.failing) changes.length = 0;
    for (const { id, print, row } of changes) {
      if (explained(id, print)) {
        baseline.set(id, print);
        pending.delete(id);
        continue;
      }
      const op = baseline.has(id) ? "changed" : "created";
      try {
        await stamp(
          id,
          op,
          op === "created" && typeof row.created_by === "string"
            ? row.created_by
            : undefined,
        );
        // Said once the stamp landed: a refused clearing below is retried by
        // the next pass, and must not say the message was posted again.
        baseline.set(id, print);
        pending.delete(id);
        carried += 1;
        if (op === "created") await unstamp(id);
      } catch (error) {
        refused ??= { error };
      }
    }
    for (const id of baseline.keys()) {
      if (!present.has(id)) {
        baseline.delete(id);
        journaled.delete(id);
        pending.delete(id);
      }
    }
    primed = true;
    if (refused !== null) throw (refused as { error: unknown }).error;
    return carried;
  }

  const tick = (): Promise<number> => {
    running ??= pass().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    start(): void {
      if (timer !== null) return;
      unsubscribe = deps.poller.onRecord((signal) => {
        const print = fingerprint(signal.issue);
        if (print === null) return;
        let prints = journaled.get(signal.issueId);
        if (prints === undefined) {
          prints = [print];
          journaled.set(signal.issueId, prints);
        } else {
          prints.push(print);
          if (prints.length > JOURNALED_MAX) {
            prints.splice(0, prints.length - JOURNALED_MAX);
          }
        }
      });
      timer = setInterval(() => {
        tick().catch(() => undefined);
      }, intervalMs);
      timer.unref();
      // The baseline is taken now: a change made before it reads as history.
      tick().catch(() => undefined);
    },
    stop(): void {
      if (timer !== null) clearInterval(timer);
      timer = null;
      unsubscribe?.();
      unsubscribe = null;
    },
    tick,
  };
}
