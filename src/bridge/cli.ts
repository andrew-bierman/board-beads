#!/usr/bin/env node
import { parseArgs } from "node:util";
import { board, type Board } from "@vercel/board";
import { beads, type BeadsBackend } from "../backend.ts";
import type { EngineChoice } from "../bd/engine.ts";
import { bridge } from "./bridge.ts";
import { boardAt } from "./connect.ts";
import { fileState } from "./state.ts";
import { join, resolve } from "node:path";

const USAGE = `board-beads sync: keep a beads tracker and a remote board in step.

Usage:
  board-beads sync --channel <path>[=<remote path>] ... [options]

Options:
  --channel, -c <path[=remote]>  A channel to sync; repeat for more. A bare path
                                 is the same on both boards.
  --remote, -r <url>             The remote board's URL. Default: $BOARD_URL.
                                 Credentials are $BOARD_TOKEN, or the login the
                                 environment finds (see @vercel/board).
  --dir, -d <path>               The beads tracker to serve as the local board.
                                 Default: the current directory.
  --local <url>                  Sync a board already running at <url> instead
                                 of opening the tracker here (keeps it the
                                 tracker's one writer).
  --engine <auto|bd|br>          Which CLI keeps the tracker. Default: auto.
  --key <name>                   The sync key both boards know the bridge by.
                                 Default: bridge.
  --state <file>                 Where cursors are kept.
                                 Default: <dir>/.board-beads/sync-state.json.
  --since <start|now>            Carry each channel's history (start) or only
                                 what happens from here (now). Default: start.
  --once                         Make one pass and stop.
  --wait <seconds>               How long each feed waits for news. Default: 20.
  --help, -h                     Show this.
`;

function fail(message: string): never {
  process.stderr.write(`board-beads sync: ${message}\n`);
  process.exit(2);
}

function engineOf(value: string | undefined): EngineChoice {
  const engine = value ?? "auto";
  if (engine === "auto" || engine === "bd" || engine === "br") return engine;
  return fail(`--engine is auto, bd or br, not "${engine}"`);
}

function sinceOf(value: string | undefined): "start" | "now" {
  const since = value ?? "start";
  if (since === "start" || since === "now") return since;
  return fail("--since is start or now");
}

async function sync(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      channel: { type: "string", short: "c", multiple: true },
      remote: { type: "string", short: "r" },
      dir: { type: "string", short: "d" },
      local: { type: "string" },
      engine: { type: "string" },
      key: { type: "string" },
      state: { type: "string" },
      since: { type: "string" },
      once: { type: "boolean" },
      wait: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const channels: Record<string, string> = Object.create(null);
  for (const spec of values.channel ?? []) {
    // Split at the first "=": a remote path may carry one of its own.
    const at = spec.indexOf("=");
    const from = at < 0 ? spec : spec.slice(0, at);
    const to = at < 0 ? spec : spec.slice(at + 1);
    if (!from || !to) fail(`bad --channel "${spec}"`);
    if (from in channels) fail(`--channel names "${from}" more than once`);
    if (Object.values(channels).includes(to)) {
      fail(`--channel maps more than one channel to "${to}"`);
    }
    channels[from] = to;
  }
  if (Object.keys(channels).length === 0) fail("name a channel with --channel");

  const remoteUrl = values.remote ?? process.env.BOARD_URL;
  if (!remoteUrl) fail("name the remote board with --remote or $BOARD_URL");
  const engine = engineOf(values.engine);
  const since = sinceOf(values.since);
  const wait =
    values.wait === undefined
      ? 20
      : values.wait.trim() === ""
        ? Number.NaN
        : Number(values.wait);
  if (!Number.isFinite(wait) || wait < 0 || wait > 300) {
    fail("--wait is 0 to 300 seconds");
  }

  const dir = resolve(values.dir ?? process.cwd());
  let localBackend: BeadsBackend | null = null;
  const localBoard: Board =
    values.local !== undefined
      ? boardAt(values.local)
      : board({ backend: (localBackend = beads({ dir, engine })) });
  // The remote is made last: boardAt reads $BOARD_URL only while it builds.
  const remoteBoard = boardAt(remoteUrl);

  const log = (line: string) => process.stderr.write(`${line}\n`);
  const sync = bridge({
    local: localBoard,
    remote: remoteBoard,
    channels,
    ...(values.key !== undefined ? { key: values.key } : {}),
    since,
    waitSeconds: wait,
    state: fileState(
      values.state ?? join(dir, ".board-beads", "sync-state.json"),
    ),
    log,
  });

  try {
    if (values.once) {
      const report = await sync.once();
      for (const [direction, tally] of Object.entries(report)) {
        log(
          `${direction}: ${tally.delivered} delivered, ${tally.duplicates} already there, ` +
            `${tally.echoes} echoes left alone, ${tally.superseded} superseded, ` +
            `${tally.failures.length} failed`,
        );
      }
      if (
        report.toRemote.failures.length + report.toLocal.failures.length >
        0
      ) {
        process.exitCode = 1;
      }
      return;
    }

    const stop = new AbortController();
    const onSignal = (): void => stop.abort();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, onSignal);
    }
    try {
      await sync.run(stop.signal);
    } finally {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.off(signal, onSignal);
      }
    }
  } finally {
    await localBackend?.close();
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === "sync") {
  sync(rest).then(
    // Exit explicitly once the backend is closed: an open HTTP socket or a
    // board's timer must not keep a finished sync alive.
    () => process.exit(process.exitCode ?? 0),
    (error: unknown) => {
      process.stderr.write(
        `board-beads sync: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    },
  );
} else if (command === "--help" || command === "-h" || command === undefined) {
  process.stdout.write(USAGE);
} else {
  fail(`unknown command "${command}"`);
}
