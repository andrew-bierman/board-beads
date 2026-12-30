import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const CLI = resolve(import.meta.dir, "cli.ts");

function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): { code: number | null; stdout: string; stderr: string } {
  const cleanEnv = { ...process.env, ...env };
  if (!("BOARD_URL" in env)) delete cleanEnv.BOARD_URL;
  const res = spawnSync(process.execPath, ["run", CLI, ...args], {
    encoding: "utf8",
    env: cleanEnv,
  });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("board-beads CLI", () => {
  test("prints usage for --help, -h, and no command", () => {
    for (const args of [[], ["--help"], ["-h"], ["sync", "--help"]]) {
      const res = runCli(args);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("board-beads sync");
    }
  });

  test("rejects unknown commands and invalid sync flags with exit code 2", () => {
    expect(runCli(["bogus"]).code).toBe(2);
    expect(runCli(["sync"]).stderr).toContain("name a channel");
    expect(runCli(["sync", "-c", "a=b", "-c", "a=c"]).stderr).toContain(
      "more than once",
    );
    expect(runCli(["sync", "-c", "a=x", "-c", "b=x"]).stderr).toContain(
      "more than one channel",
    );
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "http://127.0.0.1:1",
        "--engine",
        "invalid",
      ]).stderr,
    ).toContain("--engine is auto, bd or br");
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "http://127.0.0.1:1",
        "--since",
        "later",
      ]).stderr,
    ).toContain("--since is start or now");
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "http://127.0.0.1:1",
        "--wait",
        "301",
      ]).stderr,
    ).toContain("--wait is 0 to 300 seconds");
    expect(runCli(["sync", "-c", "a"]).stderr).toContain(
      "name the remote board",
    );
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "https://bw.example",
        "--board",
        "Bad/Slug",
      ]).stderr,
    ).toContain("Invalid board slug");
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "https://bw.example",
        "--local-board",
        "acme",
      ]).stderr,
    ).toContain("--local-board requires --local");
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "https://bw.example",
        "--cf-access-client-id",
        "only-id",
      ]).stderr,
    ).toContain("CF_ACCESS_CLIENT_SECRET");
    expect(
      runCli([
        "sync",
        "-c",
        "a",
        "--remote",
        "https://bw.example",
        "--retries",
        "11",
      ]).stderr,
    ).toContain("--retries is an integer from 0 to 10");
  });
});
