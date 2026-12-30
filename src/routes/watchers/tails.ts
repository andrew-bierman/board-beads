import type { BoardEventView } from "@vercel/board";
import {
  actorParts,
  leads,
  mentionTerm,
  mentionsIn,
  nameOrUnder,
  underPrefix,
} from "../../model/profiles.ts";

type MessageViewBy = NonNullable<BoardEventView["message"]>["by"];

export interface CompiledByFilter {
  readonly name: string;
  readonly nameLower: string;
  readonly nameLowerSlash: string;
  readonly under: boolean;
  readonly barePrincipal: boolean;
  readonly prefix: string | null;
}

export interface CompiledMentionsFilter {
  readonly raw: string;
  readonly terms: readonly string[];
  readonly prefixes: readonly string[];
}

/** A compiled tail: the filters it names, pre-normalized once at register time. */
export interface CompiledTail {
  channel?: string;
  channelIsPrefix?: boolean;
  channelBase?: string;
  re?: string;
  by?: CompiledByFilter;
  mentions?: CompiledMentionsFilter;
  from?: string;
  text?: string;
  textLower?: string;
  /** Each `--label` flag: a name with the values it may carry, or null for any value. */
  labels: [string, string[] | null][];
}

/**
 * Split a tail expression the way a shell would: whitespace separates,
 * quotes group, backslashes escape.
 */
export function words(expression: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i] ?? "";
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < expression.length) {
        i += 1;
        word = (word ?? "") + (expression[i] ?? "");
      } else word = (word ?? "") + char;
    } else if (
      char === " " ||
      char === "\t" ||
      char === "\n" ||
      char === "\r" ||
      /\s/.test(char)
    ) {
      if (word !== null) out.push(word);
      word = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && i + 1 < expression.length) {
      i += 1;
      word = (word ?? "") + (expression[i] ?? "");
    } else word = (word ?? "") + char;
  }
  if (quote !== null) throw new Error(`unterminated ${quote}`);
  if (word !== null) out.push(word);
  return out;
}

const TAIL_FLAG_NAMES = new Set([
  "re",
  "by",
  "mentions",
  "label",
  "source",
  "text",
  "all",
]);

function compileByFilter(rawValue: string): CompiledByFilter {
  const stripped = rawValue.replace(/^@/, "");
  const { name, under } = nameOrUnder(stripped);
  const nameLower = name.toLowerCase();
  return {
    name,
    nameLower,
    nameLowerSlash: `${nameLower}/`,
    under,
    barePrincipal: under ? actorParts(name).profile === null : false,
    prefix: under && name.includes(":") ? underPrefix(name) : null,
  };
}

function compileMentionsFilter(rawValue: string): CompiledMentionsFilter {
  const raw = rawValue.replace(/^@/, "");
  if (raw === "me") {
    throw new Error(`a watcher has no "me": use --mentions @handle`);
  }
  const { name, under } = nameOrUnder(raw);
  const term = mentionTerm(name);
  const prefix = !under
    ? null
    : term.includes(":")
      ? underPrefix(term)
      : `${term}/`;
  return {
    raw,
    terms: [term],
    prefixes: prefix !== null ? [prefix] : [],
  };
}

/** Parse one tail expression into its compiled filters. */
export function compileTail(expression: string): CompiledTail {
  const tokens = words(expression);
  const compiled: CompiledTail = { labels: [] };
  let positional: string | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (token === "--") break;
    if (!token.startsWith("--")) {
      if (positional !== null)
        throw new Error(`expected one channel, got a second: ${token}`);
      positional = token;
      continue;
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    if (!TAIL_FLAG_NAMES.has(name)) throw new Error(`--${name} isn't a filter`);
    const take = (): string => {
      if (eq !== -1) return token.slice(eq + 1);
      const next = tokens[i + 1];
      if (next === undefined || (next.length > 1 && next.startsWith("-"))) {
        throw new Error(`--${name} needs a value`);
      }
      i += 1;
      return next;
    };
    if (name === "all") continue; // receipts: this feed carries none of its own
    const value = take();
    if (name === "label") {
      const at = value.indexOf("=");
      if (at === -1) compiled.labels.push([value, null]);
      else
        compiled.labels.push([
          value.slice(0, at),
          value.slice(at + 1).split("|"),
        ]);
    } else if (name === "source") {
      compiled.from = value.replace(/^@/, "");
    } else if (name === "re") {
      compiled.re = value.replace(/^#/, "");
    } else if (name === "by") {
      compiled.by = compileByFilter(value);
    } else if (name === "mentions") {
      compiled.mentions = compileMentionsFilter(value);
    } else if (name === "text") {
      compiled.text = value;
      compiled.textLower = value.toLowerCase();
    }
  }
  if (positional !== null) {
    compiled.channel = positional;
    if (positional.endsWith("/")) {
      compiled.channelIsPrefix = true;
      compiled.channelBase = positional.slice(0, -1);
    } else {
      compiled.channelIsPrefix = false;
      compiled.channelBase = positional;
    }
  }
  return compiled;
}

/**
 * Whether a classified event matches a compiled tail. A label is the
 * message's or its thread's root's: `rootLabels` are the latter, for a reply.
 */
export function tailMatches(
  tail: CompiledTail,
  event: BoardEventView,
  rootLabels: Readonly<Record<string, string>>,
): boolean {
  const message = event.message;
  if (tail.channel !== undefined) {
    if (message === undefined) return false;
    const matched = tail.channelIsPrefix
      ? message.channel === tail.channelBase ||
        message.channel.startsWith(tail.channel)
      : message.channel === tail.channel;
    if (!matched) return false;
  }
  const thread =
    event.type === "message.posted" ||
    event.type === "message.edited" ||
    event.type === "message.deleted" ||
    event.type === "reaction.added" ||
    event.type === "reaction.removed" ||
    event.type === "labels.changed"
      ? event.payload.thread
      : undefined;
  if (tail.re !== undefined && thread !== tail.re) return false;
  if (tail.by !== undefined) {
    const by = (event.payload as { by?: MessageViewBy }).by ?? null;
    const { name, nameLower, nameLowerSlash, under, barePrincipal, prefix } =
      tail.by;
    const canonical =
      by !== null
        ? by.profile !== null && by.principal !== ""
          ? `${by.principal}+${by.profile}`
          : by.principal !== ""
            ? by.principal
            : by.actor
        : null;
    let matched =
      by !== null &&
      (by.actor === name ||
        canonical === name ||
        (under &&
          ((barePrincipal && by.principal === name) ||
            (prefix !== null &&
              canonical !== null &&
              leads(prefix, canonical)))));
    if (!matched && message?.author?.handle !== undefined) {
      const handleLower = message.author.handle.toLowerCase();
      matched =
        handleLower === nameLower ||
        (under && handleLower.startsWith(nameLowerSlash));
    }
    if (!matched) return false;
  }
  if (tail.mentions !== undefined) {
    if (message === undefined) return false;
    if (!mentionsIn(message.text, tail.mentions)) {
      return false;
    }
  }
  if (tail.from !== undefined) {
    if (message === undefined) return false;
    if (
      tail.from === "board" ? message.from !== null : message.from !== tail.from
    ) {
      return false;
    }
  }
  if (tail.textLower !== undefined) {
    if (message === undefined) return false;
    if (
      tail.textLower !== "" &&
      !message.text.toLowerCase().includes(tail.textLower)
    ) {
      return false;
    }
  }
  if (tail.labels.length > 0) {
    if (message === undefined) return false;
    for (const [name, wanted] of tail.labels) {
      const has = (labels: Readonly<Record<string, string>>): boolean =>
        Object.hasOwn(labels, name) &&
        (wanted === null || wanted.includes(labels[name] ?? ""));
      if (!has(message.labels) && !has(rootLabels)) return false;
    }
  }
  return true;
}
