import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { board, BoardError, type Board } from "@vercel/board";
import { beads } from "../backend.ts";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";

describe("typing routes (real bd)", () => {
  let fixture: BdFixture;
  let team: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    team = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
  }, 120_000);

  afterAll(() => {
    fixture?.close();
  });

  test("tracks status, replaces without status, orders by start, clears on post, and expires", async () => {
    const root = await team.post("typing-test", "thread for typing");
    const other = team.as("worker");

    expect(await team.listTyping({ channel: "typing-test" })).toEqual([]);

    await team.typing(root.id, "thinking...", { lease: 10 });
    const first = await team.listTyping({ channel: "typing-test" });
    expect(first).toHaveLength(1);
    expect(first[0]?.actor.id).toBe("board:client");
    expect(first[0]?.status).toBe("thinking...");

    // Second actor starts after first; refreshing first keeps start order and clears status when omitted.
    await other.typing(root.id, "running tests", { lease: 10 });
    await team.typing(root.id, undefined, { lease: 10 });
    const both = await team.listTyping({ channel: "typing-test" });
    expect(both.map((t) => t.actor.id)).toEqual([
      "board:client",
      "board:client:worker",
    ]);
    expect("status" in (both[0] ?? {})).toBeFalse();
    expect(both[1]?.status).toBe("running tests");

    // Posting ends typing for that actor immediately.
    await team.reply(root.id, "done thinking");
    const afterPost = await team.listTyping({ channel: "typing-test" });
    expect(afterPost.map((t) => t.actor.id)).toEqual(["board:client:worker"]);

    // Short lease expires and wakes a waiting listTyping stream.
    const stop = new AbortController();
    const stream = team.listTyping(
      { channel: "typing-test" },
      { signal: stop.signal },
    );
    try {
      await other.typing(root.id, "finishing", { lease: 1 });
      let sawGone = false;
      for await (const list of stream) {
        if (list.length === 0) {
          sawGone = true;
          break;
        }
      }
      expect(sawGone).toBeTrue();
    } finally {
      stop.abort();
    }
  }, 120_000);

  test("enforces post permission to type and read permission to see typing", async () => {
    const root = await team.post("typing-perm", "gated typing");
    const reader = team.as(null, { can: "typing-perm=read" });
    const outsider = team.as(null, { can: "other=read" });

    let refused: unknown;
    try {
      await reader.typing(root.id, undefined, { lease: 5 });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(BoardError);
    expect((refused as BoardError).status).toBe(403);

    await team.typing(root.id, "hello", { lease: 10 });
    expect(await reader.listTyping({ channel: "typing-perm" })).toHaveLength(1);
    expect(await outsider.listTyping()).toEqual([]);
  }, 120_000);
});
