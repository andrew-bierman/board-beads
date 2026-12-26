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
