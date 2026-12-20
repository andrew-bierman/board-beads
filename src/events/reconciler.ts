/**
 * Reconciliation: the writer mode for a tracker this backend doesn't write
 * alone. In single-writer mode (the default) the event feed is the events
 * journal, so a change made around the backend — a direct `bd`/`br`
 * command, another tool, a `git pull` of another replica's work — never
 * reaches it. With `writers: "reconcile"`, this loop finds those changes
 * and carries them into the feed.
 *
 * How it tells the backend's writes from everyone else's:
 *   - every `intervalMs` it lists the tracker (one read) and takes a
 *     fingerprint of each board message: its text, title, status,
 *     assignee, labels, and metadata, nothing that only times it;
 *   - the poller hands it every journal row the backend's own writes made,
 *     with the issue as that write left it; a message whose fingerprint
 *     matches the last journaled one is explained, and becomes the new
 *     baseline;
 *   - a message that differs from both is changed out of band — once the
 *     difference has stood for two passes, so a write of the backend's own
 *     whose row the poller hasn't read yet is never mistaken for one.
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
  poller: Pick<EventPoller, "onRecord">;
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

type Row = Record<string, unknown>;

function asRecord(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

/** JSON with object keys sorted, so equal values print equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = asRecord(value);
  if (record !== null) {
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const ns = deps.codec.namespace;
  const stampKey = `${ns}.rc`;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  /** id → the fingerprint the feed already accounts for. */
  const baseline = new Map<string, string>();
  /** id → the fingerprint of the newest journaled write the backend made to it. */
  const journaled = new Map<string, string>();
  /** id → an unexplained fingerprint seen on the last pass, waiting for a second. */
  const pending = new Map<string, string>();
  let primed = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let unsubscribe: (() => void) | null = null;

  /** A message's board-visible state, or null for an issue that isn't one. */
  const fingerprint = (issue: unknown): string | null => {
    const row = asRecord(issue);
    if (row === null) return null;
    const metadata = { ...(asRecord(row.metadata) ?? {}) };
    if (metadata[`${ns}.role`] !== "message") return null;
    delete metadata[stampKey];
    const labels = Array.isArray(row.labels)
      ? row.labels
          .filter((one): one is string => typeof one === "string")
          .sort()
      : [];
    return stable({
      title: typeof row.title === "string" ? row.title : "",
      description: typeof row.description === "string" ? row.description : "",
      status: typeof row.status === "string" ? row.status : "",
      assignee: typeof row.assignee === "string" ? row.assignee : "",
      labels,
      metadata,
    });
  };

  const listed = async (): Promise<Row[]> => {
    const result = await deps.read([
      "list",
      "--all",
      "--limit",
      "0",
      "--has-metadata-key",
      `${ns}.role`,
      "--json",
    ]);
    const data = result.data;
    return (Array.isArray(data) ? data : [])
      .map(asRecord)
      .filter((row): row is Row => row !== null);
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
    if (op === "created") {
      // The posted row has been written; no later row may say it again.
      await deps.run(
        ["update", id, "--unset-metadata", stampKey, "--json"],
        deps.systemActor,
      );
    }
  };

  async function pass(): Promise<number> {
    const rows = await listed();
    const present = new Set<string>();
    let carried = 0;
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : null;
      const print = fingerprint(row);
      if (id === null || print === null) continue;
      present.add(id);
      if (!primed) {
        baseline.set(id, print);
        continue;
      }
      if (baseline.get(id) === print) {
        pending.delete(id);
        continue;
      }
      if (journaled.get(id) === print) {
        baseline.set(id, print);
        pending.delete(id);
        continue;
      }
      if (pending.get(id) !== print) {
        pending.set(id, print);
        continue;
      }
      const op = baseline.has(id) ? "changed" : "created";
      await stamp(
        id,
        op,
        op === "created" && typeof row.created_by === "string"
          ? row.created_by
          : undefined,
      );
      baseline.set(id, print);
      pending.delete(id);
      carried += 1;
    }
    for (const id of [...baseline.keys()]) {
      if (!present.has(id)) {
        baseline.delete(id);
        journaled.delete(id);
        pending.delete(id);
      }
    }
    primed = true;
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
        if (print !== null) journaled.set(signal.issueId, print);
      });
      timer = setInterval(() => {
        tick().catch(() => undefined);
      }, intervalMs);
      timer.unref();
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
