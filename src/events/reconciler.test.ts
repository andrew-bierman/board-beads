/**
 * Reconcile mode against a real tracker (no mocks): a change made around the
 * backend — a direct bd/br command with no journaling — reaches the event
 * feed when the board runs with `writers: "reconcile"`, and only then.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, type Board, type BoardEventView } from "@vercel/board";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";
import { BdTransport } from "../bd/transport.ts";
import { createLabels } from "../model/labels.ts";
import { createMetadataCodec } from "../model/metadata.ts";
import { createEventRoutes } from "../routes/events.ts";
import { createReconciler } from "./reconciler.ts";

/** The events after `after` until one matches, or null once `ms` pass. */
async function nextMatching(
  team: Board,
  after: string,
  match: (event: BoardEventView) => boolean,
  ms: number,
): Promise<BoardEventView | null> {
  const deadline = Date.now() + ms;
  let cursor = after;
  while (Date.now() < deadline) {
    const event = await team.wait(
      { after: cursor },
      { timeout: Math.max(1, deadline - Date.now()) },
    );
    if (event === null) return null;
    if (match(event)) return event;
    cursor = event.cursor;
  }
  return null;
}

/** The newest cursor the feed has: where a read for what comes next starts. */
async function headOf(team: Board, id: string): Promise<string> {
  const posted = await nextMatching(
    team,
    "0",
    (event) => event.type === "message.posted" && event.message?.id === id,
    120_000,
  );
  if (posted === null) throw new Error(`the post ${id} never reached the feed`);
  return posted.cursor;
}

describe("reconcile writer mode (real tracker)", () => {
  let fixture: BdFixture;
  let single: BdFixture;
  const more: BdFixture[] = [];

  afterAll(() => {
    fixture?.close();
    single?.close();
    for (const one of more) one.close();
  });

  test("carries an out-of-band edit and label into the feed as their events", async () => {
    fixture = await createBdFixture();
    const team = board({
      backend: beads({
        dir: fixture.dir,
        timeoutMs: 120_000,
        writers: "reconcile",
        reconcileMs: 250,
      }),
    });
    const posted = await team.post("ops", "before the out-of-band edit");
    const after = await headOf(team, posted.id);

    // Around the backend: a direct write, journaled nowhere.
    const labeled = await fixture.run(
      ["label", "add", posted.id, "color=red"],
      { journal: false },
    );
    expect(labeled.code).toBe(0);
    const event = await nextMatching(
      team,
      after,
      (one) => one.type === "labels.changed" && one.message?.id === posted.id,
      120_000,
    );
    expect(event).not.toBeNull();
    expect(event?.message?.labels).toMatchObject({ color: "red" });
  }, 300_000);

  test("a board writing alone never reads a change made around it", async () => {
    single = await createBdFixture();
    const team = board({
      backend: beads({ dir: single.dir, timeoutMs: 120_000 }),
    });
    const posted = await team.post("ops", "single writer");
    const after = await headOf(team, posted.id);
    const labeled = await single.run(
      ["label", "add", posted.id, "color=blue"],
      { journal: false },
    );
    expect(labeled.code).toBe(0);
    const event = await nextMatching(
      team,
      after,
      (one) => one.type === "labels.changed" && one.message?.id === posted.id,
      5_000,
    );
    expect(event).toBeNull();
  }, 300_000);

  /** The tracker's journal rows, as `op` and metadata. */
  async function journal(
    of: BdFixture,
  ): Promise<{ id: string; metadata: Record<string, unknown> }[]> {
    const read = await of.run(["events", "tail", "--since", "0", "--json"]);
    return read.stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => {
        const row = JSON.parse(line) as {
          issue_id: string;
          issue?: { metadata?: Record<string, unknown> } | null;
        };
        return { id: row.issue_id, metadata: row.issue?.metadata ?? {} };
      });
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  test("the board's own writes are never taken for someone else's", async () => {
    const own = await createBdFixture();
    more.push(own);
    const team = board({
      backend: beads({
        dir: own.dir,
        timeoutMs: 120_000,
        writers: "reconcile",
        // Far quicker than the poller's idle cadence.
        reconcileMs: 20,
      }),
    });
    for (let i = 0; i < 4; i += 1) {
      const posted = await team.post("ops", `post ${i}`);
      await team.react(posted.id, "eyes");
      await sleep(700);
    }
    const stamped = (await journal(own)).filter(
      (row) => row.metadata["bb.rc"] !== undefined,
    );
    expect(stamped).toEqual([]);
  }, 300_000);

  test("a created stamp left standing by a killed board is cleared, not said again", async () => {
    const left = await createBdFixture();
    more.push(left);
    const first = board({
      backend: beads({ dir: left.dir, timeoutMs: 120_000 }),
    });
    const posted = await first.post("ops", "stamped, then killed");
    const stamp = await left.run([
      "update",
      posted.id,
      "--metadata",
      JSON.stringify({ "bb.rc": { op: "created", n: "deadbeef" } }),
      "--json",
    ]);
    expect(stamp.code).toBe(0);
    board({
      backend: beads({
        dir: left.dir,
        timeoutMs: 120_000,
        writers: "reconcile",
        reconcileMs: 250,
      }),
    });
    const deadline = Date.now() + 120_000;
    let last: Record<string, unknown> | undefined;
    do {
      await sleep(250);
      last = (await journal(left)).findLast(
        (row) => row.id === posted.id,
      )?.metadata;
    } while (last?.["bb.rc"] !== undefined && Date.now() < deadline);
    expect(last?.["bb.role"]).toBe("message");
    expect(last?.["bb.rc"]).toBeUndefined();
  }, 300_000);

  test("one message whose stamp is refused doesn't keep the others from the feed", async () => {
    const mixed = await createBdFixture();
    more.push(mixed);
    const writer = board({
      backend: beads({ dir: mixed.dir, timeoutMs: 120_000 }),
    });
    await writer.post("ops", "first");
    await writer.post("ops", "second");
    // In the order a pass meets them, so the refused one comes first.
    const listed = await mixed.run([
      "list",
      "--all",
      "--limit",
      "0",
      "--has-metadata-key",
      "bb.role",
      "--json",
    ]);
    const parsed = JSON.parse(listed.stdout) as
      { id: string }[] | { data: { id: string }[] };
    const ids = (Array.isArray(parsed) ? parsed : parsed.data).map(
      (row) => row.id,
    );
    const rows = await journal(mixed);
    const [refused, carried] = ids.filter((id) =>
      rows.some(
        (row) => row.id === id && row.metadata["bb.role"] === "message",
      ),
    );
    if (refused === undefined || carried === undefined) {
      throw new Error(`two messages expected in ${JSON.stringify(ids)}`);
    }

    // The tracker's own launcher, refusing one message's stamp.
    const launcher = join(mixed.root, "refusing");
    writeFileSync(
      launcher,
      `#!/bin/sh\ncase "$*" in *update*${refused}*) echo refused >&2; exit 1;; esac\nexec '${mixed.bdPath}' "$@"\n`,
    );
    chmodSync(launcher, 0o755);
    const transport = new BdTransport({
      dir: mixed.dir,
      actor: "board-beads",
      bin: launcher,
      brBin: launcher,
      engine: mixed.engine,
      journal: true,
      timeoutMs: 120_000,
    });
    const codec = createMetadataCodec();
    const { poller } = createEventRoutes({
      transport,
      codec,
      labels: createLabels(),
    });
    const reconciler = createReconciler({
      run: (args) => transport.run(args),
      read: (args) => transport.run(args, { omitEnv: ["BD_EVENTS_JOURNAL"] }),
      codec,
      poller,
      systemActor: "board-beads",
    });
    expect(await reconciler.tick()).toBe(0);
    for (const id of [refused, carried]) {
      const labeled = await mixed.run(["label", "add", id, "color=red"], {
        journal: false,
      });
      expect(labeled.code).toBe(0);
    }
    expect(await reconciler.tick()).toBe(0);
    await sleep(1_100);
    const failed = await reconciler.tick().catch((error: unknown) => error);
    await poller.stop();
    expect(failed).toBeInstanceOf(Error);
    const stamped = (await journal(mixed)).filter(
      (row) => row.metadata["bb.rc"] !== undefined,
    );
    expect(stamped.map((row) => row.id)).toEqual([carried]);
  }, 300_000);
});
