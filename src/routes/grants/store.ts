import type { JsonValue } from "../../model/types.ts";
import type { PersistedStore } from "../../state/persisted.ts";
import { indexOf } from "./policy.ts";
import {
  FIRST_FREE_ID,
  STARTING_GRANTS,
  type GrantPrincipal,
  type GrantRow,
  type GrantState,
  type WrittenCan,
} from "./types.ts";

/** Patterns in Board's order, `*` first and the rest sorted: bd's JSON store keeps keys in its own. */
const ordered = (can: WrittenCan): WrittenCan =>
  Object.fromEntries(
    Object.entries(can).sort(([a], [b]) =>
      a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b),
    ),
  );

/** One stored record back as a grant, or null for one that doesn't decode. */
export function decodeRow(
  id: number,
  data: Record<string, JsonValue>,
): GrantRow | null {
  const { principals, can, by, at } = data;
  if (!Array.isArray(principals) || principals.length === 0) return null;
  if (can === null || typeof can !== "object" || Array.isArray(can))
    return null;
  if (by !== null && typeof by !== "string") return null;
  if (at !== null && typeof at !== "string") return null;
  if (
    !principals.every(
      (one) =>
        one !== null &&
        typeof one === "object" &&
        !Array.isArray(one) &&
        typeof one.kind === "string",
    )
  )
    return null;
  // Written by this module from checked principals and a checked `can`.
  return {
    id,
    principals: principals as unknown as GrantPrincipal[],
    can: ordered(can as unknown as WrittenCan),
    by,
    at,
  };
}

/** A grant as its record: JSON all the way down. */
export const encodeRow = (row: GrantRow): Record<string, JsonValue> =>
  JSON.parse(
    JSON.stringify({
      id: row.id,
      principals: row.principals,
      can: row.can,
      by: row.by,
      at: row.at,
      revoked: false,
    }),
  ) as Record<string, JsonValue>;

/** Apply persisted grant records onto an in-memory `GrantState`. */
export function applyRowsToState(
  state: GrantState,
  rows: readonly { key: string; data: Record<string, JsonValue> }[],
): void {
  for (const { key, data } of rows) {
    const id = indexOf(key);
    if (id === null) continue;
    state.next = Math.max(state.next, id + 1);
    if (data.revoked === true) {
      state.grants.delete(id);
      continue;
    }
    const decoded = decodeRow(id, data);
    if (decoded === null) state.grants.delete(id);
    else state.grants.set(id, decoded);
  }
}

export async function readState(
  persisted: PersistedStore,
): Promise<GrantState> {
  const grants = new Map<number, GrantRow>(
    STARTING_GRANTS.map((row) => [row.id, structuredClone(row)]),
  );
  const state: GrantState = { grants, next: FIRST_FREE_ID };
  // Strict list refuses a corrupt grant document when no healthy document exists,
  // avoiding a redundant `persisted.get` scan before `persisted.list`.
  const records = await persisted.list("grant", { strict: true });
  applyRowsToState(state, records);
  return state;
}
