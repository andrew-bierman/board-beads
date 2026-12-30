import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Where the bridge remembers how far it has read each board's event feed.
 * Losing it costs only a replay: every delivery is idempotent on the boards.
 */
export interface BridgeState {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/** Cursors that last as long as the process. */
export function memoryState(): BridgeState {
  const cursors = new Map<string, string>();
  return {
    get: async (key) => cursors.get(key) ?? null,
    set: async (key, value) => {
      cursors.set(key, value);
    },
  };
}

interface PendingWrite {
  key: string;
  value: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** Cursors kept in one JSON file, replaced atomically on each write. */
export function fileState(path: string): BridgeState {
  const dir = dirname(path);
  const scratch = `${path}.${process.pid}.tmp`;
  let cache: Record<string, string> | null = null;
  let loading: Promise<Record<string, string>> | null = null;
  let dirReady = false;
  // Concurrent writes coalesce into one atomic write+rename batch so N lanes
  // advancing cursors together perform a single disk write without interleaving.
  const queue: PendingWrite[] = [];
  let flushing = false;

  const load = (): Promise<Record<string, string>> => {
    if (cache !== null) return Promise.resolve(cache);
    if (loading !== null) return loading;
    loading = (async () => {
      try {
        const text = await readFile(path, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error(
            `${path} isn't the bridge's cursors: it doesn't parse as JSON. ` +
              "Remove it to start over; nothing is delivered twice.",
          );
        }
        const loaded: Record<string, string> = {};
        if (typeof parsed === "object" && parsed !== null) {
          for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === "string") loaded[key] = value;
          }
        }
        cache = loaded;
        return loaded;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          loading = null;
          throw error;
        }
        cache = {};
        return cache;
      }
    })();
    return loading;
  };

  const writeAtomic = async (serialized: string): Promise<void> => {
    if (!dirReady) {
      await mkdir(dir, { recursive: true });
      dirReady = true;
    }
    try {
      await writeFile(scratch, serialized);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      dirReady = false;
      await mkdir(dir, { recursive: true });
      dirReady = true;
      await writeFile(scratch, serialized);
    }
    await rename(scratch, path);
  };

  const flush = async (): Promise<void> => {
    if (flushing) return;
    flushing = true;
    try {
      // Yield one microtask so synchronous bursts (e.g. Promise.all across lanes)
      // coalesce into a single atomic write+rename.
      await Promise.resolve();
      while (queue.length > 0) {
        const batch = queue.splice(0);
        try {
          const cursors = await load();
          let next: Record<string, string> | null = null;
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i]!;
            const current = next === null ? cursors[item.key] : next[item.key];
            if (current !== item.value) {
              next ??= { ...cursors };
              next[item.key] = item.value;
            }
          }
          if (next !== null) {
            await writeAtomic(JSON.stringify(next, null, 2));
            // Only once it's on disk: a failed write is tried again, not skipped as done.
            Object.assign(cursors, next);
          }
          for (let i = 0; i < batch.length; i += 1) {
            batch[i]!.resolve();
          }
        } catch (error) {
          for (let i = 0; i < batch.length; i += 1) {
            batch[i]!.reject(error);
          }
        }
      }
    } finally {
      flushing = false;
      if (queue.length > 0) void flush();
    }
  };

  return {
    get: async (key) => (await load())[key] ?? null,
    set: (key, value) =>
      new Promise<void>((resolve, reject) => {
        queue.push({ key, value, resolve, reject });
        void flush();
      }),
  };
}
