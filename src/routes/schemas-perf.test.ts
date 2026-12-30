import { describe, expect, test } from "bun:test";
import { HttpError, type SelfCaller } from "@vercel/board";
import { createMetadataCodec } from "../model/metadata.ts";
import { createSchemaRoutes } from "./schemas.ts";
import type { BoardStore, IssueRow } from "./threads.ts";

const signal = new AbortController().signal;
const CALLER: SelfCaller = { self: "alice", origin: {} };

describe("schema routes immutable positive cache", () => {
  test("caches immutable registered schema versions across repeated schema() reads without caching misses", async () => {
    const codec = createMetadataCodec();
    const docs = new Map<
      string,
      { id: string; metadata: Record<string, unknown>; labels: string[] }
    >();
    let nextId = 1;
    let rowsCalls = 0;

    const readArg = (args: string[], flag: string): string | null => {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === flag && args[i + 1] !== undefined) return args[i + 1]!;
        if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
      }
      return null;
    };

    const runTransport = async (args: string[]) => {
      const cmd = args[0];
      if (cmd === "create") {
        const id = `bd-s-${nextId++}`;
        const metadata = JSON.parse(
          readArg(args, "--metadata") ?? "{}",
        ) as Record<string, unknown>;
        const labels = (readArg(args, "--labels") ?? "")
          .split(",")
          .filter(Boolean);
        docs.set(id, { id, metadata, labels });
        return { data: { id }, raw: JSON.stringify({ id }) };
      }
      if (cmd === "update") {
        const id = args[1]!;
        const doc = docs.get(id)!;
        doc.metadata = JSON.parse(
          readArg(args, "--metadata") ?? "{}",
        ) as Record<string, unknown>;
        return { data: { id }, raw: JSON.stringify({ id }) };
      }
      return { data: [], raw: "[]" };
    };

    const store = {
      codec,
      systemActor: "board-beads",
      ensureReady: async () => undefined,
      gate: {
        run: async <T>(_key: string, fn: () => Promise<T>): Promise<T> => fn(),
      },
      rows: async (args: string[]): Promise<IssueRow[]> => {
        rowsCalls += 1;
        const label = readArg(args, "--label");
        return [...docs.values()]
          .filter((d) => label === null || d.labels.includes(label))
          .map((d) => ({
            issue: {
              id: d.id,
              title: "board-beads schema state",
              description: "",
              status: "open",
              created_at: "2026-12-30T00:00:00Z",
              updated_at: "2026-12-30T00:00:00Z",
              created_by: "board-beads",
              metadata: structuredClone(d.metadata),
            },
            labels: [...d.labels],
            seq: 0,
            assignee: null,
          }));
      },
      transport: {
        engine: "bd" as const,
        run: runTransport,
      },
    } as unknown as BoardStore;

    const { routes } = createSchemaRoutes({ store });

    // Missing schema hits tracker and is NOT cached.
    let err: unknown = null;
    try {
      await routes.schema(CALLER, { id: "deploy@1" }, signal);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe("schema_not_found");
    expect(rowsCalls).toBe(1);

    // Registering deploy@1 warms the immutable cache.
    const created = await routes.createSchema(
      CALLER,
      {
        name: "deploy",
        version: 1,
        description: "deployment record",
        schema: {
          type: "object",
          required: ["sha"],
          properties: { sha: { type: "string" } },
        },
      },
      signal,
    );
    expect(created.created).toBe(true);
    const afterCreateCalls = rowsCalls;

    // Repeated schema("deploy@1") reads serve in O(1) with ZERO additional tracker reads.
    for (let i = 0; i < 10; i += 1) {
      const read = await routes.schema(CALLER, { id: "deploy@1" }, signal);
      expect(read.schema.id).toBe("deploy@1");
      expect(read.schema.description).toBe("deployment record");
    }
    expect(rowsCalls).toBe(afterCreateCalls);

    // A cold route bundle over the same store populates cache on first schema() read,
    // then serves subsequent reads with zero extra tracker reads.
    const restarted = createSchemaRoutes({ store }).routes;
    const beforeColdRead = rowsCalls;
    const firstCold = await restarted.schema(
      CALLER,
      { id: "deploy@1" },
      signal,
    );
    expect(firstCold.schema.id).toBe("deploy@1");
    expect(rowsCalls).toBe(beforeColdRead + 1);

    const secondCold = await restarted.schema(
      CALLER,
      { id: "deploy@1" },
      signal,
    );
    expect(secondCold.schema.id).toBe("deploy@1");
    expect(rowsCalls).toBe(beforeColdRead + 1);
  });
});
