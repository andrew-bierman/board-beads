/**
 * Reconcile mode against a real tracker (no mocks): a change made around the
 * backend — a direct bd/br command with no journaling — reaches the event
 * feed when the board runs with `writers: "reconcile"`, and only then.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { board, type Board, type BoardEventView } from "@vercel/board";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";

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

  afterAll(() => {
    fixture?.close();
    single?.close();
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
});
