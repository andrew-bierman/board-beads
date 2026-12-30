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
import { FULL_ACCESS, parseCan, type Access } from "@vercel/board/access";
import type { JsonValue } from "../model/types.ts";
import type { BoardStore } from "../routes/threads.ts";
import {
  asStateRecord,
  emptyRows,
  loadStateDocuments,
  mutateStateDocument,
  recordsOf,
  refuseCorrupt,
  setRow,
  type StateDocuments,
  type StateKind,
  type StateRecord,
  type StateRows,
} from "./persisted/documents.ts";
import {
  createSchemaRegistryWithStore,
  type SchemaRegistration,
  type SchemaRegistry,
  type SchemaVersionRow,
} from "./persisted/schema-registry.ts";

export type {
  SchemaRegistration,
  SchemaRegistry,
  SchemaVersionRow,
  StateKind,
  StateRecord,
};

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

export function createPersistedStore(store: BoardStore): PersistedStore {
  const ns = store.codec.namespace;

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
      const entries = change(records, loaded);
      if (entries.length === 0) {
        saved = [];
        return records;
      }
      const next = Object.assign(emptyRows(), records);
      saved = entries.map((entry) => {
        const row: Record<string, JsonValue> = {
          ...entry.data,
          key: entry.key,
          gone: null,
        };
        setRow(next, entry.key, row);
        return asStateRecord(kind, row);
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
      if (row !== undefined) return asStateRecord(kind, row);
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
      updates.length === 0
        ? []
        : save(kind, (records, loaded) => {
            const changed = emptyRows();
            for (let i = 0; i < updates.length; i += 1) {
              const one = updates[i]!;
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
            const out: { key: string; data: Record<string, JsonValue> }[] = [];
            for (const key in changed) {
              if (Object.hasOwn(changed, key)) {
                out.push({ key, data: changed[key]! });
              }
            }
            return out;
          }),

    rewrite: async (kind, choose) =>
      save(kind, (records) => choose(recordsOf(kind, records))),

    drop: async (kind, key) => {
      await mutateStateDocument(store, ns, kind, (records) => {
        if (!Object.hasOwn(records, key)) return records;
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

/** The versioned-schema store: registration, reads, immutability, over one state document. */
export function createSchemaRegistry(store: BoardStore): SchemaRegistry {
  return createSchemaRegistryWithStore(store, createPersistedStore(store));
}
