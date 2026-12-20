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
  // Writes queue behind one another so two pumps never interleave a rename.
  let writing: Promise<void> = Promise.resolve();

  const load = async (): Promise<Record<string, string>> => {
    if (cache !== null) return cache;
    try {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      const loaded: Record<string, string> = {};
      if (typeof parsed === "object" && parsed !== null) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string") loaded[key] = value;
        }
      }
      cache = loaded;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      cache = {};
    }
    return cache;
  };

  return {
    get: async (key) => (await load())[key] ?? null,
    set: async (key, value) => {
      const cursors = await load();
      cursors[key] = value;
      const body = JSON.stringify(cursors, null, 2);
      writing = writing.then(async () => {
        await mkdir(dirname(path), { recursive: true });
        const scratch = `${path}.${process.pid}.tmp`;
        await writeFile(scratch, body);
        await rename(scratch, path);
      });
      await writing;
    },
  };
}
