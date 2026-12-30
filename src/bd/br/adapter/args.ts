import type { ParsedArgs } from "./types.ts";

/** bd flags that take no value. */
const SWITCHES = new Set([
  "--json",
  "--claim",
  "--force",
  "--silent",
  "--all",
  "--quiet",
  "--hard",
  "--cascade",
]);

/** The value flags of `bd list` the engine answers. */
export const LIST_FLAGS: ReadonlySet<string> = new Set([
  "--id",
  "--status",
  "-s",
  "--type",
  "-t",
  "--assignee",
  "-a",
  "--label",
  "-l",
  "--label-regex",
  "--metadata-field",
  "--has-metadata-key",
  "--limit",
  "-n",
]);

export function parseArgs(args: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positional: [],
    values: new Map(),
    switches: new Set(),
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      parsed.positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (eq < 0 && SWITCHES.has(name)) {
      parsed.switches.add(name);
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : (args[i + 1] ?? "");
    if (eq < 0) i += 1;
    const list = parsed.values.get(name);
    if (list === undefined) parsed.values.set(name, [value]);
    else list.push(value);
  }
  return parsed;
}

export const one = (
  parsed: ParsedArgs,
  ...names: string[]
): string | undefined => {
  for (const name of names) {
    const list = parsed.values.get(name);
    if (list !== undefined && list.length > 0) return list[list.length - 1];
  }
  return undefined;
};

export const all = (parsed: ParsedArgs, ...names: string[]): string[] =>
  names.flatMap((name) => parsed.values.get(name) ?? []);

/** Split one batch line into tokens: bare words and `"…"` with `\` escapes. */
export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && line[i] === " ") i += 1;
    if (i >= line.length) break;
    let token = "";
    let quoted = false;
    while (i < line.length && (quoted || line[i] !== " ")) {
      const char = line[i]!;
      if (char === '"') {
        quoted = !quoted;
        i += 1;
        continue;
      }
      if (quoted && char === "\\" && i + 1 < line.length) {
        token += line[i + 1];
        i += 2;
        continue;
      }
      token += char;
      i += 1;
    }
    tokens.push(token);
  }
  return tokens;
}
