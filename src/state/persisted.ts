/**
 * Persisted route state, kept in bd the way every other board fact is: one
 * issue per state kind — registrations, matches, inbox, platform mappings,
 * delivery targets — its records keyed inside the issue's metadata blob
 * under this backend's namespace. Nothing here is memory-only: a
 * registration, a match lease, an inbox queue, a sync mapping all survive a
 * restart because they live in the tracker.
 *
 * Why one issue per kind, rather than one per record: the journal consumer
 * pins its feed for a moment on every bare `create` row (a post's metadata
 * may follow it), so state that rarely creates and mostly updates keeps the
 * feed live; and every read or write is one bd call against a known issue
 * instead of a scan.
 *
 * A kind that outgrows one issue's metadata continues in further issues under
 * the same label: a new record goes to the first with room, and every read
 * takes them all.
 *
 * Corruption never poisons: a state issue whose metadata doesn't decode is
 * skipped by scans and answered as a typed error by direct gets, a record
 * that doesn't decode costs only itself, and every write is gated per kind so
 * concurrent writers serialize.
 */
import { HttpError, type Caller } from "@vercel/board";
import { canonical } from "@vercel/board/schemas";
import { FULL_ACCESS, parseCan, type Access } from "@vercel/board/access";
import type { BoardStore } from "../routes/threads.ts";
import type { JsonValue } from "../model/types.ts";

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

/** The bd label carrying a state document's kind: `<namespace>.state=<kind>`. */
function stateLabel(namespace: string, kind: StateKind): string {
  return `${namespace}.state=${kind}`;
}

/** One persisted record: its kind, its key, and its payload. */
export interface StateRecord {
  kind: StateKind;
  key: string;
  data: Record<string, JsonValue>;
}

export interface PersistedStore {
  /**
   * Every live record of one kind, by key order. Corrupt documents are
   * skipped, unless `strict: true` (or readers' inboxes/follows), where
   * nothing healthy beside a corrupt one is a typed error.
   */
  list(kind: StateKind, options?: { strict?: boolean }): Promise<StateRecord[]>;
  /** One record by kind and key, or null. A corrupt document is a typed error. */
  get(kind: StateKind, key: string): Promise<StateRecord | null>;
  /** Create or replace the record of one kind and key, gated per kind. */
  put(
    kind: StateKind,
    key: string,
    data: Record<string, JsonValue>,
  ): Promise<StateRecord>;
  /** Create or replace many records of one kind in a single document write. */
  putAll(
    kind: StateKind,
    entries: readonly { key: string; data: Record<string, JsonValue> }[],
  ): Promise<StateRecord[]>;
  /** Read-modify-write one record, gated per kind. Missing is a typed 404; corrupt a typed 500. */
  patch(
    kind: StateKind,
    key: string,
    mutate: (data: Record<string, JsonValue>) => Record<string, JsonValue>,
  ): Promise<StateRecord>;
  /** Read-modify-write many records of one kind in one document write. A missing key is typed 404. */
  patchAll(
    kind: StateKind,
    updates: readonly {
      key: string;
      mutate: (data: Record<string, JsonValue>) => Record<string, JsonValue>;
    }[],
  ): Promise<StateRecord[]>;
  /**
   * Choose and rewrite records of one kind in one gated section: `choose` sees
   * every live record and answers the ones to replace, so what it read is
   * still so when its answer lands.
   */
  rewrite(
    kind: StateKind,
    choose: (
      records: StateRecord[],
    ) => readonly { key: string; data: Record<string, JsonValue> }[],
  ): Promise<StateRecord[]>;
  /** Remove a record. */
  drop(kind: StateKind, key: string): Promise<void>;
}

type StateRows = Record<string, Record<string, JsonValue>>;

/** What a state document's metadata blob carries, at what version. */
const STATE_VERSION = 1;
/** bd carries metadata as one argv element; past this many bytes a document can't be stored. */
const STATE_BYTES_MAX = 56_000;
/** A document takes no new record past this, so the ones it has can grow in place. */
const STATE_BYTES_FILL = 40_000;
/** How many unsettled matches one registrant may have waiting: past it, the oldest go. */
const MATCHES_WAITING_MAX = 1_000;
/** Settled inbox events kept whole for debugging reads, and kept at all so a platform's retry lands once. */
const INBOX_WHOLE_MAX = 200;
const INBOX_SETTLED_MAX = 1_000;
/** How far past those bounds the inbox runs before it is trimmed, so an ack rarely writes twice. */
const INBOX_SLACK = 50;

interface StateDocument {
  issueId: string;
  records: StateRows;
  /** Records that don't decode, kept as they were read. */
  unreadable: Record<string, unknown>;
  /** The document's size as stored. */
  bytes: number;
}

/** Every healthy document of one kind, and whether a corrupt one sits beside them. */
interface StateDocuments {
  documents: StateDocument[];
  /** The live records of them all; a key two documents hold is the first's. */
  records: StateRows;
  corrupt: boolean;
}

function emptyRows(): StateRows {
  return Object.create(null) as StateRows;
}

/** Own-property write: a caller's key may be `__proto__`. */
function setRow<T>(rows: Record<string, T>, key: string, row: T): void {
  Object.defineProperty(rows, key, {
    value: row,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Whether a stored record is over: retired, or a match nothing reads once it is settled. */
function isSpent(kind: StateKind, row: Record<string, JsonValue>): boolean {
  return row.gone === true || (kind === "match" && row.done === true);
}

// The document primitives, at module scope so a second state API (the schema
// registry below) shares the exact decode, gate, and corruption handling the
// store's kinds get. `ns` and `store` ride as parameters; behavior is the
// closure's, unchanged.

/** Decode one state issue's blob, or say why it isn't one of ours. */
function decodeStateDocument(
  ns: string,
  kind: StateKind,
  issueId: string,
  metadata: unknown,
  measureBytes: boolean,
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
    bytes: measureBytes
      ? Buffer.byteLength(JSON.stringify(metadata), "utf8")
      : 0,
  };
}

/** The live state documents of one kind. */
async function loadStateDocuments(
  store: BoardStore,
  ns: string,
  kind: StateKind,
  measureBytes = false,
): Promise<StateDocuments> {
  const found = await store.rows(["list", "--label", stateLabel(ns, kind)]);
  const loaded: StateDocuments = {
    documents: [],
    records: emptyRows(),
    corrupt: false,
  };
  for (const row of found) {
    const decoded = decodeStateDocument(
      ns,
      kind,
      row.issue.id,
      row.issue.metadata,
      measureBytes,
    );
    if (decoded === null) continue;
    if (decoded === "corrupt") {
      loaded.corrupt = true;
      continue;
    }
    loaded.documents.push(decoded);
    for (const key in decoded.records) {
      if (!Object.hasOwn(decoded.records, key)) continue;
      if (!(key in loaded.records)) {
        setRow(loaded.records, key, decoded.records[key]!);
      }
    }
  }
  return loaded;
}

/**
 * Hold a direct read of a key that isn't there to what is known: when its
 * record is unreadable, or nothing healthy serves its kind and something of
 * ours is unreadable, that is a typed corrupt, never a silent empty.
 */
function refuseCorrupt(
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
function encodeStateDocument(
  ns: string,
  kind: StateKind,
  records: Record<string, unknown>,
  storedBytes = 0,
): string {
  const json = JSON.stringify({
    [`${ns}.v`]: STATE_VERSION,
    [`${ns}.role`]: "state",
    [`${ns}.kind`]: kind,
    [`${ns}.records`]: records,
  });
  const bytes = Buffer.byteLength(json, "utf8");
  // One stored larger than the bound may still shrink.
  if (bytes > Math.max(STATE_BYTES_MAX, storedBytes)) {
    throw new HttpError(
      400,
      "metadata_too_large",
      `the ${kind} state has grown too large to keep (${bytes} bytes of metadata)`,
    );
  }
  return json;
}

function numberOf(value: JsonValue | undefined): number {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
}

/** Let go of what a queue no longer owes anyone, so it can't grow without end. */
function trimQueue(kind: StateKind, records: StateRows): StateRows {
  if (kind !== "match" && kind !== "inbox") return records;
  const next = emptyRows();
  for (const [key, row] of Object.entries(records)) {
    if (!isSpent(kind, row)) setRow(next, key, row);
  }
  if (kind === "match") {
    const waiting = new Map<string, [string, number][]>();
    for (const [key, row] of Object.entries(next)) {
      const owner = String(row.owner);
      const own = waiting.get(owner) ?? [];
      own.push([key, numberOf(row.cursor)]);
      waiting.set(owner, own);
    }
    for (const own of waiting.values()) {
      if (own.length <= MATCHES_WAITING_MAX) continue;
      own.sort((a, b) => b[1] - a[1]);
      for (const [key] of own.slice(MATCHES_WAITING_MAX)) delete next[key];
    }
    return next;
  }
  const settled = Object.entries(next)
    .filter(([, row]) => row.done === true)
    .sort((a, b) => numberOf(b[1].seq) - numberOf(a[1].seq));
  if (settled.length > INBOX_SETTLED_MAX + INBOX_SLACK) {
    for (const [key] of settled.splice(INBOX_SETTLED_MAX)) delete next[key];
  }
  const whole = settled.filter(([, row]) => row.event !== undefined);
  if (whole.length > INBOX_WHOLE_MAX + INBOX_SLACK) {
    for (const [key, row] of whole.slice(INBOX_WHOLE_MAX)) {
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
async function mutateStateDocument(
  store: BoardStore,
  ns: string,
  kind: StateKind,
  mutate: (records: StateRows, loaded: StateDocuments) => StateRows,
): Promise<void> {
  await store.gate.run(`state:${kind}`, async () => {
    const loaded = await loadStateDocuments(store, ns, kind, true);
    const next = trimQueue(kind, mutate(loaded.records, loaded));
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
        json: encodeStateDocument(ns, kind, plan.rows, plan.document?.bytes),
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

export function createPersistedStore(store: BoardStore): PersistedStore {
  const ns = store.codec.namespace;

  const asRecord = (
    kind: StateKind,
    row: Record<string, JsonValue>,
  ): StateRecord => ({
    kind,
    key: row.key as string,
    data: row,
  });

  const recordsOf = (kind: StateKind, rows: StateRows): StateRecord[] =>
    Object.values(rows)
      .map((row) => asRecord(kind, row))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  /** Write the records `change` answers over the ones there, in one gated section. */
  const save = async (
    kind: StateKind,
    change: (
      records: StateRows,
      loaded: StateDocuments,
    ) => readonly { key: string; data: Record<string, JsonValue> }[],
  ): Promise<StateRecord[]> => {
    let saved: StateRecord[] = [];
    await mutateStateDocument(store, ns, kind, (records, loaded) => {
      const next = Object.assign(emptyRows(), records);
      saved = change(records, loaded).map((entry) => {
        const row: Record<string, JsonValue> = {
          ...entry.data,
          key: entry.key,
          gone: null,
        };
        setRow(next, entry.key, row);
        return asRecord(kind, row);
      });
      return next;
    });
    return saved;
  };

  const persisted: PersistedStore = {
    list: async (kind, options) => {
      const loaded = await loadStateDocuments(store, ns, kind);
      // Readers' inboxes and follows (and strict callers like grants) are
      // loaded whole and written back or security-sensitive: an empty answer
      // beside a corrupt document must surface as a typed error.
      if (
        options?.strict === true ||
        kind === "reader_inbox" ||
        kind === "reader_follows"
      ) {
        refuseCorrupt(loaded, kind);
      }
      return recordsOf(kind, loaded.records);
    },

    get: async (kind, key) => {
      const loaded = await loadStateDocuments(store, ns, kind);
      const row = loaded.records[key];
      if (row !== undefined) return asRecord(kind, row);
      refuseCorrupt(loaded, kind, key);
      return null;
    },

    put: async (kind, key, data) => {
      const [record] = await save(kind, () => [{ key, data }]);
      return record ?? { kind, key, data: { ...data, key } };
    },

    putAll: async (kind, entries) =>
      entries.length === 0 ? [] : save(kind, () => entries),

    patch: async (kind, key, mutate) => {
      const [record] = await persisted.patchAll(kind, [{ key, mutate }]);
      return record ?? { kind, key, data: { key } };
    },

    patchAll: async (kind, updates) =>
      save(kind, (records, loaded) => {
        const changed = emptyRows();
        for (const one of updates) {
          const row = changed[one.key] ?? records[one.key];
          if (row === undefined) {
            refuseCorrupt(loaded, kind, one.key);
            throw new HttpError(
              404,
              "not_found",
              `no ${kind} record ${JSON.stringify(one.key)}`,
            );
          }
          setRow(changed, one.key, one.mutate(row));
        }
        return Object.entries(changed).map(([key, data]) => ({ key, data }));
      }),

    rewrite: async (kind, choose) =>
      save(kind, (records) => choose(recordsOf(kind, records))),

    drop: async (kind, key) => {
      await mutateStateDocument(store, ns, kind, (records) => {
        const next = Object.assign(emptyRows(), records);
        delete next[key];
        return next;
      });
    },
  };
  return persisted;
}

/**
 * The route-identity every route group shares: who the caller is, what it may
 * do now, and whether board() narrowed it with `x-board-can` (watchers and
 * sync's records refuse a narrowed caller — its principal registers and runs
 * those). Structurally the shape `createBoardStore().mapIdentity` takes.
 */
export interface RouteCaller {
  actorId: string;
  principalId: string;
  profile: string | null;
  access: Access;
  card: {
    actor: string;
    principal: string;
    profile: string | null;
    kind: string;
    handle: string;
    name: string;
    avatar: string | null;
  };
  /** A caller narrowed with `x-board-can`: its principal's watchers and sync's records are not its to touch. */
  narrowed: boolean;
}

export function routeCallerOf(caller: Caller): RouteCaller {
  if ("identity" in caller) {
    const { principal, author, actor } = caller.identity;
    return {
      actorId: author.actor,
      principalId: author.principal,
      profile: author.profile,
      access: principal.access,
      narrowed: (principal.scope ?? null) !== null,
      card: {
        actor: author.actor,
        principal: author.principal,
        profile: author.profile,
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar ?? null,
      },
    };
  }
  const actorId =
    caller.self === null ? "board:client" : `board:client:${caller.self}`;
  const access: Access =
    caller.can === undefined
      ? FULL_ACCESS
      : FULL_ACCESS.narrow(parseCan(caller.can));
  return {
    actorId,
    principalId: actorId,
    profile: null,
    access,
    narrowed: caller.can !== undefined,
    card: {
      actor: actorId,
      principal: actorId,
      profile: null,
      kind: "deployment",
      handle: caller.self ?? "client",
      name: caller.self ?? "client",
      avatar: null,
    },
  };
}

// ---------------------------------------------------------------------------
// The schema registry: one `schema` state document holding every registered
// version, keyed `name@version`. A version is written once and never changes —
// register compares inside the kind's gate and refuses any other definition —
// so nothing here removes or edits a row once it has landed.
// ---------------------------------------------------------------------------

/** One registered schema version, as the registry keeps it: immutable once written. */
export interface SchemaVersionRow {
  name: string;
  version: number;
  description: string | null;
  schema: Record<string, JsonValue>;
  /** The actor that registered it. */
  by: string;
  /** When it was registered, as ISO. */
  at: string;
}

/** What a registration carries, before the registry stamps `at` on it. */
export interface SchemaRegistration {
  name: string;
  version: number;
  description: string | null;
  schema: Record<string, JsonValue>;
  by: string;
  /** How many versions a board may hold, the built-ins aside; insert past it is a typed 400. */
  max?: number;
}

export interface SchemaRegistry {
  /** Every registered version, by name then version. Corrupt documents are skipped. */
  list(): Promise<SchemaVersionRow[]>;
  /** One version by name and version, or null. A corrupt document is a typed error. */
  get(name: string, version: number): Promise<SchemaVersionRow | null>;
  /**
   * Register one version under the kind's gate: the same definition and description again answers
   * `created: false` with the row as kept; any other difference is 409 `schema_immutable`, and
   * nothing lands — a version never changes.
   */
  register(
    row: SchemaRegistration,
  ): Promise<{ created: boolean; row: SchemaVersionRow }>;
}

/** Decode one schema record of a state document, or null when it isn't one. */
function decodeSchemaRow(value: unknown): SchemaVersionRow | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const row = value as Record<string, unknown>;
  if (row.gone === true) return null;
  const { name, version, description, schema, by, at } = row;
  if (typeof name !== "string" || name === "") return null;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    return null;
  }
  if (description !== null && typeof description !== "string") return null;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema))
    return null;
  if (typeof by !== "string" || by === "") return null;
  if (typeof at !== "string" || at === "") return null;
  return {
    name,
    version,
    description,
    schema: schema as Record<string, JsonValue>,
    by,
    at,
  };
}

/** The versioned-schema store: registration, reads, immutability, over one state document. */
export function createSchemaRegistry(store: BoardStore): SchemaRegistry {
  const ns = store.codec.namespace;
  const state = createPersistedStore(store);

  const registry: SchemaRegistry = {
    list: async () => {
      const rows: SchemaVersionRow[] = [];
      for (const record of await state.list("schema")) {
        const row = decodeSchemaRow(record.data);
        if (row !== null) rows.push(row);
      }
      return rows.sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : a.version - b.version,
      );
    },

    get: async (name, version) => {
      const record = await state.get("schema", `${name}@${version}`);
      return record === null ? null : decodeSchemaRow(record.data);
    },

    register: async (row) => {
      const key = `${row.name}@${row.version}`;
      const made: { created: boolean; row: SchemaVersionRow | null } = {
        created: false,
        row: null,
      };
      await mutateStateDocument(store, ns, "schema", (records, loaded) => {
        const kept = decodeSchemaRow(records[key]);
        // A version never changes, so one that doesn't read is not free to take.
        if (
          kept === null &&
          (records[key] !== undefined ||
            loaded.documents.some((one) => key in one.unreadable))
        ) {
          throw new HttpError(
            500,
            "state_corrupt",
            `${key} is registered but doesn't decode; it needs an operator's eye`,
          );
        }
        if (kept !== null) {
          const definitionDiffers =
            canonical(kept.schema) !== canonical(row.schema);
          const descriptionDiffers = kept.description !== row.description;
          if (definitionDiffers || descriptionDiffers) {
            throw new HttpError(
              409,
              "schema_immutable",
              `${key} is registered with another ${definitionDiffers ? "definition" : "description"}, and a version never changes: register a new version`,
            );
          }
          made.row = kept;
          return records;
        }
        if (row.max !== undefined && Object.keys(records).length >= row.max) {
          throw new HttpError(
            400,
            "too_many_schemas",
            `a board registers at most ${row.max.toLocaleString("en-US")} schema versions`,
          );
        }
        const fresh: SchemaVersionRow = {
          name: row.name,
          version: row.version,
          description: row.description,
          schema: row.schema,
          by: row.by,
          at: new Date().toISOString(),
        };
        made.created = true;
        made.row = fresh;
        return { ...records, [key]: { ...fresh, key, gone: null } };
      });
      if (made.row === null) {
        throw new HttpError(
          500,
          "internal",
          "the schema registry wrote nothing and refused nothing",
        );
      }
      return { created: made.created, row: made.row };
    },
  };
  return registry;
}
