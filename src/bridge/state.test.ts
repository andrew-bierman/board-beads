import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileState, memoryState } from "./state.ts";

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-state-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("memoryState", () => {
  test("stores and returns cursors in memory", async () => {
    const state = memoryState();
    expect(await state.get("lane-a")).toBeNull();
    await state.set("lane-a", "42");
    expect(await state.get("lane-a")).toBe("42");
  });
});

describe("fileState", () => {
  test("persists cursors across instances and serializes concurrent sets", async () => {
    const path = join(makeDir(), "nested", "sync-state.json");
    const first = fileState(path);
    expect(await first.get("a")).toBeNull();

    await Promise.all([
      first.set("a", "1"),
      first.set("b", "2"),
      first.set("a", "3"),
    ]);
    // Setting the same value again is a no-op.
    await first.set("a", "3");

    const second = fileState(path);
    expect(await second.get("a")).toBe("3");
    expect(await second.get("b")).toBe("2");
  });

  test("ignores non-string entries and rejects corrupt JSON clearly", async () => {
    const dir = makeDir();
    const partialPath = join(dir, "partial.json");
    writeFileSync(
      partialPath,
      JSON.stringify({ ok: "10", badNum: 123, badObj: { x: 1 } }),
    );
    const partial = fileState(partialPath);
    expect(await partial.get("ok")).toBe("10");
    expect(await partial.get("badNum")).toBeNull();
    expect(await partial.get("badObj")).toBeNull();

    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{not-json");
    const corrupt = fileState(corruptPath);
    await expect(corrupt.get("ok")).rejects.toThrow("doesn't parse as JSON");
  });

  test("recovers if the parent directory is removed between writes", async () => {
    const root = makeDir();
    const nestedDir = join(root, "gone-dir");
    const path = join(nestedDir, "sync-state.json");
    const state = fileState(path);
    await state.set("a", "1");

    // Simulate external deletion of the state directory.
    rmSync(nestedDir, { recursive: true, force: true });
    await state.set("b", "2");

    const reloaded = fileState(path);
    expect(await reloaded.get("a")).toBe("1");
    expect(await reloaded.get("b")).toBe("2");
  });
});
