/**
 * Splits the test files into shards of about equal run time, for CI's `unit-bd` matrix.
 *
 *   bun run scripts/test-shard.ts <index> <total>   # index counts from 1
 *
 * Prints the shard's files as `./path` arguments for `bun test`, one per line. Every test file is
 * in exactly one shard: a file without a weight below still gets the default one, so a new test
 * file runs in CI without an edit here. A stale weight costs balance, never coverage.
 */
import { resolve } from "node:path";

/** The directories that hold test files. */
export const TEST_ROOTS: readonly string[] = ["scripts", "src", "test"];

/** Seconds given to a file that has no measured weight. */
export const DEFAULT_WEIGHT = 1;

/** Seconds each slow file took on real bd, on a GitHub-hosted runner (CI run 52600970712). */
export const WEIGHTS: ReadonlyMap<string, number> = new Map([
  ["src/bridge/bridge.test.ts", 216],
  ["src/routes/tasks.test.ts", 145],
  ["src/routes/threads.test.ts", 135],
  ["src/routes/tasks-recovery.test.ts", 122],
  ["src/routes/sync.test.ts", 122],
  ["src/routes/events.test.ts", 109],
  ["src/routes/watchers.test.ts", 93],
  ["test/failure-modes.test.ts", 85],
  ["src/events/reconciler.test.ts", 80],
  ["src/routes/inbox.test.ts", 80],
  ["src/routes/schedules.test.ts", 74],
  ["src/routes/threads-edges.test.ts", 66],
  ["src/routes/search.test.ts", 59],
  ["src/routes/grants.test.ts", 47],
  ["test/board-087-e2e.test.ts", 32],
  ["src/bd/transport.test.ts", 23],
  ["src/routes/files.test.ts", 16],
  ["src/state/persisted.test.ts", 13],
  ["src/routes/typing.test.ts", 9],
  ["src/routes/schemas.test.ts", 9],
  ["src/events/poller.test.ts", 6],
  ["src/model/message.test.ts", 3],
]);

/** Code-unit order, so the split does not depend on the machine's locale. */
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Greedy bin packing: heaviest file first, each into the lightest shard so far. Ties go by path,
 * then to the lowest shard, so every CI job works out the same split whatever order it lists
 * the files in.
 */
export function partition(
  files: readonly string[],
  weights: ReadonlyMap<string, number>,
  shards: number,
): string[][] {
  if (!Number.isSafeInteger(shards) || shards < 1) {
    throw new Error(`the shard total is a whole number from 1, got ${shards}`);
  }
  const weigh = (file: string): number => weights.get(file) ?? DEFAULT_WEIGHT;
  const bins = Array.from({ length: shards }, () => ({
    seconds: 0,
    files: [] as string[],
  }));
  const heaviestFirst = (a: string, b: string): number =>
    weigh(b) - weigh(a) || byPath(a, b);
  for (const file of [...files].sort(heaviestFirst)) {
    const lightest = bins.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    lightest.files.push(file);
    lightest.seconds += weigh(file);
  }
  return bins.map((bin) => bin.files.sort(byPath));
}

/** One shard of a split; `index` counts from 1. */
export interface Shard {
  index: number;
  total: number;
}

/** A whole number from 1, or NaN. */
const toCount = (arg: string | undefined): number =>
  /^[1-9]\d*$/.test(arg ?? "") ? Number(arg) : Number.NaN;

/** Reads `<index> <total>`; throws on anything but whole numbers with 1 <= index <= total. */
export function parseShard(args: readonly string[]): Shard {
  const index = toCount(args[0]);
  const total = toCount(args[1]);
  // NaN fails every comparison, so a missing or malformed number is refused here too.
  if (args.length !== 2 || !(index <= total)) {
    throw new Error("usage: test-shard.ts <index> <total>, index from 1");
  }
  return { index, total };
}

/** Every `*.test.ts` under the test roots, as sorted paths from the repository root. */
export function findTestFiles(root: string): string[] {
  const glob = new Bun.Glob("**/*.test.ts");
  const files: string[] = [];
  for (const dir of TEST_ROOTS) {
    for (const file of glob.scanSync({ cwd: resolve(root, dir) })) {
      files.push(`${dir}/${file.replaceAll("\\", "/")}`);
    }
  }
  return files.sort(byPath);
}

/** The files of one shard. Refuses an empty one: `bun test` with no paths runs everything. */
export function shardFiles(
  files: readonly string[],
  index: number,
  total: number,
): string[] {
  const shard = partition(files, WEIGHTS, total)[index - 1] ?? [];
  if (shard.length === 0) {
    throw new Error(`shard ${index} of ${total} has no test files`);
  }
  return shard;
}

if (import.meta.main) {
  try {
    const { index, total } = parseShard(process.argv.slice(2));
    const files = findTestFiles(resolve(import.meta.dir, ".."));
    for (const file of shardFiles(files, index, total)) {
      console.log(`./${file}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`test-shard: ${reason}`);
    process.exit(1);
  }
}
