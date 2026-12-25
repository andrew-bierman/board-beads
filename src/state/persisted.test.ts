import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HttpError } from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { type BoardStore, createBoardStore } from "../routes/threads.ts";
import {
  createPersistedStore,
  createSchemaRegistry,
  type PersistedStore,
} from "./persisted.ts";

/** The persisted route state over a real tracker: what it stores, and how it holds up. */

interface StoredDocument {
  id: string;
  metadata: Record<string, unknown>;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error.code;
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe("persisted state (real tracker)", () => {
  let fixture: BdFixture;
  let store: BoardStore;
  let state: PersistedStore;

  beforeAll(async () => {
    fixture = await createBdFixture();
    store = createBoardStore({ dir: fixture.dir });
    state = createPersistedStore(store);
  }, 180_000);

  afterAll(() => fixture?.close());

  /** A kind's documents as the tracker holds them. */
  const documentsOf = async (kind: string): Promise<StoredDocument[]> => {
    const rows = await store.rows(["list", "--label", `bb.state=${kind}`]);
    return rows.map((row) => ({
      id: row.issue.id,
      metadata: row.issue.metadata as Record<string, unknown>,
    }));
  };

  const recordsIn = (document: StoredDocument): Record<string, unknown> =>
    document.metadata["bb.records"] as Record<string, unknown>;

  const rewriteRecords = async (
    document: StoredDocument,
    records: Record<string, unknown>,
  ): Promise<void> => {
    const metadata = { ...document.metadata, "bb.records": records };
    const run = await fixture.run([
      "update",
      document.id,
      `--metadata=${JSON.stringify(metadata)}`,
      "--json",
    ]);
    expect(run.code).toBe(0);
  };

  test("a kind that outgrows one document continues in another", async () => {
    // Multi-byte text: far under the bound in characters, over it in bytes.
    const note = "記".repeat(700);
    const keys = Array.from({ length: 60 }, (_, i) => `row-${100 + i}`);
    for (let i = 0; i < keys.length; i += 20) {
      await state.putAll(
        "map",
        keys.slice(i, i + 20).map((key) => ({ key, data: { note } })),
      );
    }
    const documents = await documentsOf("map");
    expect(documents.length).toBeGreaterThan(1);
    for (const document of documents) {
      expect(
        Buffer.byteLength(JSON.stringify(document.metadata)),
      ).toBeLessThanOrEqual(56_000);
    }
    expect((await state.list("map")).map((one) => one.key)).toEqual(keys);
    for (const key of ["row-100", "row-159"]) {
      const patched = await state.patch("map", key, (data) => ({
        ...data,
        seen: true,
      }));
      expect(patched.data.seen).toBeTrue();
      expect((await state.get("map", key))?.data).toMatchObject({
        note,
        seen: true,
      });
    }
    // A record that is too large by itself is refused, and changes nothing.
    expect(
      await codeOf(state.put("map", "huge", { note: "記".repeat(20_000) })),
    ).toBe("metadata_too_large");
    expect(await state.list("map")).toHaveLength(60);
  }, 180_000);

  test("a record that outgrows its document moves to one with room", async () => {
    const keys = ["a", "b", "c"];
    await state.putAll(
      "target",
      keys.map((key) => ({ key, data: { note: key.repeat(12_000) } })),
    );
    await state.patch("target", "a", () => ({ note: "a".repeat(40_000) }));
    const held = (await documentsOf("target")).map((one) =>
      Object.keys(recordsIn(one)).sort(),
    );
    expect(held.sort()).toEqual([["a"], ["b", "c"]]);
    expect((await state.get("target", "a"))?.data.note).toBe(
      "a".repeat(40_000),
    );
  }, 180_000);

  test("a dropped record leaves the tracker, with the tombstones before it", async () => {
    await state.putAll("grant", [
      { key: "kept", data: { n: 1 } },
      { key: "dropped", data: { n: 2 } },
    ]);
    const [before] = await documentsOf("grant");
    if (before === undefined) throw new Error("no grant document");
    await rewriteRecords(before, {
      ...recordsIn(before),
      old: { key: "old", n: 0, gone: true },
    });
    expect((await state.list("grant")).map((one) => one.key)).toEqual([
      "dropped",
      "kept",
    ]);
    expect(await state.get("grant", "old")).toBeNull();
    await state.drop("grant", "dropped");
    const [after] = await documentsOf("grant");
    expect(Object.keys(after === undefined ? {} : recordsIn(after))).toEqual([
      "kept",
    ]);
  }, 180_000);

  test("one unreadable record costs only itself, and no second document", async () => {
    await state.putAll("registration", [
      { key: "one", data: { n: 1 } },
      { key: "two", data: { n: 2 } },
    ]);
    const [document] = await documentsOf("registration");
    if (document === undefined) throw new Error("no registration document");
    await rewriteRecords(document, { ...recordsIn(document), two: "garbage" });

    expect((await state.list("registration")).map((one) => one.key)).toEqual([
      "one",
    ]);
    expect(await codeOf(state.get("registration", "two"))).toBe(
      "state_corrupt",
    );
    await state.put("registration", "three", { n: 3 });
    const documents = await documentsOf("registration");
    expect(documents).toHaveLength(1);
    // Kept as it was, for an operator, until its owner writes over it.
    expect(documents.map((one) => recordsIn(one).two)).toEqual(["garbage"]);
    await state.put("registration", "two", { n: 22 });
    expect((await state.get("registration", "two"))?.data.n).toBe(22);
    expect(await documentsOf("registration")).toHaveLength(1);
  }, 180_000);

  test("readers' inboxes that don't decode are an error, never an empty list", async () => {
    await state.put("reader_inbox", "reader", { n: 1 });
    const [document] = await documentsOf("reader_inbox");
    if (document === undefined) throw new Error("no reader_inbox document");
    await rewriteRecords(document, "garbage" as never);
    expect(await codeOf(state.list("reader_inbox"))).toBe("state_corrupt");
    // A queue goes on without its unreadable document.
    await state.put("inbox", "event", { n: 1 });
    const [queue] = await documentsOf("inbox");
    if (queue === undefined) throw new Error("no inbox document");
    await rewriteRecords(queue, "garbage" as never);
    expect(await state.list("inbox")).toEqual([]);
  }, 180_000);

  test("a registered schema version that doesn't decode is never registered over", async () => {
    const registry = createSchemaRegistry(store);
    const version = {
      name: "plan",
      version: 1,
      description: null,
      schema: { type: "object" },
      by: "board:client",
    };
    await registry.register(version);
    const [document] = await documentsOf("schema");
    if (document === undefined) throw new Error("no schema document");
    await rewriteRecords(document, { "plan@1": { key: "plan@1", name: 7 } });
    expect(
      await codeOf(
        registry.register({ ...version, schema: { type: "string" } }),
      ),
    ).toBe("state_corrupt");
    const next = await registry.register({ ...version, version: 2 });
    expect(next.created).toBeTrue();
  }, 180_000);

  test("settled queue records are let go of", async () => {
    await state.putAll("match", [
      { key: "waiting", data: { owner: "o", cursor: "2", done: false } },
      { key: "settled", data: { owner: "o", cursor: "1", done: false } },
    ]);
    await state.patch("match", "settled", (data) => ({ ...data, done: true }));
    const [matches] = await documentsOf("match");
    expect(
      Object.keys(matches === undefined ? {} : recordsIn(matches)),
    ).toEqual(["waiting"]);

    // Inbox events stay whole for a while, then only as what a retry finds.
    await state.putAll(
      "inbox",
      Array.from({ length: 260 }, (_, i) => ({
        key: `event-${i}`,
        data: { owner: "o", seq: i, done: i !== 0, event: { n: i } },
      })),
    );
    const inbox = await state.list("inbox");
    expect(inbox).toHaveLength(260);
    const whole = inbox.filter((one) => one.data.event !== undefined);
    expect(whole).toHaveLength(201); // the newest settled 200, and the one waiting
    expect(whole.some((one) => one.key === "event-0")).toBeTrue();
    expect(whole.some((one) => one.key === "event-259")).toBeTrue();
    expect(whole.some((one) => one.key === "event-1")).toBeFalse();
  }, 180_000);
});
