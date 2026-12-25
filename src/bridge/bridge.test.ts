import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";
import { bridge, type BridgeReport } from "./bridge.ts";
import { boardAt } from "./connect.ts";
import { fileState, memoryState } from "./state.ts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/**
 * The bridge against two real boards: a `beads()` board over a fixture
 * tracker (bd, or br with `BB_ENGINE=br`) and `@vercel/board`'s own `local()`
 * backend, as the remote. Nothing is mocked: every write goes through the
 * protocol's sync routes on both sides. Each test owns a channel, so the two
 * boards are shared.
 */

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Scratch dir under ~/.cache. Runners do not create that directory. */
function scratchDir(prefix: string): string {
  const root = join(homedir(), ".cache");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, prefix));
}

/** Live texts of a channel, oldest first, deleted messages left out. */
async function texts(on: Board, channel: string): Promise<string[]> {
  const page = await on.channel(channel).messages({ limit: 500 });
  return page.messages.filter((m) => !m.deleted).map((m) => m.text);
}

async function messageWith(on: Board, channel: string, text: string) {
  const page = await on.channel(channel).messages({ limit: 500 });
  const found = page.messages.find((m) => m.text === text && !m.deleted);
  if (found === undefined) throw new Error(`no "${text}" in ${channel}`);
  return found;
}

const moved = (report: BridgeReport): number =>
  report.toRemote.delivered + report.toLocal.delivered;

const failures = (report: BridgeReport) => [
  ...report.toRemote.failures,
  ...report.toLocal.failures,
];

describe("bridge between a beads board and a remote board", () => {
  let fixture: BdFixture;
  let localBoard: Board;
  let remoteBoard: Board;

  const bridgeFor = (
    channel: string,
    extra: Partial<Parameters<typeof bridge>[0]> = {},
  ) =>
    bridge({
      local: localBoard,
      remote: remoteBoard,
      channels: [channel],
      waitSeconds: 1,
      ...extra,
    });

  beforeAll(async () => {
    fixture = await createBdFixture();
    localBoard = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
    remoteBoard = board({ backend: local({ memory: true }) });
  }, 300_000);

  afterAll(() => {
    fixture?.close();
  });

  test("carries posts and replies both ways, and a second pass moves nothing", async () => {
    const channel = "two-way";
    const sync = bridgeFor(channel);
    const mine = await localBoard.post(channel, "from local");
    await remoteBoard.post(channel, "from remote");

    const first = await sync.once();
    expect(first.toRemote.delivered).toBe(1);
    expect(first.toLocal.delivered).toBe(1);
    expect(failures(first)).toEqual([]);
    expect(await texts(remoteBoard, channel)).toEqual(
      expect.arrayContaining(["from local", "from remote"]),
    );
    expect(await texts(localBoard, channel)).toEqual(
      expect.arrayContaining(["from local", "from remote"]),
    );

    // The copies say where they came from.
    const copy = await messageWith(remoteBoard, channel, "from local");
    expect(copy.from).toBe("bridge");
    expect((await messageWith(localBoard, channel, "from remote")).from).toBe(
      "bridge",
    );

    // A reply written on each side, into the thread the other side's message started.
    const theirs = await messageWith(localBoard, channel, "from remote");
    await remoteBoard.reply(copy.id, "reply on remote");
    await localBoard.reply(theirs.id, "reply on local");
    await localBoard.reply(mine.id, "second local reply");

    const second = await sync.once();
    expect(second.toRemote.delivered).toBe(2);
    expect(second.toLocal.delivered).toBe(1);
    expect(failures(second)).toEqual([]);

    const localThread = await localBoard.thread(mine.id);
    expect(localThread.replies.map((m) => m.text)).toEqual(
      expect.arrayContaining(["reply on remote", "second local reply"]),
    );
    const remoteThread = await remoteBoard.thread(copy.id);
    expect(remoteThread.replies.map((m) => m.text)).toEqual(
      expect.arrayContaining(["reply on remote", "second local reply"]),
    );
    expect(await texts(remoteBoard, channel)).toContain("reply on local");

    // Nothing echoes: the bridge's own writes are seen and left alone.
    const before = {
      local: (await texts(localBoard, channel)).length,
      remote: (await texts(remoteBoard, channel)).length,
    };
    for (let pass = 0; pass < 3; pass += 1) {
      const quiet = await sync.once();
      expect(moved(quiet)).toBe(0);
      expect(failures(quiet)).toEqual([]);
    }
    expect((await texts(localBoard, channel)).length).toBe(before.local);
    expect((await texts(remoteBoard, channel)).length).toBe(before.remote);
  }, 600_000);

  test("a replay from nothing creates nothing, and a missing receipt is written", async () => {
    const channel = "replay";
    const post = await localBoard.post(
      channel,
      "crashed between import and receipt",
    );
    // The import landed and the process died before its receipt.
    await remoteBoard.register({
      watch: {},
      sync: [{ key: "bridge", platform: "board" }],
    });
    await remoteBoard.syncImport({
      op: "post",
      from: "bridge",
      author: {
        id: "bridge:user:x",
        handle: "x",
        name: "X",
        avatar: null,
        isBot: false,
      },
      channel,
      text: "crashed between import and receipt",
      origin: {
        channel: "bridge:local",
        thread: `bridge:local:${post.id}`,
        subthread: null,
        message: post.id,
        context: null,
      },
      id: `bridge:local:${post.id}`,
    });

    const first = await bridgeFor(channel, { state: memoryState() }).once();
    expect(first.toRemote.delivered).toBe(0);
    expect(first.toRemote.duplicates).toBe(1);
    expect(
      (await texts(remoteBoard, channel)).filter(
        (t) => t === "crashed between import and receipt",
      ),
    ).toHaveLength(1);
    const copies = await localBoard.syncCopies([post.id]);
    expect(Object.keys(copies[post.id] ?? {})).toHaveLength(1);

    // Lose the cursors entirely: the whole history comes round again and does nothing.
    const again = await bridgeFor(channel, { state: memoryState() }).once();
    expect(moved(again)).toBe(0);
    expect(failures(again)).toEqual([]);
    expect(
      (await texts(remoteBoard, channel)).filter(
        (t) => t === "crashed between import and receipt",
      ),
    ).toHaveLength(1);
  }, 600_000);

  test("edits, deletes and reactions cross both ways without echoing", async () => {
    const channel = "changes";
    const sync = bridgeFor(channel);
    const root = await localBoard.post(channel, "draft");
    await sync.once();
    const copy = await messageWith(remoteBoard, channel, "draft");

    await localBoard.edit(root.id, "final");
    await localBoard.react(root.id, "eyes");
    const out = await sync.once();
    expect(out.toRemote.delivered).toBe(2);
    expect((await remoteBoard.thread(copy.id)).message.text).toBe("final");
    expect(
      (await remoteBoard.thread(copy.id)).message.reactions,
    ).toHaveProperty("eyes");

    // The same edit on the other side is a no-op, not a bounce.
    await remoteBoard.react(copy.id, "party");
    const back = await sync.once();
    expect(back.toLocal.delivered).toBe(1);
    expect((await localBoard.thread(root.id)).message.reactions).toHaveProperty(
      "party",
    );
    expect(moved(await sync.once())).toBe(0);

    await remoteBoard.delete(copy.id);
    const gone = await sync.once();
    expect(gone.toLocal.delivered).toBe(1);
    expect((await localBoard.thread(root.id)).message.deleted).toBe(true);
    expect(moved(await sync.once())).toBe(0);
    expect(failures(gone)).toEqual([]);
  }, 600_000);

  test("a person's edit of a message the bridge brought in still crosses back", async () => {
    const channel = "edit-a-copy";
    const sync = bridgeFor(channel);
    await remoteBoard.post(channel, "written on the remote");
    await sync.once();
    // The local copy is the bridge's import; a person editing it is not an echo.
    const copy = await messageWith(
      localBoard,
      channel,
      "written on the remote",
    );
    expect(copy.from).toBe("bridge");
    await localBoard.edit(copy.id, "corrected locally");
    await localBoard.react(copy.id, "eyes");
    const report = await sync.once();
    expect(report.toRemote.delivered).toBe(2);
    expect(failures(report)).toEqual([]);
    const original = await messageWith(
      remoteBoard,
      channel,
      "corrected locally",
    );
    expect(original.from).toBeNull();
    expect(
      (await remoteBoard.thread(original.id)).message.reactions,
    ).toHaveProperty("eyes");
    expect(moved(await sync.once())).toBe(0);
  }, 600_000);

  test("concurrent edits settle on the later one, from either side", async () => {
    const channel = "conflict";
    const sync = bridgeFor(channel);
    const root = await localBoard.post(channel, "start");
    await sync.once();
    const copy = await messageWith(remoteBoard, channel, "start");

    // The remote edit comes later: it wins on both boards.
    await localBoard.edit(root.id, "local says");
    await sleep(2_100);
    await remoteBoard.edit(copy.id, "remote says");
    const first = await sync.once();
    expect(first.toRemote.superseded).toBe(1);
    expect(first.toLocal.delivered).toBe(1);
    expect((await localBoard.thread(root.id)).message.text).toBe("remote says");
    expect((await remoteBoard.thread(copy.id)).message.text).toBe(
      "remote says",
    );
    expect(moved(await sync.once())).toBe(0);

    // And when the local edit is the later one, it wins.
    await remoteBoard.edit(copy.id, "remote again");
    await sleep(2_100);
    await localBoard.edit(root.id, "local again");
    const second = await sync.once();
    expect(second.toLocal.superseded).toBe(1);
    expect((await localBoard.thread(root.id)).message.text).toBe("local again");
    expect((await remoteBoard.thread(copy.id)).message.text).toBe(
      "local again",
    );
    expect(moved(await sync.once())).toBe(0);
  }, 600_000);

  test("a file travels with its message, and labels without the board's own", async () => {
    const channel = "files";
    const sync = bridgeFor(channel);
    const bytes = new TextEncoder().encode("the log, in full");
    const file = await localBoard.upload({
      data: bytes,
      name: "run.log",
      type: "text/plain",
    });
    await localBoard.post(channel, {
      text: "see attached",
      attachments: [file],
      labels: { topic: "ci" },
    });
    const report = await sync.once();
    expect(report.toRemote.delivered).toBe(1);
    expect(failures(report)).toEqual([]);

    const copy = await messageWith(remoteBoard, channel, "see attached");
    expect(copy.labels.topic).toBe("ci");
    expect(copy.attachments).toHaveLength(1);
    const stored = copy.attachments[0];
    expect(stored?.name).toBe("run.log");
    const body = await remoteBoard.download(stored?.id ?? "");
    expect(new Uint8Array(await body.arrayBuffer())).toEqual(bytes);
  }, 600_000);

  test("a message kept on its board stays there, and its edits are not failures", async () => {
    const channel = "private";
    const sync = bridgeFor(channel);
    const secret = await localBoard.post(channel, {
      text: "stays here",
      noSync: true,
    });
    await localBoard.edit(secret.id, "still stays here");
    const report = await sync.once();
    expect(moved(report)).toBe(0);
    expect(failures(report)).toEqual([]);
    expect(await texts(remoteBoard, channel)).toEqual([]);
  }, 600_000);

  test("starting from now leaves history, and a reply in an old thread brings its root", async () => {
    const channel = "from-now";
    const old = await localBoard.post(channel, "before the bridge");
    const sync = bridgeFor(channel, { since: "now" });
    expect(moved(await sync.once())).toBe(0);
    expect(await texts(remoteBoard, channel)).toEqual([]);

    await localBoard.reply(old.id, "after the bridge");
    const report = await sync.once();
    // The old root rides along with the reply, as one carried event.
    expect(report.toRemote.delivered).toBe(1);
    expect(await texts(remoteBoard, channel)).toEqual([
      "before the bridge",
      "after the bridge",
    ]);
  }, 600_000);

  test("a channel map carries a local path to another remote path", async () => {
    const sync = bridge({
      local: localBoard,
      remote: remoteBoard,
      channels: { "mapped-local": "mapped/remote" },
      waitSeconds: 1,
    });
    await localBoard.post("mapped-local", "over the map");
    await remoteBoard.post("mapped/remote", "and back");
    const report = await sync.once();
    expect(moved(report)).toBe(2);
    expect(await texts(remoteBoard, "mapped/remote")).toContain("over the map");
    expect(await texts(localBoard, "mapped-local")).toContain("and back");
  }, 600_000);

  test("run keeps both boards in step until it is stopped", async () => {
    const channel = "live";
    const sync = bridgeFor(channel);
    const stop = new AbortController();
    const running = sync.run(stop.signal);
    try {
      await localBoard.post(channel, "live from local");
      await remoteBoard.post(channel, "live from remote");
      const deadline = Date.now() + 90_000;
      let arrived = false;
      while (!arrived && Date.now() < deadline) {
        const there = await texts(remoteBoard, channel);
        const here = await texts(localBoard, channel);
        arrived =
          there.includes("live from local") &&
          here.includes("live from remote");
        if (!arrived) await sleep(500);
      }
      expect(arrived).toBe(true);
    } finally {
      stop.abort();
      await running;
    }
    // Stopped for good: the loops took nothing more.
    await localBoard.post(channel, "after stop");
    await sleep(2_500);
    expect(await texts(remoteBoard, channel)).not.toContain("after stop");
  }, 600_000);

  test("cursors kept in a file survive a restart", async () => {
    const channel = "restart";
    const dir = scratchDir("board-beads-bridge-");
    try {
      const path = join(dir, "cursors.json");
      await localBoard.post(channel, "one");
      const first = await bridgeFor(channel, { state: fileState(path) }).once();
      expect(first.toRemote.delivered).toBe(1);
      expect(
        Object.keys(JSON.parse(readFileSync(path, "utf8"))),
      ).not.toHaveLength(0);

      await localBoard.post(channel, "two");
      const second = await bridgeFor(channel, {
        state: fileState(path),
      }).once();
      // Only what came after the saved cursor is read at all.
      expect(second.toRemote.delivered).toBe(1);
      expect(second.toRemote.duplicates).toBe(0);
      expect(await texts(remoteBoard, channel)).toEqual(["one", "two"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);

  test("a cursor the board refuses starts the feed over instead of stopping it", async () => {
    const channel = "lost-cursor";
    await remoteBoard.post(channel, "still arrives");
    const state = memoryState();
    await state.set(`bridge|remote>local|${channel}`, "not-a-cursor");
    const report = await bridgeFor(channel, { state }).once();
    expect(report.toLocal.delivered).toBe(1);
    expect(await texts(localBoard, channel)).toEqual(["still arrives"]);
    expect(moved(await bridgeFor(channel, { state }).once())).toBe(0);
  }, 600_000);
});

describe("bridge to a board over HTTP", () => {
  let fixture: BdFixture;
  let localBoard: Board;
  let server: ReturnType<typeof Bun.serve>;
  let remoteBoard: Board;
  let served: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    localBoard = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
    served = board({
      backend: local({ memory: true }),
      authenticate: () => ({
        id: "vercel:user:bridge",
        kind: "person" as const,
        handle: "bridge",
      }),
    });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (request) => served.fetch(request),
    });
    delete process.env.BOARD_TOKEN;
    remoteBoard = boardAt(`http://127.0.0.1:${server.port}`);
  }, 300_000);

  afterAll(() => {
    server?.stop(true);
    fixture?.close();
  });

  test("syncs with a remote reached by its URL", async () => {
    const channel = "over-http";
    const sync = bridge({
      local: localBoard,
      remote: remoteBoard,
      channels: [channel],
      waitSeconds: 1,
    });
    const mine = await localBoard.post(channel, "hello over http");
    await remoteBoard.post(channel, "hello from the url");
    const report = await sync.once();
    expect(report.toRemote.delivered).toBe(1);
    expect(report.toLocal.delivered).toBe(1);
    expect(failures(report)).toEqual([]);
    expect(await texts(remoteBoard, channel)).toContain("hello over http");
    expect(await texts(localBoard, channel)).toContain("hello from the url");

    await localBoard.reply(mine.id, "a reply, over http");
    expect((await sync.once()).toRemote.delivered).toBe(1);
    expect(moved(await sync.once())).toBe(0);
  }, 600_000);
  test("the CLI makes one pass between a tracker and a board at a URL", async () => {
    const channel = "from-the-cli";
    await localBoard.post(channel, "sent by the cli");
    await remoteBoard.post(channel, "waiting on the url");
    const dir = scratchDir("board-beads-cli-");
    try {
      const env = { ...process.env };
      delete env.BOARD_TOKEN;
      const run = Bun.spawn(
        [
          "bun",
          "src/bridge/cli.ts",
          "sync",
          "--once",
          "--dir",
          fixture.dir,
          "--remote",
          `http://127.0.0.1:${server.port}`,
          "--channel",
          channel,
          "--state",
          join(dir, "state.json"),
        ],
        { env, stdout: "pipe", stderr: "pipe", cwd: process.cwd() },
      );
      const [code, err] = await Promise.all([
        run.exited,
        new Response(run.stderr).text(),
      ]);
      expect(err).toContain("toRemote: 1 delivered");
      expect(err).toContain("toLocal: 1 delivered");
      expect(code).toBe(0);
      expect(await texts(remoteBoard, channel)).toContain("sent by the cli");
      expect(await texts(localBoard, channel)).toContain("waiting on the url");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);

  test("an expired token stops a pass and loses nothing", async () => {
    const channel = "expired-token";
    let expired = false;
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (request) =>
        // Reads still pass, so the pass reaches the import before it is refused.
        expired && request.method !== "GET"
          ? Response.json(
              { error: { code: "unauthenticated", message: "token expired" } },
              { status: 401 },
            )
          : served.fetch(request),
    });
    const saved = process.env.BOARD_TOKEN;
    process.env.BOARD_TOKEN = "test-token";
    try {
      const sync = bridge({
        local: localBoard,
        remote: boardAt(`http://127.0.0.1:${gate.port}`),
        channels: [channel],
        waitSeconds: 1,
      });
      await sync.once();
      await localBoard.post(channel, "written while the token was expired");
      expired = true;
      await expect(sync.once()).rejects.toMatchObject({ status: 401 });
      expired = false;
      expect((await sync.once()).toRemote.delivered).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.BOARD_TOKEN;
      else process.env.BOARD_TOKEN = saved;
      gate.stop(true);
    }
  }, 600_000);

  test("a file the board can't take just now is retried, not left out", async () => {
    const channel = "file-retry";
    let away = false;
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (request) =>
        away && new URL(request.url).pathname.includes("attachments")
          ? Response.json(
              { error: { code: "forbidden", message: "away" } },
              { status: 503 },
            )
          : served.fetch(request),
    });
    try {
      const sync = bridge({
        local: localBoard,
        remote: boardAt(`http://127.0.0.1:${gate.port}`),
        channels: [channel],
        waitSeconds: 1,
      });
      await sync.once();
      const file = await localBoard.upload({
        data: new TextEncoder().encode("bytes"),
        name: "note.txt",
        type: "text/plain",
      });
      await localBoard.post(channel, {
        text: "with a file",
        attachments: [file.id],
      });
      away = true;
      await expect(sync.once()).rejects.toThrow();
      away = false;
      expect((await sync.once()).toRemote.delivered).toBe(1);
      const copy = await messageWith(remoteBoard, channel, "with a file");
      expect(copy.attachments.map((one) => one.name)).toEqual(["note.txt"]);
    } finally {
      gate.stop(true);
    }
  }, 600_000);
});

describe("file state", () => {
  test("two overlapping cursor writes both stay in the file", async () => {
    const dir = scratchDir("board-beads-state-");
    try {
      const path = join(dir, "cursors.json");
      const state = fileState(path);
      await Promise.all([state.set("local", "1"), state.set("remote", "2")]);
      const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
      expect(saved).toEqual({ local: "1", remote: "2" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cursor whose write failed is written the next time", async () => {
    const dir = scratchDir("board-beads-state-");
    try {
      const path = join(dir, "sub", "cursors.json");
      const state = fileState(path);
      expect(await state.get("local")).toBeNull();
      // A file stands where the directory belongs, then doesn't.
      writeFileSync(join(dir, "sub"), "");
      await expect(state.set("local", "1")).rejects.toThrow();
      rmSync(join(dir, "sub"));
      await state.set("local", "1");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ local: "1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a state file that isn't JSON is named in the error", async () => {
    const dir = scratchDir("board-beads-state-");
    try {
      const path = join(dir, "cursors.json");
      writeFileSync(path, '{"local": "1');
      await expect(fileState(path).get("local")).rejects.toThrow(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
