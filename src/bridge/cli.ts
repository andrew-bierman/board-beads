#!/usr/bin/env node
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { board, type Board } from "@vercel/board";
import { beads, type BeadsBackend } from "../backend.ts";
import type { EngineChoice } from "../bd/engine.ts";
import { bridge } from "./bridge.ts";
import {
  boardAt,
  normalizeBoardSlug,
  resolveBoardUrl,
  type BoardAtOptions,
  type CloudflareAccessAuth,
} from "./connect.ts";
import { fileState } from "./state.ts";

const USAGE = `board-beads sync: keep a beads tracker and a remote board in step.

Usage:
  board-beads sync --channel <path>[=<remote path>] ... [options]

Options:
  --channel, -c <path[=remote]>  A channel to sync; repeat for more. A bare path
                                 is the same on both boards.
  --remote, -r <url>             The remote board's URL. Default: $BOARD_URL.
  --board, -b <slug>             Multi-board slug appended as /boards/<slug> on
                                 the remote URL. Default: $BOARD_SLUG.
  --token <token>                Bearer token for the remote board.
                                 Default: $REMOTE_BOARD_TOKEN or $BOARD_TOKEN.
  --cf-access-client-id <id>     Cloudflare Access Service Token client ID for
                                 the remote board. Default: $CF_ACCESS_CLIENT_ID.
  --cf-access-client-secret <s>  Cloudflare Access Service Token client secret
                                 for the remote board. Default: $CF_ACCESS_CLIENT_SECRET.
  --dir, -d <path>               The beads tracker to serve as the local board.
                                 Default: the current directory.
  --local <url>                  Sync a board already running at <url> instead
                                 of opening the tracker here (keeps it the
                                 tracker's one writer).
  --local-board <slug>           Multi-board slug for --local URL.
  --local-token <token>          Bearer token for --local (isolated from remote
                                 $BOARD_TOKEN). Default: $LOCAL_BOARD_TOKEN.
  --engine <auto|bd|br>          Which CLI keeps the tracker. Default: auto.
  --key <name>                   The sync key both boards know the bridge by.
                                 Default: bridge.
  --state <file>                 Where cursors are kept.
                                 Default: <dir>/.board-beads/sync-state.json.
  --since <start|now>            Carry each channel's history (start) or only
                                 what happens from here (now). Default: start.
  --once                         Make one pass and stop.
  --wait <seconds>               How long each feed waits for news. Default: 20.
  --retries <count>              Bounded 429/5xx retries per request (0-10).
                                 Default: 3.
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

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseCfAccess(
  clientId: string | undefined,
  clientSecret: string | undefined,
): CloudflareAccessAuth | undefined {
  const id = nonEmpty(clientId);
  const secret = nonEmpty(clientSecret);
  if (id === undefined && secret === undefined) return undefined;
  if (id === undefined || secret === undefined) {
    fail(
      "both --cf-access-client-id (CF_ACCESS_CLIENT_ID) and --cf-access-client-secret (CF_ACCESS_CLIENT_SECRET) must be set together",
    );
  }
  return { clientId: id, clientSecret: secret };
}

async function sync(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      channel: { type: "string", short: "c", multiple: true },
      remote: { type: "string", short: "r" },
      board: { type: "string", short: "b" },
      token: { type: "string" },
      "cf-access-client-id": { type: "string" },
      "cf-access-client-secret": { type: "string" },
      dir: { type: "string", short: "d" },
      local: { type: "string" },
      "local-board": { type: "string" },
      "local-token": { type: "string" },
      engine: { type: "string" },
      key: { type: "string" },
      state: { type: "string" },
      since: { type: "string" },
      once: { type: "boolean" },
      wait: { type: "string" },
      retries: { type: "string" },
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
    // Split at the first "=": a remote path may carry one, a local path can't.
    const eq = spec.indexOf("=");
    const from = (eq === -1 ? spec : spec.slice(0, eq)).trim();
    const to = (eq === -1 ? spec : spec.slice(eq + 1)).trim();
    if (!from || !to) fail(`invalid --channel "${spec}"`);
    if (from in channels) {
      fail(`channel "${from}" is named more than once`);
    }
    if (Object.values(channels).includes(to)) {
      fail(`remote channel "${to}" is mapped from more than one channel`);
    }
    channels[from] = to;
  }
  if (Object.keys(channels).length === 0) {
    fail("name a channel to sync with --channel <path>");
  }

  const remoteUrlRaw =
    nonEmpty(values.remote) ?? nonEmpty(process.env.BOARD_URL);
  if (remoteUrlRaw === undefined) {
    fail("name the remote board with --remote <url> or $BOARD_URL");
  }

  const remoteSlugRaw =
    nonEmpty(values.board) ?? nonEmpty(process.env.BOARD_SLUG);
  let remoteUrl: string;
  try {
    const remoteSlug =
      remoteSlugRaw !== undefined
        ? normalizeBoardSlug(remoteSlugRaw)
        : undefined;
    remoteUrl = resolveBoardUrl(remoteUrlRaw, remoteSlug);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  const localUrlRaw = nonEmpty(values.local);
  const localSlugRaw = nonEmpty(values["local-board"]);
  if (localSlugRaw !== undefined && localUrlRaw === undefined) {
    fail("--local-board requires --local <url>");
  }
  let localUrl: string | undefined;
  if (localUrlRaw !== undefined) {
    try {
      const localSlug =
        localSlugRaw !== undefined
          ? normalizeBoardSlug(localSlugRaw)
          : undefined;
      localUrl = resolveBoardUrl(localUrlRaw, localSlug);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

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

  const retries =
    values.retries === undefined
      ? 3
      : values.retries.trim() === ""
        ? Number.NaN
        : Number(values.retries);
  if (!Number.isInteger(retries) || retries < 0 || retries > 10) {
    fail("--retries is an integer from 0 to 10");
  }

  const cfAccess = parseCfAccess(
    values["cf-access-client-id"] ?? process.env.CF_ACCESS_CLIENT_ID,
    values["cf-access-client-secret"] ?? process.env.CF_ACCESS_CLIENT_SECRET,
  );
  const remoteToken =
    nonEmpty(values.token) ??
    nonEmpty(process.env.REMOTE_BOARD_TOKEN) ??
    nonEmpty(process.env.BOARD_TOKEN);
  const localToken =
    nonEmpty(values["local-token"]) ?? nonEmpty(process.env.LOCAL_BOARD_TOKEN);

  const dir = resolve(values.dir ?? process.cwd());
  let localBackend: BeadsBackend | null = null;
  let localBoard: Board;
  if (localUrl !== undefined) {
    const localOpts: BoardAtOptions = {
      // Strictly isolate local from remote $BOARD_TOKEN: use explicit local
      // token if set, otherwise null so remote bearer tokens never leak locally.
      token: localToken ?? null,
      retry: { maxRetries: retries },
    };
    localBoard = boardAt(localUrl, localOpts);
  } else {
    localBoard = board({ backend: (localBackend = beads({ dir, engine })) });
  }

  const remoteOpts: BoardAtOptions = {
    ...(remoteToken !== undefined ? { token: remoteToken } : {}),
    ...(cfAccess !== undefined ? { cfAccess } : {}),
    retry: { maxRetries: retries },
  };
  const remoteBoard = boardAt(remoteUrl, remoteOpts);

  const log = (line: string) => process.stderr.write(`${line}\n`);
  const runner = bridge({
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
      const report = await runner.once();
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
      await runner.run(stop.signal);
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
