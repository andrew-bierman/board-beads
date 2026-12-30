import { HttpError } from "@vercel/board";
import type { JsonValue } from "../../model/types.ts";
import type { BoardStore } from "../../routes/threads.ts";

export type StateKind =
  | "registration"
  | "match"
  | "inbox"
  | "map"
  | "target"
  | "schema"
  | "reader_inbox"
  | "reader_follows"
  | "grant";

/** One persisted record: its kind, its key, and its payload. */
export interface StateRecord {
  kind: StateKind;
  key: string;
  data: Record<string, JsonValue>;
}

export type StateRows = Record<string, Record<string, JsonValue>>;

/** What a state document's metadata blob carries, at what version. */
export const STATE_VERSION: number = 1;
/** bd carries metadata as one argv element; past this many bytes a document can't be stored. */
export const STATE_BYTES_MAX: number = 56_000;
/** A document takes no new record past this, so the ones it has can grow in place. */
export const STATE_BYTES_FILL: number = 40_000;
/** How many unsettled matches one registrant may have waiting: past it, the oldest go. */
export const MATCHES_WAITING_MAX: number = 1_000;
/** Settled inbox events kept whole for debugging reads, and kept at all so a platform's retry lands once. */
export const INBOX_WHOLE_MAX: number = 200;
export const INBOX_SETTLED_MAX: number = 1_000;
/** How far past those bounds the inbox runs before it is trimmed, so an ack rarely writes twice. */
export const INBOX_SLACK: number = 50;

export interface StateDocument {
  issueId: string;
  records: StateRows;
  /** Records that don't decode, kept as they were read. */
  unreadable: Record<string, unknown>;
  /** Raw decoded metadata object, used lazily if an oversized doc needs its stored size checked. */
  rawMetadata: unknown;
}

/** Every healthy document of one kind, and whether a corrupt one sits beside them. */
export interface StateDocuments {
  documents: StateDocument[];
  /** The live records of them all; a key two documents hold is the first's. */
  records: StateRows;
  corrupt: boolean;
  /** True when two documents both hold the same live key (requires dedupe rewrite). */
  hasDuplicateKeys: boolean;
  /** True when an unreadable key in one document overlaps a live key in another. */
  hasUnreadableOverlap: boolean;
}

/** The bd label carrying a state document's kind: `<namespace>.state=<kind>`. */
export function stateLabel(namespace: string, kind: StateKind): string {
  return `${namespace}.state=${kind}`;
}

export function emptyRows(): StateRows {
  return Object.create(null) as StateRows;
}

/** Own-property write: a caller's key may be `__proto__`. */
export function setRow<T>(
  rows: Record<string, T>,
  key: string,
  row: NoInfer<T>,
): void {
  Object.defineProperty(rows, key, {
    value: row,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Whether a stored record is over: retired, or a match nothing reads once it is settled. */
export function isSpent(
  kind: StateKind,
  row: Record<string, JsonValue>,
): boolean {
  return row.gone === true || (kind === "match" && row.done === true);
}

export function asStateRecord(
  kind: StateKind,
  row: Record<string, JsonValue>,
): StateRecord {
  return {
    kind,
    key: row.key as string,
    data: row,
  };
}

export function recordsOf(kind: StateKind, rows: StateRows): StateRecord[] {
  const out: StateRecord[] = [];
  for (const key in rows) {
    if (!Object.hasOwn(rows, key)) continue;
    out.push(asStateRecord(kind, rows[key]!));
  }
  if (out.length > 1) {
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  return out;
}

/** Decode one state issue's blob, or say why it isn't one of ours. */
export function decodeStateDocument(
  ns: string,
  kind: StateKind,
  issueId: string,
  metadata: unknown,
): StateDocument | null | "corrupt" {
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    return null; // no metadata at all: nothing of ours
  }
  const blob = metadata as Record<string, unknown>;
  if (blob[`${ns}.v`] !== STATE_VERSION) return null;
  if (blob[`${ns}.role`] !== "state") return null;
  if (blob[`${ns}.kind`] !== kind) return "corrupt";
  const records = blob[`${ns}.records`];
  if (
    records === null ||
    typeof records !== "object" ||
    Array.isArray(records)
  ) {
    return "corrupt";
  }
  const decoded = emptyRows();
  const unreadable = Object.create(null) as Record<string, unknown>;
  const rawRecords = records as Record<string, unknown>;
  for (const key in rawRecords) {
    if (!Object.hasOwn(rawRecords, key)) continue;
    const entry = rawRecords[key];
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      (entry as Record<string, unknown>).key !== key
    ) {
      setRow(unreadable, key, entry);
      continue;
    }
    const row = entry as Record<string, JsonValue>;
    if (!isSpent(kind, row)) setRow(decoded, key, row);
  }
  return {
    issueId,
    records: decoded,
    unreadable,
    rawMetadata: metadata,
  };
}

/** The live state documents of one kind. */
export async function loadStateDocuments(
  store: BoardStore,
  ns: string,
  kind: StateKind,
): Promise<StateDocuments> {
  const found = await store.rows(["list", "--label", stateLabel(ns, kind)]);
  const loaded: StateDocuments = {
    documents: [],
    records: emptyRows(),
    corrupt: false,
    hasDuplicateKeys: false,
    hasUnreadableOverlap: false,
  };
  for (const row of found) {
    const decoded = decodeStateDocument(
      ns,
      kind,
      row.issue.id,
      row.issue.metadata,
    );
    if (decoded === null) continue;
    if (decoded === "corrupt") {
      loaded.corrupt = true;
      continue;
    }
    loaded.documents.push(decoded);
    for (const key in decoded.records) {
      if (!Object.hasOwn(decoded.records, key)) continue;
      if (key in loaded.records) {
        loaded.hasDuplicateKeys = true;
      } else {
        setRow(loaded.records, key, decoded.records[key]!);
      }
    }
  }
  for (let i = 0; i < loaded.documents.length; i += 1) {
    const unreadable = loaded.documents[i]!.unreadable;
    for (const key in unreadable) {
      if (Object.hasOwn(unreadable, key) && key in loaded.records) {
        loaded.hasUnreadableOverlap = true;
        break;
      }
    }
    if (loaded.hasUnreadableOverlap) break;
  }
  return loaded;
}

/**
 * Hold a direct read of a key that isn't there to what is known: when its
 * record is unreadable, or nothing healthy serves its kind and something of
 * ours is unreadable, that is a typed corrupt, never a silent empty.
 */
export function refuseCorrupt(
  loaded: StateDocuments,
  kind: StateKind,
  key?: string,
): void {
  if (
    (loaded.corrupt && loaded.documents.length === 0) ||
    (key !== undefined && loaded.documents.some((one) => key in one.unreadable))
  ) {
    throw new HttpError(
      500,
      "state_corrupt",
      `the ${kind} state issue doesn't decode; it needs an operator's eye`,
    );
  }
}

/** Encode a document's blob, and hold it to what bd can carry. */
export function encodeStateDocument(
  ns: string,
  kind: StateKind,
  records: Record<string, unknown>,
  storedBytesOf?: () => number,
): string {
  const json = JSON.stringify({
    [`${ns}.v`]: STATE_VERSION,
    [`${ns}.role`]: "state",
    [`${ns}.kind`]: kind,
    [`${ns}.records`]: records,
  });
  const bytes = Buffer.byteLength(json, "utf8");
  // Fast path: under the hard cap we never need to measure the prior document.
  if (bytes > STATE_BYTES_MAX) {
    // One stored larger than the bound may still shrink.
    const storedBytes = storedBytesOf === undefined ? 0 : storedBytesOf();
    if (bytes > Math.max(STATE_BYTES_MAX, storedBytes)) {
      throw new HttpError(
        400,
        "metadata_too_large",
        `the ${kind} state has grown too large to keep (${bytes} bytes of metadata)`,
      );
    }
  }
  return json;
}

function numberOf(value: JsonValue | undefined): number {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
}

/**
 * Let go of what a queue no longer owes anyone, so it can't grow without end.
 * Fast-paths without cloning, building maps, or sorting when no record is
 * spent and total counts sit below every retention cap.
 */
export function trimQueue(kind: StateKind, records: StateRows): StateRows {
  if (kind !== "match" && kind !== "inbox") return records;

  let liveCount = 0;
  let spentCount = 0;
  let settledCount = 0;
  let settledWholeCount = 0;
  for (const key in records) {
    if (!Object.hasOwn(records, key)) continue;
    const row = records[key]!;
    if (isSpent(kind, row)) {
      spentCount += 1;
      continue;
    }
    liveCount += 1;
    if (kind === "inbox" && row.done === true) {
      settledCount += 1;
      if (row.event !== undefined) settledWholeCount += 1;
    }
  }

  const exceedsCap =
    kind === "match"
      ? liveCount > MATCHES_WAITING_MAX
      : settledCount > INBOX_SETTLED_MAX + INBOX_SLACK ||
        settledWholeCount > INBOX_WHOLE_MAX + INBOX_SLACK;

  if (spentCount === 0 && !exceedsCap) return records;

  const next = emptyRows();
  for (const key in records) {
    if (!Object.hasOwn(records, key)) continue;
    const row = records[key]!;
    if (!isSpent(kind, row)) setRow(next, key, row);
  }
  if (!exceedsCap) return next;

  if (kind === "match") {
    const waiting = new Map<string, [string, number][]>();
    for (const key in next) {
      if (!Object.hasOwn(next, key)) continue;
      const row = next[key]!;
      const owner = String(row.owner);
      let own = waiting.get(owner);
      if (own === undefined) {
        own = [];
        waiting.set(owner, own);
      }
      own.push([key, numberOf(row.cursor)]);
    }
    for (const own of waiting.values()) {
      if (own.length <= MATCHES_WAITING_MAX) continue;
      own.sort((a, b) => b[1] - a[1]);
      for (let i = MATCHES_WAITING_MAX; i < own.length; i += 1) {
        delete next[own[i]![0]];
      }
    }
    return next;
  }

  const settled: [string, Record<string, JsonValue>][] = [];
  for (const key in next) {
    if (!Object.hasOwn(next, key)) continue;
    const row = next[key]!;
    if (row.done === true) settled.push([key, row]);
  }
  settled.sort((a, b) => numberOf(b[1].seq) - numberOf(a[1].seq));
  if (settled.length > INBOX_SETTLED_MAX + INBOX_SLACK) {
    for (const [key] of settled.splice(INBOX_SETTLED_MAX)) delete next[key];
  }
  const whole = settled.filter(([, row]) => row.event !== undefined);
  if (whole.length > INBOX_WHOLE_MAX + INBOX_SLACK) {
    for (let i = INBOX_WHOLE_MAX; i < whole.length; i += 1) {
      const [key, row] = whole[i]!;
      const { event: _event, rawText: _rawText, ...marker } = row;
      setRow(next, key, marker);
    }
  }
  return next;
}

/** One document as a write leaves it. */
interface DocumentPlan {
  /** Null for a document this write creates. */
  document: StateDocument | null;
  rows: Record<string, unknown>;
  rowCount: number;
  changed: boolean;
  gained: boolean;
  /** Lazily measured serialized size of `rows` (-1 until needed). */
  bytes: number;
}

/**
 * Mutate one kind's records under its gate, writing only the documents that
 * changed; creates one when none has room. A mutate that throws lands
 * nothing, so a compare-and-refuse reads and writes in the one gated section.
 * State issues stay off the events journal: a bare create row on internal
 * state would pin feed reads until its hold expired.
 */
export async function mutateStateDocument(
  store: BoardStore,
  ns: string,
  kind: StateKind,
  mutate: (records: StateRows, loaded: StateDocuments) => StateRows,
): Promise<void> {
  await store.gate.run(`state:${kind}`, async () => {
    const loaded = await loadStateDocuments(store, ns, kind);
    const mutated = mutate(loaded.records, loaded);
    const next = trimQueue(kind, mutated);
    // Fast path: when mutate & trim kept the exact loaded map and no cross-doc
    // duplicates or unreadable overrides exist, nothing needs planning or writing.
    if (
      next === loaded.records &&
      !loaded.hasDuplicateKeys &&
      !loaded.hasUnreadableOverlap
    ) {
      return;
    }
    const homeless: string[] = [];
    const placed = new Set<string>();
    const plans = loaded.documents.map((document): DocumentPlan => {
      const rows = Object.create(null) as Record<string, unknown>;
      let rowCount = 0;
      let changed = false;
      for (const key in document.unreadable) {
        if (!Object.hasOwn(document.unreadable, key)) continue;
        // A record written over an unreadable one replaces it.
        if (Object.hasOwn(next, key)) changed = true;
        else {
          setRow(rows, key, document.unreadable[key]);
          rowCount += 1;
        }
      }
      const rewritten: string[] = [];
      for (const key in document.records) {
        if (!Object.hasOwn(document.records, key)) continue;
        const before = document.records[key];
        const after = Object.hasOwn(next, key) ? next[key] : undefined;
        if (after === undefined || placed.has(key)) {
          changed = true;
          continue;
        }
        placed.add(key);
        setRow(rows, key, after);
        rowCount += 1;
        if (after !== before) {
          changed = true;
          rewritten.push(key);
        }
      }
      let measuredBytes = -1;
      const sizeOf = (): number => {
        measuredBytes = Buffer.byteLength(JSON.stringify(rows));
        return measuredBytes;
      };
      // A record its document no longer has room for moves to another.
      if (rewritten.length > 0 && rowCount > 1) {
        while (rewritten.length > 0 && sizeOf() > STATE_BYTES_MAX - 200) {
          const key = rewritten.pop() ?? "";
          delete rows[key];
          rowCount -= 1;
          homeless.push(key);
        }
        // Re-measure after final eviction if loop evicted entries.
        measuredBytes = -1;
      }
      return {
        document,
        rows,
        rowCount,
        changed,
        gained: false,
        bytes: measuredBytes,
      };
    });
    for (const key in next) {
      if (Object.hasOwn(next, key) && !placed.has(key)) homeless.push(key);
    }
    const ensureBytes = (plan: DocumentPlan): number => {
      if (plan.bytes < 0) {
        plan.bytes = Buffer.byteLength(JSON.stringify(plan.rows));
      }
      return plan.bytes;
    };
    for (const key of homeless) {
      const row = next[key];
      const bytes = Buffer.byteLength(JSON.stringify({ [key]: row }));
      let plan: DocumentPlan | undefined;
      for (let i = 0; i < plans.length; i += 1) {
        const candidate = plans[i]!;
        if (
          candidate.rowCount === 0 ||
          ensureBytes(candidate) + bytes <= STATE_BYTES_FILL
        ) {
          plan = candidate;
          break;
        }
      }
      if (plan === undefined) {
        plan = {
          document: null,
          rows: Object.create(null) as Record<string, unknown>,
          rowCount: 0,
          changed: true,
          gained: true,
          bytes: 0,
        };
        plans.push(plan);
      }
      setRow(plan.rows, key, row);
      plan.rowCount += 1;
      plan.changed = true;
      plan.gained = true;
      plan.bytes = (plan.bytes < 0 ? 0 : plan.bytes) + bytes;
    }
    const writes = plans
      .filter((plan) => plan.changed)
      // A moved record lands before it leaves: cut short, it is in both.
      .sort((a, b) => Number(b.gained) - Number(a.gained))
      .map((plan) => ({
        issueId: plan.document?.issueId ?? null,
        // Encoded before any write, so one that can't be stored lands nothing.
        json: encodeStateDocument(
          ns,
          kind,
          plan.rows,
          plan.document === null
            ? undefined
            : () =>
                Buffer.byteLength(
                  JSON.stringify(plan.document!.rawMetadata),
                  "utf8",
                ),
        ),
      }));
    for (const { issueId, json } of writes) {
      await store.transport.run(
        issueId !== null
          ? ["update", issueId, `--metadata=${json}`, "--json"]
          : [
              "create",
              `--title=board-beads ${kind} state`,
              "--type=task",
              `--labels=${stateLabel(ns, kind)}`,
              `--metadata=${json}`,
              "--json",
            ],
        {
          extraEnv: { BEADS_ACTOR: store.systemActor },
          omitEnv: ["BD_EVENTS_JOURNAL"],
        },
      );
    }
  });
}
