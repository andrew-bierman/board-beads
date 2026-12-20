/**
 * Which CLI keeps a tracker. Two beads implementations share the `.beads/`
 * layout: bd (Go, Dolt) and br (beads_rust, SQLite with a JSONL export).
 * Each writes its own `.beads/metadata.json`: bd's names its Dolt backend
 * (`"backend": "dolt"`), br's names its SQLite file (`"database":
 * "beads.db"`). `auto` reads that file; a tracker that says neither (or
 * isn't there yet) is bd's, as it was before br was supported.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Engine = "bd" | "br";
export type EngineChoice = Engine | "auto";

/** The engine a tracker directory was made by, from its metadata file. */
export function detectEngine(dir: string): Engine | null {
  let text: string;
  try {
    text = readFileSync(join(dir, ".beads", "metadata.json"), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const meta = parsed as Record<string, unknown>;
  if (meta.backend === "dolt" || meta.database === "dolt") return "bd";
  if (
    typeof meta.database === "string" &&
    /\.db$/.test(meta.database) &&
    meta.backend === undefined
  ) {
    return "br";
  }
  return null;
}

/** The engine to drive: the one asked for, or for `auto` the tracker's own. */
export function resolveEngine(choice: EngineChoice, dir: string): Engine {
  if (choice !== "auto") return choice;
  return detectEngine(dir) ?? "bd";
}
