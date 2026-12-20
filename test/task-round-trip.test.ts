import { expect, test } from "bun:test";
import { join } from "node:path";
import { board, type Board } from "@vercel/board";
import { beads } from "../src/backend.ts";
import {
  type BdFixture,
  createBdFixture,
  fixtureEngine,
} from "./helpers/bd-fixture.ts";

/** bd's own JSONL export and import; br keeps its JSONL in step by itself. */
const bdOnly = fixtureEngine() === "bd" ? test : test.skip;

const CHANNEL = "task-round-trip";

async function runBd(fixture: BdFixture, args: string[]): Promise<string> {
  const { code, stdout, stderr } = await fixture.run(args);
  if (code !== 0) {
    const { major, minor, patch } = fixture.version;
    throw new Error(
      `bd ${major}.${minor}.${patch} ${args.join(" ")} exited ${code}\n${stderr}${stdout}`,
    );
  }
  return stdout;
}

function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id.localeCompare(right.id);
}

async function nativeTasks(fixture: BdFixture, ids: string[]) {
  const stdout = await runBd(fixture, [
    "list",
    "--all",
    "--id",
    ids.join(","),
    "--json",
  ]);
  const issues = JSON.parse(stdout) as Array<{ id: string; status: string }>;
  return issues.map(({ id, status }) => ({ id, status })).sort(compareIds);
}

async function boardTasks(team: Board) {
  const { tasks } = await team.tasks.list({ channel: CHANNEL, state: "all" });
  return tasks
    .map(({ message }) => ({ id: message.id, state: message.task?.state }))
    .sort(compareIds);
}

bdOnly(
  "preserves ready and completed task IDs and states across a Beads JSONL round trip",
  async () => {
    const source = await createBdFixture();
    try {
      const team = board({
        backend: beads({ dir: source.dir, bdPath: source.bdPath }),
      });
      const ready = await team.tasks.create(CHANNEL, {
        text: "Ready to claim",
      });
      const done = await team.tasks.create(CHANNEL, { text: "Completed work" });
      const claim = await team.tasks.claim(done.task.id, { lease: 60 });
      await claim.complete();

      const expected = [
        { id: ready.task.id, state: "ready" as const },
        { id: done.task.id, state: "completed" as const },
      ].sort(compareIds);
      expect(ready.task.id).not.toBe(done.task.id);
      const ids = expected.map(({ id }) => id);
      const sourceBoard = await boardTasks(team);
      expect(sourceBoard, "source Board task list").toEqual(expected);
      const sourceNative = await nativeTasks(source, ids);
      expect(sourceNative, "source bd list").toEqual(
        ids.map((id) => ({ id, status: expect.any(String) })),
      );

      const jsonl = join(source.root, "issues.jsonl");
      await runBd(source, ["export", "-o", jsonl]);

      const destination = await createBdFixture();
      try {
        await runBd(destination, ["import", jsonl]);
        const restored = board({
          backend: beads({ dir: destination.dir, bdPath: destination.bdPath }),
        });
        const restoredNative = await nativeTasks(destination, ids);
        const restoredBoard = await boardTasks(restored);
        expect(restoredNative, "destination bd list").toEqual(sourceNative);
        expect(restoredBoard, "destination Board task list").toEqual(
          sourceBoard,
        );
      } finally {
        destination.close();
      }
    } finally {
      source.close();
    }
  },
  180_000,
);
