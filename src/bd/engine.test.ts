import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectEngine, resolveEngine } from "./engine.ts";

const dirs: string[] = [];

function makeTracker(metadata?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-engine-"));
  dirs.push(dir);
  if (metadata !== undefined) {
    mkdirSync(join(dir, ".beads"), { recursive: true });
    writeFileSync(
      join(dir, ".beads", "metadata.json"),
      typeof metadata === "string" ? metadata : JSON.stringify(metadata),
    );
  }
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("detectEngine", () => {
  test("detects bd from dolt backend or database", () => {
    expect(detectEngine(makeTracker({ backend: "dolt" }))).toBe("bd");
    expect(detectEngine(makeTracker({ database: "dolt" }))).toBe("bd");
  });

  test("detects br from .db database without backend", () => {
    expect(detectEngine(makeTracker({ database: "beads.db" }))).toBe("br");
    expect(
      detectEngine(makeTracker({ database: "beads.db", backend: "sqlite" })),
    ).toBeNull();
  });

  test("returns null for missing, invalid, or non-object metadata", () => {
    expect(detectEngine(makeTracker())).toBeNull();
    expect(detectEngine(makeTracker("{not json"))).toBeNull();
    expect(detectEngine(makeTracker([]))).toBeNull();
    expect(detectEngine(makeTracker({}))).toBeNull();
  });
});

describe("resolveEngine", () => {
  test("honors explicit choice and defaults auto to bd when unknown", () => {
    const brDir = makeTracker({ database: "beads.db" });
    const emptyDir = makeTracker();
    expect(resolveEngine("bd", brDir)).toBe("bd");
    expect(resolveEngine("br", emptyDir)).toBe("br");
    expect(resolveEngine("auto", brDir)).toBe("br");
    expect(resolveEngine("auto", emptyDir)).toBe("bd");
  });
});
