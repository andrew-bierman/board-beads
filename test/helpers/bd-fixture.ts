import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BdError } from "../../src/bd/errors.ts";
import { BdTransport } from "../../src/bd/transport.ts";

/**
 * A disposable, real beads tracker for tests. No mocks: every test exercises the actual
 * `bd` CLI against its own Dolt-backed tracker in an isolated temp HOME.
 *
 * With `BB_ENGINE=br` in the environment (or `{ engine: "br" }`), the tracker is a real
 * br (beads_rust) one instead, and `run` answers bd's argv through the br engine the
 * backend itself uses (src/bd/br/adapter.ts) — so every test that speaks bd runs
 * unchanged against br.
 */
export interface BdFixture {
  /** Root directory for tracker data, HOME, and files owned by the test. */
  root: string;
  /** Tracker workspace directory (bd's cwd for every call). */
  dir: string;
  /** Isolated launcher for the backend's bdPath option. */
  bdPath: string;
  /** Run bd in the fixture. Rejects on spawn failure; exit codes are returned, not thrown. */
  run: (args: string[], options?: { journal?: boolean }) => Promise<BdRun>;
  /** The parsed bd version this fixture booted with (br's, on a br fixture). */
  version: { major: number; minor: number; patch: number };
  /** Which CLI keeps this fixture's tracker. */
  engine: "bd" | "br";
  /** Remove the temp workspace and HOME. Call in afterAll. */
  close: () => void;
}

export interface BdRun {
  code: number;
  stdout: string;
  stderr: string;
}

export const BD_MIN_VERSION = { major: 1, minor: 3, patch: 4 } as const;
const BD_MAX_MAJOR = 2;
export const BR_MIN_VERSION = { major: 0, minor: 7, patch: 6 } as const;
const BR_MAX_MAJOR = 1;

/** The engine a fixture boots when the caller doesn't say: `BB_ENGINE`, else bd. */
export function fixtureEngine(): "bd" | "br" {
  return process.env.BB_ENGINE === "br" ? "br" : "bd";
}

function parseBdVersion(output: string): {
  major: number;
  minor: number;
  patch: number;
} {
  const match = /bd version (\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!match)
    throw new Error(
      `board-beads fixture: cannot parse bd version from: ${output.trim()}`,
    );
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function assertSupported(
  version: {
    major: number;
    minor: number;
    patch: number;
  },
  engine: "bd" | "br" = "bd",
): void {
  const min = engine === "br" ? BR_MIN_VERSION : BD_MIN_VERSION;
  const maxMajor = engine === "br" ? BR_MAX_MAJOR : BD_MAX_MAJOR;
  const atLeast =
    version.major > min.major ||
    (version.major === min.major &&
      (version.minor > min.minor ||
        (version.minor === min.minor && version.patch >= min.patch)));
  if (!atLeast || version.major >= maxMajor) {
    throw new Error(
      `board-beads fixture: ${engine} ${version.major}.${version.minor}.${version.patch} is outside the supported range >=${min.major}.${min.minor}.${min.patch} <${maxMajor}`,
    );
  }
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Boot a real beads tracker with an isolated HOME and temporary directory. */
export async function createBdFixture(
  bdPath?: string,
  options: { engine?: "bd" | "br" } = {},
): Promise<BdFixture> {
  const engine = options.engine ?? fixtureEngine();
  if (engine === "br") return createBrFixture(bdPath ?? "br");
  return createDoltFixture(bdPath ?? "bd");
}

/** A bd (Go, Dolt) tracker. */
async function createDoltFixture(bdPath: string): Promise<BdFixture> {
  const root = mkdtempSync(resolve(tmpdir(), "board-beads-"));
  const home = join(root, "home");
  const dir = join(root, "tracker");
  const beadsDir = join(dir, ".beads");
  const scratch = join(root, "tmp");
  const launcher = join(root, "bd");
  const path = process.env.PATH ?? "/usr/bin:/bin";
  const close = () => rmSync(root, { recursive: true, force: true });

  const run = (
    args: string[],
    options?: { journal?: boolean },
  ): Promise<BdRun> =>
    new Promise((resolve, reject) => {
      const child = spawn(launcher, args, {
        cwd: dir,
        env: options?.journal === false ? {} : { BD_EVENTS_JOURNAL: "1" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({ code: code ?? -1, stdout, stderr }),
      );
    });

  try {
    mkdirSync(home);
    mkdirSync(beadsDir, { recursive: true });
    mkdirSync(scratch);
    // Both callers get the same allowlist. The transport adds the actor,
    // envelope and journal settings at spawn time.
    // Pin database discovery so bd never walks up to an ancestor tracker.
    const launcherLines = [
      "#!/bin/sh",
      "exec /usr/bin/env -i \\",
      "  HOME=" + shellQuote(home) + " \\",
      "  PATH=" + shellQuote(path) + " \\",
      "  TMPDIR=" + shellQuote(scratch) + " \\",
      "  BEADS_DIR=" + shellQuote(beadsDir) + " \\",
      '  ${BEADS_ACTOR+BEADS_ACTOR="$BEADS_ACTOR"} \\',
      '  ${BD_JSON_ENVELOPE+BD_JSON_ENVELOPE="$BD_JSON_ENVELOPE"} \\',
      '  ${BD_EVENTS_JOURNAL+BD_EVENTS_JOURNAL="$BD_EVENTS_JOURNAL"} \\',
      "  " + shellQuote(bdPath) + ' "$@"',
      "",
    ];
    writeFileSync(launcher, launcherLines.join("\n"), { mode: 0o700 });
    const versionRun = await run(["--version"]);
    if (versionRun.code !== 0) {
      throw new Error(
        `board-beads fixture: bd --version failed (${versionRun.code}): ${versionRun.stderr.trim()}`,
      );
    }
    const version = parseBdVersion(versionRun.stdout);
    assertSupported(version);

    const initRun = await run(["init", "--quiet"]);
    if (initRun.code !== 0) {
      throw new Error(
        `board-beads fixture: bd init failed (${initRun.code}): ${initRun.stderr.trim()}`,
      );
    }
    return { root, dir, bdPath: launcher, run, version, engine: "bd", close };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * A br (beads_rust, SQLite and JSONL) tracker. `bdPath` is the isolated br launcher;
 * `run` takes bd's argv and answers it through the backend's own br engine, in
 * process, with the exit code and output bd would have given.
 */
async function createBrFixture(brPath: string): Promise<BdFixture> {
  const root = mkdtempSync(resolve(tmpdir(), "board-beads-br-"));
  const home = join(root, "home");
  const dir = join(root, "tracker");
  const scratch = join(root, "tmp");
  const launcher = join(root, "br");
  const path = process.env.PATH ?? "/usr/bin:/bin";
  const close = () => rmSync(root, { recursive: true, force: true });

  const raw = (args: string[]): Promise<BdRun> =>
    new Promise((resolve, reject) => {
      const child = spawn(launcher, args, { cwd: dir, env: {} });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({ code: code ?? -1, stdout, stderr }),
      );
    });

  const transports = new Map<string, BdTransport>();
  const transportFor = (journal: boolean): BdTransport => {
    const key = journal ? "journal" : "quiet";
    let transport = transports.get(key);
    if (transport === undefined) {
      transport = new BdTransport({
        dir,
        actor: "fixture",
        engine: "br",
        brBin: launcher,
        journal,
      });
      transports.set(key, transport);
    }
    return transport;
  };

  const run = async (
    args: string[],
    options?: { journal?: boolean },
  ): Promise<BdRun> => {
    try {
      const result = await transportFor(options?.journal !== false).run(args);
      // The fixture's bd prints without BD_JSON_ENVELOPE: the bare payload.
      const stdout =
        result.data !== undefined &&
        result.raw.trimStart().startsWith('{"data"')
          ? `${JSON.stringify(result.data, null, 2)}\n`
          : result.raw;
      return { code: 0, stdout, stderr: "" };
    } catch (error) {
      if (error instanceof BdError) {
        return {
          code: error.exitCode ?? 1,
          stdout: error.stdout,
          stderr: error.stderr || error.message,
        };
      }
      throw error;
    }
  };

  try {
    mkdirSync(home);
    mkdirSync(dir);
    mkdirSync(scratch);
    const launcherLines = [
      "#!/bin/sh",
      "exec /usr/bin/env -i \\",
      "  HOME=" + shellQuote(home) + " \\",
      "  PATH=" + shellQuote(path) + " \\",
      "  TMPDIR=" + shellQuote(scratch) + " \\",
      "  RUST_LOG=error \\",
      "  " + shellQuote(brPath) + ' "$@"',
      "",
    ];
    writeFileSync(launcher, launcherLines.join("\n"), { mode: 0o700 });
    const versionRun = await raw(["version", "--json"]);
    if (versionRun.code !== 0) {
      throw new Error(
        `board-beads fixture: br version failed (${versionRun.code}): ${versionRun.stderr.trim()}`,
      );
    }
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionRun.stdout);
    if (!match) {
      throw new Error(
        `board-beads fixture: cannot parse br version from: ${versionRun.stdout.trim()}`,
      );
    }
    const version = {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
    };
    assertSupported(version, "br");
    const initRun = await raw(["init", "--prefix", "tracker", "--quiet"]);
    if (initRun.code !== 0) {
      throw new Error(
        `board-beads fixture: br init failed (${initRun.code}): ${initRun.stderr.trim()}`,
      );
    }
    return { root, dir, bdPath: launcher, run, version, engine: "br", close };
  } catch (error) {
    close();
    throw error;
  }
}
