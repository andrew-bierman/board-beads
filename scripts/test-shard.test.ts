import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_WEIGHT,
  findTestFiles,
  parseShard,
  partition,
  shardFiles,
  WEIGHTS,
} from "./test-shard.ts";

const ROOT = resolve(import.meta.dir, "..");

const secondsOf = (files: readonly string[]): number =>
  files.reduce((sum, file) => sum + (WEIGHTS.get(file) ?? DEFAULT_WEIGHT), 0);

describe("partition", () => {
  const weights = new Map([
    ["a", 8],
    ["b", 5],
    ["c", 4],
    ["d", 3],
  ]);

  test("packs the heaviest file first into the lightest shard", () => {
    // a=8 | b=5, then c=4 joins b (9), then d=3 joins a (11).
    expect(partition(["a", "b", "c", "d"], weights, 2)).toEqual([
      ["a", "d"],
      ["b", "c"],
    ]);
  });

  test("puts every file in exactly one shard, for any shard count", () => {
    const files = findTestFiles(ROOT);
    for (const shards of [1, 2, 3, 4, 7, files.length + 1]) {
      const split = partition(files, WEIGHTS, shards);
      expect(split).toHaveLength(shards);
      // Equal sorted lists, not sets: a file placed twice would show up here.
      expect(split.flat().sort()).toEqual([...files].sort());
    }
  });

  test("gives the same split whatever order the files arrive in", () => {
    const files = findTestFiles(ROOT);
    const split = partition(files, WEIGHTS, 4);
    expect(partition(files, WEIGHTS, 4)).toEqual(split);
    expect(partition([...files].reverse(), WEIGHTS, 4)).toEqual(split);
  });

  test("breaks weight ties by path", () => {
    const split = partition(["z", "y", "x"], new Map(), 2);
    expect(split).toEqual([["x", "z"], ["y"]]);
  });

  test("places files it has no weight for", () => {
    const split = partition(["new", "a", "toString"], weights, 2);
    expect(split).toEqual([["a"], ["new", "toString"]]);
  });

  test("leaves its input alone", () => {
    const files = ["b", "a"];
    partition(files, weights, 2);
    expect(files).toEqual(["b", "a"]);
  });

  test("refuses a bad shard total", () => {
    for (const shards of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => partition(["a"], weights, shards)).toThrow("shard total");
    }
  });
});

describe("parseShard", () => {
  test("reads an index from 1 to the total", () => {
    expect(parseShard(["1", "4"])).toEqual({ index: 1, total: 4 });
    expect(parseShard(["4", "4"])).toEqual({ index: 4, total: 4 });
  });

  test("refuses anything else", () => {
    for (const args of [
      [],
      ["1"],
      ["1", "4", "9"],
      ["0", "4"],
      ["5", "4"],
      ["-1", "4"],
      ["1", "0"],
      ["1.5", "4"],
      ["1", "four"],
      ["", "4"],
      ["01", "4"],
    ]) {
      expect(() => parseShard(args)).toThrow("usage:");
    }
  });
});

describe("shardFiles", () => {
  test("answers the shard counted from 1", () => {
    const files = findTestFiles(ROOT);
    const split = partition(files, WEIGHTS, 4);
    expect([1, 2, 3, 4].map((i) => shardFiles(files, i, 4))).toEqual(split);
  });

  test("refuses an empty shard: bun test would run every file", () => {
    expect(() => shardFiles(["a"], 2, 2)).toThrow("no test files");
  });
});

describe("the repository's own test files", () => {
  test("are found in all three test directories", () => {
    const files = findTestFiles(ROOT);
    expect(files).toContain("scripts/test-shard.test.ts");
    expect(files).toContain("src/bridge/bridge.test.ts");
    expect(files).toContain("test/helpers/bd-fixture.test.ts");
    expect(new Set(files).size).toBe(files.length);
  });

  test("are all ones the shards look for", () => {
    // `bun test` runs every .test, .spec, _test and _spec file it finds, in any directory and
    // with any script extension. The shards look for `*.test.ts` under the test roots only and
    // would skip anything else without a word, so a file they miss fails here instead.
    const runnable = /[._](test|spec)\.[cm]?[jt]sx?$/;
    const sharded = new Set(findTestFiles(ROOT));
    const strays: string[] = [];
    for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      if (!entry.isDirectory()) {
        if (runnable.test(entry.name)) {
          strays.push(entry.name);
        }
        continue;
      }
      const glob = new Bun.Glob("**/*");
      for (const file of glob.scanSync({ cwd: resolve(ROOT, entry.name) })) {
        const path = `${entry.name}/${file}`;
        if (runnable.test(path) && !sharded.has(path)) {
          strays.push(path);
        }
      }
    }
    expect(strays).toEqual([]);
  });

  test("split into CI's four shards of about equal time", () => {
    const seconds = partition(findTestFiles(ROOT), WEIGHTS, 4).map(secondsOf);
    const mean = seconds.reduce((sum, s) => sum + s, 0) / seconds.length;
    expect(Math.max(...seconds)).toBeLessThan(mean * 1.25);
  });
});
