import { describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { bridge } from "./bridge.ts";
import { boardAt } from "./connect.ts";
import { memoryState } from "./state.ts";

/**
 * Bridge edges that need no tracker: two in-memory `local()` boards, one of
 * them reached over HTTP when a test needs to refuse a read.
 */

const memoryBoard = () => board({ backend: local({ memory: true }) });

describe("channel mapping", () => {
  test("a path mapped twice on one side is refused", () => {
    const options = { local: memoryBoard(), remote: memoryBoard() };
    expect(() =>
      bridge({ ...options, channels: { a: "shared", b: "shared" } }),
    ).toThrow('the remote channel "shared" is mapped more than once');
    expect(() => bridge({ ...options, channels: ["x", "x"] })).toThrow(
      'the local channel "x" is mapped more than once',
    );
    expect(() =>
      bridge({ ...options, channels: { a: "one", b: "two" } }),
    ).not.toThrow();
  });
});

describe("starting from now", () => {
  test("a read that fails keeps the moment the pass began", async () => {
    const channel = "now-retry";
    const served = board({
      backend: local({ memory: true }),
      authenticate: () => ({
        id: "vercel:user:bridge",
        kind: "person" as const,
        handle: "bridge",
      }),
    });
    let refuse = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (request) =>
        // Only the read that follows a cursor: the one that finds "now" passes.
        refuse && new URL(request.url).search.includes("after=")
          ? Response.json(
              { error: { code: "unavailable", message: "away" } },
              { status: 503 },
            )
          : served.fetch(request),
    });
    const saved = process.env.BOARD_TOKEN;
    process.env.BOARD_TOKEN = "test-token";
    try {
      const remote = boardAt(`http://127.0.0.1:${server.port}`);
      await remote.post(channel, "before the bridge");
      const sync = bridge({
        local: memoryBoard(),
        remote,
        channels: [channel],
        since: "now",
        waitSeconds: 0,
        state: memoryState(),
      });
      await sync.ready();
      refuse = true;
      const failed = sync.once();
      await expect(failed).rejects.toThrow();
      // Written after the first attempt found "now", before the retry.
      refuse = false;
      await remote.post(channel, "written between the attempts");
      const report = await sync.once();
      expect(report.toLocal.delivered).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.BOARD_TOKEN;
      else process.env.BOARD_TOKEN = saved;
      server.stop(true);
    }
  }, 60_000);
});

describe("the sync command's arguments", () => {
  async function sync(...args: string[]) {
    const env = { ...process.env };
    delete env.BOARD_TOKEN;
    const run = Bun.spawn(
      [
        "bun",
        "src/bridge/cli.ts",
        "sync",
        "--remote",
        "http://127.0.0.1:9",
        ...args,
      ],
      { env, stdout: "pipe", stderr: "pipe", cwd: process.cwd() },
    );
    const [code, err] = await Promise.all([
      run.exited,
      new Response(run.stderr).text(),
    ]);
    return { code, err };
  }

  test("a channel named twice is refused, not overwritten", async () => {
    const { code, err } = await sync("-c", "a=one", "-c", "a=two");
    expect(code).toBe(2);
    expect(err).toContain('names "a" more than once');
  });

  test("two channels mapped to one remote path are refused", async () => {
    const { code, err } = await sync("-c", "a=same", "-c", "b=same");
    expect(code).toBe(2);
    expect(err).toContain('more than one channel to "same"');
  });

  test("an empty --wait is refused, not read as zero", async () => {
    const { code, err } = await sync("-c", "a", "--wait", "");
    expect(code).toBe(2);
    expect(err).toContain("--wait is 0 to 300 seconds");
  });
});

describe("running with no wait", () => {
  test("an idle feed is not read in a tight loop", async () => {
    const channel = "no-wait";
    let reads = 0;
    // A board a network away: every read takes a moment, and is counted.
    const distant = (): Board => {
      const inner = memoryBoard();
      return Object.assign(Object.create(inner) as Board, {
        poll: async (...args: Parameters<Board["poll"]>) => {
          reads += 1;
          await Bun.sleep(1);
          return inner.poll(...args);
        },
      });
    };
    const sync = bridge({
      local: distant(),
      remote: distant(),
      channels: [channel],
      waitSeconds: 0,
      state: memoryState(),
    });
    const stop = new AbortController();
    const running = sync.run(stop.signal);
    await Bun.sleep(700);
    stop.abort();
    await running;
    expect(reads).toBeLessThan(10);
  }, 30_000);
});

describe("bridge sync RPC caching and cursor batching", () => {
  test("caches thread roots, counterparts, thread receipts, and batches cursor writes across multi-reply threads", async () => {
    const channel = "perf-cache";
    const localInner = memoryBoard();
    const remoteInner = memoryBoard();

    let localThreadReceipts = 0;
    let localSyncCopies = 0;
    let remoteSyncThread = 0;
    let remoteSyncFind = 0;

    const trackedLocal: Board = Object.assign(
      Object.create(localInner) as Board,
      {
        syncReceipt: async (
          ...args: Parameters<Board["syncReceipt"]>
        ): ReturnType<Board["syncReceipt"]> => {
          if (args[0].kind === "thread") localThreadReceipts += 1;
          return localInner.syncReceipt(...args);
        },
        syncCopies: async (
          ...args: Parameters<Board["syncCopies"]>
        ): ReturnType<Board["syncCopies"]> => {
          localSyncCopies += 1;
          return localInner.syncCopies(...args);
        },
      },
    );

    const trackedRemote: Board = Object.assign(
      Object.create(remoteInner) as Board,
      {
        syncThread: async (
          ...args: Parameters<Board["syncThread"]>
        ): ReturnType<Board["syncThread"]> => {
          remoteSyncThread += 1;
          return remoteInner.syncThread(...args);
        },
        syncFind: async (
          ...args: Parameters<Board["syncFind"]>
        ): ReturnType<Board["syncFind"]> => {
          remoteSyncFind += 1;
          return remoteInner.syncFind(...args);
        },
      },
    );

    let stateGets = 0;
    let stateSets = 0;
    const baseState = memoryState();
    const trackedState = {
      get: async (k: string) => {
        stateGets += 1;
        return baseState.get(k);
      },
      set: async (k: string, v: string) => {
        stateSets += 1;
        return baseState.set(k, v);
      },
    };

    const sync = bridge({
      local: trackedLocal,
      remote: trackedRemote,
      channels: [channel],
      waitSeconds: 0,
      state: trackedState,
    });

    // Post 1 root + 6 replies + 2 reactions + 1 edit on local, plus 2 files
    const f1 = await trackedLocal.upload({
      data: new TextEncoder().encode("file-1"),
      name: "one.txt",
      type: "text/plain",
    });
    const f2 = await trackedLocal.upload({
      data: new TextEncoder().encode("file-2"),
      name: "two.txt",
      type: "text/plain",
    });
    const root = await trackedLocal.post(channel, {
      text: "root message",
      attachments: [f1, f2],
    });
    const replies = [];
    for (let i = 1; i <= 6; i += 1) {
      replies.push(await trackedLocal.reply(root.id, `reply ${i}`));
    }
    await trackedLocal.react(replies[0]!.id, "rocket");
    await trackedLocal.react(replies[1]!.id, "thumbsup");
    await trackedLocal.edit(replies[2]!.id, "reply 3 edited");

    const first = await sync.once();
    expect(first.toRemote.delivered).toBe(10); // 1 root + 6 replies + 2 reacts + 1 edit

    // Thread target receipt on local runs ONCE for the whole 7-message thread (not 7x)
    expect(localThreadReceipts).toBe(1);
    // Fresh imports skip redundant syncCopies reads completely
    expect(localSyncCopies).toBe(0);
    // Thread root resolution on remote is cached from the root import (0 syncThread calls!)
    expect(remoteSyncThread).toBe(0);
    // Counterparts for the 2 reactions + 1 edit hit in-memory cache (only the 7 initial post checks call syncFind)
    expect(remoteSyncFind).toBe(7);

    // Cursor state writes are batched per page (1 write per active lane, not per event)
    const setsAfterFirst = stateSets;
    expect(setsAfterFirst).toBeLessThanOrEqual(4);

    // A second idle pass performs 0 state.get and 0 state.set calls when cursors haven't moved
    const getsBeforeIdle = stateGets;
    const quiet = await sync.once();
    expect(quiet.toRemote.delivered + quiet.toLocal.delivered).toBe(0);
    expect(stateGets).toBe(getsBeforeIdle);
    expect(stateSets).toBe(setsAfterFirst);

    // Reverse reply on remote into the bridged thread also hits cached thread root & counterpart
    const remoteMsgs = await trackedRemote
      .channel(channel)
      .messages({ limit: 50 });
    const remoteRoot = remoteMsgs.messages.find(
      (m) => m.text === "root message",
    );
    expect(remoteRoot?.attachments.map((a) => a.name)).toEqual([
      "one.txt",
      "two.txt",
    ]);
    await trackedRemote.reply(remoteRoot!.id, "reverse reply from remote");
    await trackedRemote.edit(remoteRoot!.id, "root edited on remote");

    const syncFindsBeforeReverse = remoteSyncFind;
    const reverseReport = await sync.once();
    expect(reverseReport.toLocal.delivered).toBe(2);
    expect(remoteSyncFind).toBe(syncFindsBeforeReverse);
  });
});
