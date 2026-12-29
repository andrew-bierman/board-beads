import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, type Caller, type ProtocolMethods } from "@vercel/board";
import { beads, type BeadsBackend } from "../src/backend.ts";
import { type BdFixture, createBdFixture } from "./helpers/bd-fixture.ts";

/**
 * What `beads().close()` leaves behind, on a real tracker: the inbox news it
 * held is written, and nothing it ran on its own writes afterwards.
 */

const CALLER: Caller = { self: null, origin: {} };

let fixture: BdFixture;

beforeAll(async () => {
  fixture = await createBdFixture();
}, 300_000);

afterAll(() => fixture?.close());

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function open(launcher = fixture.bdPath): BeadsBackend {
  return beads({
    dir: fixture.dir,
    timeoutMs: 120_000,
    ...(fixture.engine === "br" ? { brPath: launcher } : { bdPath: launcher }),
  });
}

/** An issue's labels and metadata, read around the backend. */
async function issueOf(
  id: string,
): Promise<{ labels: string[]; metadata: Record<string, unknown> }> {
  const listed = await fixture.run(["list", "--all", "--id", id, "--json"]);
  expect(listed.code).toBe(0);
  const rows = JSON.parse(listed.stdout) as {
    id: string;
    labels?: string[];
    metadata?: Record<string, unknown>;
  }[];
  const row = rows.find((one) => one.id === id);
  if (row === undefined) throw new Error(`no issue ${id} in the tracker`);
  return { labels: row.labels ?? [], metadata: row.metadata ?? {} };
}

describe("beads().close()", () => {
  test("writes the inbox news it still holds", async () => {
    const backend = open();
    const root = await board({ backend })
      .as("writer-close")
      .post("close-inbox", "hey @[board:client:reader-close] before the close");
    // No sleep, and no inbox read: only the close can have written the news.
    await backend.close();

    const next = open();
    try {
      const page = await board({ backend: next })
        .as("reader-close")
        .inbox.items({ limit: 50 });
      const item = page.items.find((one) => one.thread === root.id);
      expect(item?.reasons).toEqual(["mention"]);
      expect(item?.unread).toBe(1);
    } finally {
      await next.close();
    }
  }, 300_000);

  test("makes no tracker call on a board never used, and may be called twice", async () => {
    const calls = join(fixture.root, "close-calls");
    const launcher = join(fixture.root, "close-launcher");
    writeFileSync(
      launcher,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${calls}'`,
        `exec '${fixture.bdPath}' "$@"`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const backend = open(launcher);
    await backend.close();
    await backend.close();
    expect(existsSync(calls)).toBeFalse();
  }, 120_000);

  test("writes no expiry for a claim whose lease ends after it", async () => {
    const backend = open();
    const team = board({ backend });
    const made = await team.tasks.create("close-lease", {
      text: "still claimed after the close",
    });
    const claim = await team.tasks.claim(made.task.id, { lease: 30 });
    // The lease began before the claim answered, so it ends before this.
    const leaseEnd = Date.now() + 30_000;
    await backend.close();
    expect((await issueOf(made.task.id)).labels).toContain(
      "board.task=claimed",
    );

    // Past the end, with room for an expiry's own tracker calls to land.
    await sleep(Math.max(0, leaseEnd - Date.now()) + 15_000);
    const { labels, metadata } = await issueOf(made.task.id);
    expect(labels).toContain("board.task=claimed");
    expect(labels).not.toContain("board.task=ready");
    expect(metadata["bb.claim"]).toMatchObject({ epoch: claim.epoch });
  }, 300_000);

  test("ends a claim that is waiting for a task", async () => {
    const backend = open();
    const team = board({ backend });
    await team.tasks.list({ channel: "close-wait" });
    // The route itself: a client may ask again when a wait comes back empty.
    const waiting = (backend as unknown as ProtocolMethods).claimReadyTask(
      CALLER,
      { channel: "close-wait", lease: 60, wait: 240 },
      new AbortController().signal,
    );
    await sleep(2_000);
    await backend.close();
    const closedAt = Date.now();
    expect(await waiting).toEqual({ task: null });
    expect(Date.now() - closedAt).toBeLessThan(120_000);
  }, 400_000);
});
