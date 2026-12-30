/**
 * The schema registry: one `schema` state document holding every registered
 * version, keyed `name@version`. A version is written once and never changes —
 * register compares inside the kind's gate and refuses any other definition —
 * so nothing here removes or edits a row once it has landed.
 */
import { HttpError } from "@vercel/board";
import { canonical } from "@vercel/board/schemas";
import type { JsonValue } from "../../model/types.ts";
import type { BoardStore } from "../../routes/threads.ts";
import type { PersistedStore } from "../persisted.ts";
import { mutateStateDocument } from "./documents.ts";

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
export function decodeSchemaRow(value: unknown): SchemaVersionRow | null {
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
export function createSchemaRegistryWithStore(
  store: BoardStore,
  state: PersistedStore,
): SchemaRegistry {
  const ns = store.codec.namespace;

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
