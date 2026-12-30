import { describe, expect, test } from "bun:test";
import type { BdTransport } from "../bd/transport.ts";
import { createMetadataCodec } from "../model/metadata.ts";
import type { JsonValue } from "../model/types.ts";
import type { BoardStore } from "../routes/threads.ts";
import { createPersistedStore, createSchemaRegistry } from "./persisted.ts";
import {
  emptyRows,
  encodeStateDocument,
  INBOX_WHOLE_MAX,
  MATCHES_WAITING_MAX,
  setRow,
  STATE_BYTES_MAX,
  trimQueue,
} from "./persisted/documents.ts";

function createInMemoryStore() {
  const codec = createMetadataCodec({ namespace: "bb" });
  const docs = new Map<
    string,
    { id: string; labels: string[]; metadata: Record<string, unknown> }
  >();
  let nextId = 1;
  let writes = 0;

  const flagValue = (args: readonly string[], flag: string): string | null => {
    const prefix = `${flag}=`;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith(prefix)) return arg.slice(prefix.length);
      if (arg === flag && i + 1 < args.length) return args[i + 1]!;
    }
    return null;
  };

  const store = {
    codec,
    systemActor: "board-system",
    gate: {
      async run<T>(_key: string, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
    },
    transport: {
      async run(args: readonly string[]) {
        writes += 1;
        if (args[0] === "create") {
          const id = `doc-${nextId++}`;
          const labels = (flagValue(args, "--labels") ?? "")
            .split(",")
            .filter(Boolean);
          const meta = JSON.parse(
            flagValue(args, "--metadata") ?? "{}",
          ) as Record<string, unknown>;
          docs.set(id, { id, labels, metadata: meta });
          return { data: { id } };
        }
        if (args[0] === "update") {
          const id = args[1]!;
          const existing = docs.get(id);
          const raw = flagValue(args, "--metadata");
          if (existing !== undefined && raw !== null) {
            existing.metadata = JSON.parse(raw) as Record<string, unknown>;
          }
          return { data: [{ id }] };
        }
        return { data: [] };
      },
    } as unknown as BdTransport,
    async rows(args: readonly string[]) {
      const label = flagValue(args, "--label");
      const out: Awaited<ReturnType<BoardStore["rows"]>> = [];
      for (const doc of docs.values()) {
        if (label !== null && !doc.labels.includes(label)) continue;
        out.push({
          issue: {
            id: doc.id,
            title: "state",
            description: "",
            status: "open",
            priority: 2,
            issue_type: "task",
            created_at: "2026-12-30T00:00:00.000Z",
            updated_at: "2026-12-30T00:00:00.000Z",
            labels: [...doc.labels],
            metadata: structuredClone(doc.metadata),
          },
          seq: 1,
        } as unknown as Awaited<ReturnType<BoardStore["rows"]>>[number]);
      }
      return out;
    },
  } as unknown as BoardStore;

  return { store, getWrites: () => writes };
}

describe("persisted/documents hot paths", () => {
  test("trimQueue returns the exact same map without cloning when under caps with no spent records", () => {
    const matchRows = emptyRows();
    setRow(matchRows, "m1", {
      key: "m1",
      owner: "a",
      cursor: "1",
      done: false,
    });
    expect(trimQueue("match", matchRows)).toBe(matchRows);

    const inboxRows = emptyRows();
    setRow(inboxRows, "i1", { key: "i1", seq: 1, done: true, event: { n: 1 } });
    expect(trimQueue("inbox", inboxRows)).toBe(inboxRows);
  });

  test("trimQueue strips spent matches and enforces per-owner cap and inbox whole-event retention", () => {
    const matchRows = emptyRows();
    for (let i = 0; i < MATCHES_WAITING_MAX + 5; i += 1) {
      setRow(matchRows, `k-${i}`, {
        key: `k-${i}`,
        owner: "o1",
        cursor: String(i),
        done: false,
      });
    }
    setRow(matchRows, "done-one", {
      key: "done-one",
      owner: "o1",
      cursor: "99999",
      done: true,
    });
    const trimmedMatch = trimQueue("match", matchRows);
    expect(Object.keys(trimmedMatch)).toHaveLength(MATCHES_WAITING_MAX);
    expect("done-one" in trimmedMatch).toBe(false);
    expect("k-0" in trimmedMatch).toBe(false);
    expect(`k-${MATCHES_WAITING_MAX + 4}` in trimmedMatch).toBe(true);

    const inboxRows = emptyRows();
    for (let i = 0; i < 260; i += 1) {
      setRow(inboxRows, `e-${i}`, {
        key: `e-${i}`,
        seq: i,
        done: i !== 0,
        event: { n: i } as JsonValue,
      });
    }
    const trimmedInbox = trimQueue("inbox", inboxRows);
    expect(Object.keys(trimmedInbox)).toHaveLength(260);
    const whole = Object.values(trimmedInbox).filter(
      (row) => row.event !== undefined,
    );
    expect(whole).toHaveLength(INBOX_WHOLE_MAX + 1);
  });

  test("encodeStateDocument skips measuring storedBytes when output fits under STATE_BYTES_MAX", () => {
    let measured = 0;
    const small = encodeStateDocument(
      "bb",
      "map",
      { a: { key: "a", n: 1 } },
      () => {
        measured += 1;
        return 0;
      },
    );
    expect(small.length).toBeLessThan(STATE_BYTES_MAX);
    expect(measured).toBe(0);

    // Oversized payload invokes storedBytesOf lazily to check whether it is shrinking
    const oversized = encodeStateDocument(
      "bb",
      "map",
      { big: { key: "big", text: "x".repeat(STATE_BYTES_MAX + 100) } },
      () => {
        measured += 1;
        return STATE_BYTES_MAX + 10_000;
      },
    );
    expect(oversized.length).toBeGreaterThan(STATE_BYTES_MAX);
    expect(measured).toBe(1);
  });

  test("no-op rewrite, missing drop, empty patchAll, and idempotent schema register perform zero writes", async () => {
    const { store, getWrites } = createInMemoryStore();
    const state = createPersistedStore(store);
    const schemas = createSchemaRegistry(store);

    await state.put("match", "m1", { owner: "a", cursor: "1", done: false });
    expect(getWrites()).toBe(1);

    // No-op rewrite returning [] writes nothing
    expect(await state.rewrite("match", () => [])).toEqual([]);
    expect(getWrites()).toBe(1);

    // Drop of missing key writes nothing
    await state.drop("match", "does-not-exist");
    expect(getWrites()).toBe(1);

    // Empty patchAll writes nothing
    expect(await state.patchAll("match", [])).toEqual([]);
    expect(getWrites()).toBe(1);

    // Schema register writes once, idempotent re-register writes nothing
    const def = {
      name: "report",
      version: 1,
      description: "v1",
      schema: { type: "object" },
      by: "board:client",
    };
    const first = await schemas.register(def);
    expect(first.created).toBe(true);
    expect(getWrites()).toBe(2);

    const second = await schemas.register(def);
    expect(second.created).toBe(false);
    expect(getWrites()).toBe(2);
  });
});
