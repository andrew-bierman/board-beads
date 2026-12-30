import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  board,
  BoardError,
  HttpError,
  type Board,
  type Caller,
  type ProtocolMethods,
} from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import {
  type BdFixture,
  createBdFixture,
  fixtureEngine,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";

/**
 * What a task comes to when a step of its write fails or the tracker moves
 * under it: every test drives the wired backend on a real tracker. Failures
 * are the tracker's own (a freeze, an outside write), or one bd call refused
 * by the launcher, which hands every other call to the real CLI.
 */

/** Tests that refuse one bd call by its argv, which br's calls don't share. */
const bdOnly = test.skipIf(fixtureEngine() === "br");

const CALLER: Caller = { self: null, origin: {} };
const signal = new AbortController().signal;

let fixture: BdFixture;
let team: Board;
let routes: ProtocolMethods;
let faultPath: string;

beforeAll(async () => {
  fixture = await createBdFixture();
  faultPath = join(fixture.root, "fault");
  const launcher = join(fixture.root, "launcher");
  writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      `if [ -f '${faultPath}' ] && printf '%s' "$*" | grep -qE -f '${faultPath}'; then`,
      '  echo "the disk is full" >&2',
      "  exit 1",
      "fi",
      `exec '${fixture.bdPath}' "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const backend = beads({
    dir: fixture.dir,
    ...(fixture.engine === "br" ? { brPath: launcher } : { bdPath: launcher }),
  });
  routes = backend as unknown as ProtocolMethods;
  team = board({ backend });
  await team.tasks.list({ channel: "boot" });
}, 300_000);

afterAll(() => fixture.close());

/** Run `op` while every bd call whose argv matches `pattern` is refused. */
async function refusing<T>(pattern: string, op: () => Promise<T>): Promise<T> {
  writeFileSync(faultPath, `${pattern}\n`);
  try {
    return await op();
  } finally {
    rmSync(faultPath, { force: true });
  }
}

async function failure(
  promise: Promise<unknown>,
): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BoardError || error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with a protocol error");
}

async function stateOf(id: string): Promise<string | undefined> {
  return (await team.thread(id)).message.task?.state;
}

async function issueCount(): Promise<number> {
  const listed = await fixture.run(["list", "--all", "--limit", "0", "--json"]);
  // Exclude background probeLeaseTtl throwaway issues and internal persisted-state
  // documents (e.g. `board-beads reader_inbox state` written asynchronously by inbox
  // flushes) so issue counts stay deterministic.
  const rows = JSON.parse(listed.stdout) as Array<{
    title?: unknown;
    metadata?: unknown;
  }>;
  return rows.filter((row) => {
    if (
      typeof row.title === "string" &&
      (row.title.startsWith("board-beads lease probe ") ||
        (row.title.startsWith("board-beads ") && row.title.endsWith(" state")))
    ) {
      return false;
    }
    if (
      row.metadata !== null &&
      typeof row.metadata === "object" &&
      !Array.isArray(row.metadata) &&
      (row.metadata as Record<string, unknown>)["bb.role"] === "state"
    ) {
      return false;
    }
    return true;
  }).length;
}

async function setMetadata(
  id: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const wrote = await fixture.run([
    "update",
    id,
    "--metadata",
    JSON.stringify(patch),
    "--json",
  ]);
  expect(wrote.code).toBe(0);
}

async function metadataOf(id: string): Promise<Record<string, unknown>> {
  const shown = await fixture.run(["show", id, "--json"]);
  const parsed = JSON.parse(shown.stdout) as { metadata: unknown }[];
  return parsed[0]?.metadata as Record<string, unknown>;
}

describe("batch authorship", () => {
  test("a batched task is its creator's message, as a single one is", async () => {
    const single = await team.tasks.create("authors", { text: "one" });
    const { tasks } = await routes.createTasks(
      CALLER,
      {
        id: "authored",
        channel: "authors",
        tasks: [{ text: "first" }, { text: "second" }],
      } as Parameters<ProtocolMethods["createTasks"]>[1],
      signal,
    );
    const alone = (await team.thread(single.task.id)).message.by;
    for (const task of tasks) {
      expect((await team.thread(task.id)).message.by).toEqual(alone);
    }
  }, 300_000);
});

describe("task claims", () => {
  test("two workers of one principal never get the same claim", async () => {
    const made = await team.tasks.create("same", { text: "one task" });
    const got = await Promise.all([
      team.tasks.claim({ channel: "same", lease: 60 }),
      team.tasks.claim({ channel: "same", lease: 60 }),
    ]);
    const landed = got.filter((claim) => claim !== null);
    expect(landed).toHaveLength(1);
    expect(landed[0]?.task.id).toBe(made.task.id);
  }, 300_000);

  test("an issue claimed around the board is refused by id and skipped by the queue", async () => {
    const outside = await team.tasks.create("outside", { text: "taken in bd" });
    const free = await team.tasks.create("outside", { text: "still free" });
    const taken = await fixture.run([
      "update",
      outside.task.id,
      "--claim",
      "--json",
    ]);
    expect(taken.code).toBe(0);
    const refused = await failure(team.tasks.claim(outside.task.id));
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("task_claimed");
    const next = await team.tasks.claim({ channel: "outside", lease: 60 });
    expect(next?.task.id).toBe(free.task.id);
  }, 300_000);

  test("an issue closed around the board is finished, and the queue goes on", async () => {
    const closed = await team.tasks.create("shut", { text: "closed in bd" });
    const free = await team.tasks.create("shut", { text: "still open" });
    expect((await fixture.run(["close", closed.task.id])).code).toBe(0);
    const refused = await failure(team.tasks.claim(closed.task.id));
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("task_finished");
    const next = await team.tasks.claim({ channel: "shut", lease: 60 });
    expect(next?.task.id).toBe(free.task.id);
  }, 300_000);

  bdOnly(
    "a claim whose record write fails leaves the task claimable by anyone",
    async () => {
      const made = await team.tasks.create("half", { text: "half claimed" });
      const lost = await refusing("bb\\.claim", () =>
        failure(team.as("first").tasks.claim(made.task.id)),
      );
      expect(lost.status).toBe(503);
      const claim = await team.as("second").tasks.claim(made.task.id);
      expect(claim.task.task?.claim?.actor).toBe("board:client:second");
    },
    300_000,
  );

  bdOnly(
    "a claim stranded in bd by a failed cleanup is taken over",
    async () => {
      const made = await team.tasks.create("strand", { text: "stranded" });
      await refusing("bb\\.claim|^unclaim", () =>
        failure(team.as("first").tasks.claim(made.task.id)),
      );
      const claim = await team.as("second").tasks.claim(made.task.id);
      expect(claim.task.task?.claim?.actor).toBe("board:client:second");
    },
    300_000,
  );

  test("a failed task reopens for any claimer, and can be canceled", async () => {
    const made = await team.tasks.create("again", { text: "fails once" });
    await (await team.as("first").tasks.claim(made.task.id)).fail("no");
    await team.tasks.reopen(made.task.id);
    const claim = await team.as("second").tasks.claim(made.task.id);
    expect(claim.task.task?.claim?.actor).toBe("board:client:second");
    await claim.fail("no again");
    const canceled = await team.tasks.cancel(made.task.id, "enough");
    expect(canceled.task?.state).toBe("canceled");
  }, 300_000);
});

describe("finishing a claimed task", () => {
  bdOnly(
    "a tracker failure is not a lost claim: the retry lands",
    async () => {
      for (const verb of ["complete", "fail", "release", "block"] as const) {
        const made = await team.tasks.create("finish", { text: verb });
        const claim = await team.tasks.claim(made.task.id);
        const failed = await refusing("^(close|unclaim) ", () =>
          failure(claim[verb]("why")),
        );
        expect([verb, failed.status]).toEqual([verb, 503]);
        await claim[verb]("why");
        expect(await stateOf(made.task.id)).not.toBe("claimed");
      }
    },
    480_000,
  );

  bdOnly(
    "a close whose record write failed completes on retry",
    async () => {
      const made = await team.tasks.create("closed", { text: "closed first" });
      const claim = await team.tasks.claim(made.task.id);
      const failed = await refusing('"state":"completed"', () =>
        failure(claim.complete("done")),
      );
      expect(failed.status).toBe(503);
      expect(await stateOf(made.task.id)).toBe("claimed");
      expect((await claim.complete("done")).task?.state).toBe("completed");
    },
    300_000,
  );

  bdOnly(
    "a close whose record never landed is claimable again once its lease ends",
    async () => {
      const made = await team.tasks.create("lapse", { text: "closed, lost" });
      const claim = await team.as("first").tasks.claim(made.task.id);
      await refusing('"state":"completed"', () => failure(claim.complete("x")));
      const stored = (await metadataOf(made.task.id))["bb.claim"] as object;
      const until = new Date(Date.now() - 2_000).toISOString();
      await setMetadata(made.task.id, { "bb.claim": { ...stored, until } });
      const next = await team
        .as("second")
        .tasks.claim(made.task.id, { lease: 60 });
      expect(next.epoch).toBe(claim.epoch + 1);
    },
    300_000,
  );

  bdOnly(
    "a completion readies its waiters though its own stamp is lost",
    async () => {
      const need = await team.tasks.create("stamp", { text: "the need" });
      const waiter = await team.tasks.create("stamp", {
        text: "the waiter",
        needs: [need.task.id],
      });
      const claim = await team.tasks.claim(need.task.id);
      const failed = await refusing("task\\.completed", () =>
        failure(claim.complete()),
      );
      expect(failed.code).toBe("move_not_stamped");
      expect(await stateOf(need.task.id)).toBe("completed");
      expect(await stateOf(waiter.task.id)).toBe("ready");
    },
    300_000,
  );
});

describe("waiting tasks", () => {
  /** A waiter whose need completed while its own ready write was missed. */
  async function missed(channel: string): Promise<string> {
    const need = await team.tasks.create(`${channel}/need`, { text: "need" });
    const waiter = await team.tasks.create(channel, {
      text: "waiter",
      needs: [need.task.id],
    });
    const waiting = (await metadataOf(waiter.task.id))["bb.task"];
    await (await team.tasks.claim(need.task.id)).complete();
    await setMetadata(waiter.task.id, { "bb.task": waiting });
    return waiter.task.id;
  }

  test("a queue claim takes a waiter whose needs have all completed", async () => {
    const id = await missed("missed-queue");
    const claim = await team.tasks.claim({
      channel: "missed-queue",
      lease: 60,
    });
    expect(claim?.task.id).toBe(id);
  }, 300_000);

  test("a claim by id takes a waiter whose needs have all completed", async () => {
    const id = await missed("missed-id");
    expect((await team.tasks.claim(id)).task.task?.state).toBe("claimed");
  }, 300_000);

  test("a task completes once it no longer needs an open one", async () => {
    const [open, freed] = await team.tasks.createMany("freed", [
      { key: "open", text: "stays open" },
      { text: "needs it at first", needs: [{ key: "open" }] },
    ]);
    const changed = await team.tasks.needs(freed?.id ?? "", []);
    expect(changed.task?.state).toBe("ready");
    const done = await (await team.tasks.claim(freed?.id ?? "")).complete();
    expect(done.task?.state).toBe("completed");
    expect(await stateOf(open?.id ?? "")).toBe("ready");
  }, 300_000);
});

describe("task batches", () => {
  test("a bad assignee or an empty text makes none of the tasks", async () => {
    const before = await issueCount();
    for (const bad of [
      { text: "bad assignee", for: "someone:else" },
      { text: "" },
    ]) {
      const refused = await failure(
        routes.createTasks(
          CALLER,
          { channel: "none", tasks: [{ text: "fine" }, bad] },
          signal,
        ),
      );
      expect(refused.status).toBe(400);
    }
    expect(await issueCount()).toBe(before);
  }, 300_000);

  bdOnly(
    "a retry finishes a batch that stopped partway",
    async () => {
      const input = {
        channel: "partway",
        id: "partway-1",
        tasks: [{ text: "lands at once" }, { text: "stopped at first" }],
      };
      const before = await issueCount();
      const failed = await refusing("--description=stopped", () =>
        failure(routes.createTasks(CALLER, input, signal)),
      );
      expect(failed.status).toBe(503);
      const { tasks } = await routes.createTasks(CALLER, input, signal);
      expect(tasks.map((task) => task.text)).toEqual([
        "lands at once",
        "stopped at first",
      ]);
      expect(await issueCount()).toBe(before + 2);
    },
    300_000,
  );

  test("a batch retried at once is made once", async () => {
    const input = {
      channel: "at-once",
      id: "at-once-1",
      tasks: [{ text: "made once" }],
    };
    const [one, two] = await Promise.all([
      routes.createTasks(CALLER, input, signal),
      routes.createTasks(CALLER, input, signal),
    ]);
    expect(two.tasks.map((task) => task.id)).toEqual(
      one.tasks.map((task) => task.id),
    );
  }, 300_000);
});

describe("who a task answers", () => {
  test("a task in an unreadable channel answers as not found", async () => {
    const made = await team.tasks.create("secret/ops", { text: "hidden" });
    const narrowed: Caller = {
      self: null,
      origin: {},
      can: "open=all",
    };
    const id = made.task.id;
    const proof = { id, epoch: 1, token: "none" };
    for (const call of [
      () => routes.cancelTask(narrowed, { id, reason: "x" }, signal),
      () => routes.assignTask(narrowed, { id, for: null }, signal),
      () => routes.setTaskNeeds(narrowed, { id, needs: [] }, signal),
      () => routes.completeTask(narrowed, proof, signal),
      () => routes.renewTask(narrowed, proof, signal),
    ]) {
      const refused = await failure(call());
      expect(refused.status).toBe(404);
      expect(refused.code).toBe("message_not_found");
    }
  }, 300_000);

  test("a profile's retried create answers its own task, which it may change", async () => {
    const author = {
      actor: "vercel:user:u_1+builder",
      principal: "vercel:user:u_1",
      profile: "builder",
    };
    const caller = {
      identity: {
        principal: { id: author.principal, access: FULL_ACCESS },
        author,
        actor: {
          id: author.actor,
          kind: "agent",
          handle: "u1/builder",
          name: "builder",
          avatar: null,
        },
      },
    } as unknown as Caller;
    const input = { channel: "profile", text: "mine", id: "profile-1" };
    const first = await routes.createTask(caller, input, signal);
    const again = await routes.createTask(caller, input, signal);
    expect(again.task.id).toBe(first.task.id);
    expect(first.task.task?.by).toBe(author.actor);
    const held = await routes.blockTask(
      caller,
      { id: first.task.id, reason: "wait" },
      signal,
    );
    expect(held.task.task?.state).toBe("blocked");
  }, 300_000);
});

describe("a tracker frozen for migration", () => {
  bdOnly(
    "every task method answers 503, and the task works after the thaw",
    async () => {
      const made = await team.tasks.create("frozen", { text: "sit still" });
      const id = made.task.id;
      const claim = await team.tasks.claim(id);
      const proof = { id, epoch: claim.epoch, token: claim.token };
      const free = await team.tasks.create("frozen", { text: "unheld" });
      const freeId = free.task.id;
      const calls: Record<string, () => Promise<unknown>> = {
        createTask: () =>
          routes.createTask(CALLER, { channel: "frozen", text: "x" }, signal),
        createTasks: () =>
          routes.createTasks(
            CALLER,
            { channel: "frozen", tasks: [{ text: "x" }] },
            signal,
          ),
        claimTask: () => routes.claimTask(CALLER, { id: freeId }, signal),
        claimReadyTask: () =>
          routes.claimReadyTask(CALLER, { channel: "frozen" }, signal),
        renewTask: () => routes.renewTask(CALLER, proof, signal),
        releaseTask: () => routes.releaseTask(CALLER, proof, signal),
        completeTask: () => routes.completeTask(CALLER, proof, signal),
        failTask: () =>
          routes.failTask(CALLER, { ...proof, reason: "x" }, signal),
        blockTask: () =>
          routes.blockTask(CALLER, { ...proof, reason: "x" }, signal),
        assignTask: () =>
          routes.assignTask(
            CALLER,
            { id: freeId, for: "board:client+one" },
            signal,
          ),
        setTaskNeeds: () =>
          routes.setTaskNeeds(CALLER, { id: freeId, needs: [id] }, signal),
        cancelTask: () =>
          routes.cancelTask(CALLER, { id: freeId, reason: "x" }, signal),
      };
      const marker = join(fixture.dir, ".beads", "MIGRATION-FREEZE");
      writeFileSync(marker, "freeze for test\n");
      try {
        for (const [name, call] of Object.entries(calls)) {
          const refused = await failure(call());
          expect([name, refused.status, refused.code]).toEqual([
            name,
            503,
            "tracker_frozen",
          ]);
        }
      } finally {
        rmSync(marker);
      }
      expect(existsSync(marker)).toBeFalse();
      expect((await claim.complete("thawed")).task?.state).toBe("completed");
    },
    480_000,
  );
});
