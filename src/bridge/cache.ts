import { BoardError } from "@vercel/board";
import type { Tally } from "./bridge.ts";

export const SYNC_CACHE_MAX = 4_096;

export interface BoundedLru<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  delete(key: string): void;
}

export function createBoundedLru<V>(
  maxSize: number = SYNC_CACHE_MAX,
): BoundedLru<V> {
  const map = new Map<string, V>();
  return {
    get(key) {
      const val = map.get(key);
      if (val !== undefined) {
        map.delete(key);
        map.set(key, val);
      }
      return val;
    },
    set(key, value) {
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= maxSize) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, value);
    },
    delete(key) {
      map.delete(key);
    },
  };
}

/** A problem with one event that retrying can't fix. */
export class Unbridgeable extends Error {}

export const emptyTally = (): Tally => ({
  delivered: 0,
  echoes: 0,
  duplicates: 0,
  superseded: 0,
  failures: [],
});

/** Whether retrying can't help: the event is skipped and the cursor moves past it. */
export function permanent(error: unknown): boolean {
  if (error instanceof Unbridgeable) return true;
  if (!(error instanceof BoardError)) return false;
  // A board that keeps no such thing won't start to.
  if (error.status === 501) return true;
  return (
    error.status >= 400 &&
    error.status < 500 &&
    // An expired token says nothing about the event: skipping would lose it.
    error.status !== 401 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/** Whether a board refused a feed cursor: from another tracker, or pruned away. */
export function lostCursor(error: unknown): boolean {
  return (
    error instanceof BoardError &&
    (error.code === "invalid_cursor" || error.code === "cursor_expired")
  );
}

export function describe(error: unknown): string {
  if (error instanceof BoardError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function localPeerMapCheck(
  pairs: readonly { local: string; remote: string }[],
): void {
  for (const side of ["local", "remote"] as const) {
    const seen = new Set<string>();
    for (const pair of pairs) {
      const path = pair[side];
      if (seen.has(path)) {
        throw new Error(
          `bridge: the ${side} channel "${path}" is mapped more than once`,
        );
      }
      seen.add(path);
    }
  }
}
