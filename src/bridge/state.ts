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

/** Cursors kept in one JSON file, replaced atomically on each write. */
export function fileState(path: string): BridgeState {
  let cache: Record<string, string> | null = null;
  let loading: Promise<Record<string, string>> | null = null;
  // Writes queue behind one another so two pumps never interleave a rename.
  let writing: Promise<void> = Promise.resolve();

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

  return {
    get: async (key) => (await load())[key] ?? null,
    set: (key, value) => {
      const done = writing.then(async () => {
        const cursors = await load();
        if (cursors[key] === value) return;
        await mkdir(dirname(path), { recursive: true });
        const scratch = `${path}.${process.pid}.tmp`;
        await writeFile(
          scratch,
          JSON.stringify({ ...cursors, [key]: value }, null, 2),
        );
        await rename(scratch, path);
        // Only once it's on disk: a failed write is tried again, not skipped as done.
        cursors[key] = value;
      });
      writing = done.then(
        () => undefined,
        () => undefined,
      );
      return done;
    },
  };
}
