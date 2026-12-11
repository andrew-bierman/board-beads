import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * A disposable, real beads tracker for tests. No mocks: every test exercises the actual
 * `bd` CLI against its own Dolt-backed tracker in an isolated temp HOME (KTD10).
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
  /** The parsed bd version this fixture booted with. */
  version: { major: number; minor: number; patch: number };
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

function assertSupported(version: {
  major: number;
  minor: number;
  patch: number;
}): void {
  const atLeast =
    version.major > BD_MIN_VERSION.major ||
    (version.major === BD_MIN_VERSION.major &&
      (version.minor > BD_MIN_VERSION.minor ||
        (version.minor === BD_MIN_VERSION.minor &&
          version.patch >= BD_MIN_VERSION.patch)));
  if (!atLeast || version.major >= BD_MAX_MAJOR) {
    throw new Error(
      `board-beads fixture: bd ${version.major}.${version.minor}.${version.patch} is outside the supported range >=1.3.4 <2`,
    );
  }
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Boot a real beads tracker with an isolated HOME and temporary directory. */
export async function createBdFixture(bdPath = "bd"): Promise<BdFixture> {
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
    return { root, dir, bdPath: launcher, run, version, close };
  } catch (error) {
    close();
    throw error;
  }
}
