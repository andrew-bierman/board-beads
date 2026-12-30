/**
 * Profile path, actor hierarchy, and mention-matching helpers matching Board's
 * protocol rules (`@vercel/board` 0.87.1). Pure functions, zero I/O.
 */

const PROFILE_NAME =
  /^[a-z][a-z0-9-]*(?:\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/i;

/** The rule `isProfileName` holds a name to, as a refusal says it. */
export const PROFILE_RULE: string =
  "profile names are up to 128 characters, parts joined by /: letters, numbers, and hyphens, starting with a letter; after a /, _ and a leading number too, ending with a letter or number";

/** Whether `name` is a valid profile name (single segment or `/`-joined path). */
export function isProfileName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && PROFILE_NAME.test(name);
}

/** An actor ID's principal and profile: `vercel:user:u_1+claude` → principal + `claude`. */
export function actorParts(actor: string): {
  principal: string;
  profile: string | null;
} {
  const plus = actor.indexOf("+");
  return plus === -1
    ? { principal: actor, profile: null }
    : { principal: actor.slice(0, plus), profile: actor.slice(plus + 1) };
}

/**
 * The profile above one: `claude` above `claude/812`. Null for a profile with
 * none above it, and for a platform user's (`slack:user:U0456`), which is no
 * path whatever its ID holds.
 */
export function profileAbove(profile: string): string | null {
  const slash = profile.lastIndexOf("/");
  return slash === -1 || profile.includes(":") ? null : profile.slice(0, slash);
}

/**
 * The actor whose profile is the one above `actor`'s: `…+claude` above
 * `…+claude/812`. Null for a principal, and for a profile with none above it.
 */
export function actorAbove(actor: string): string | null {
  const { principal, profile } = actorParts(actor);
  const above = profile === null ? null : profileAbove(profile);
  return above === null ? null : `${principal}+${above}`;
}

/**
 * What every actor under `actor` starts with: a principal's profiles are under
 * it (`…+`), and under a profile are the profiles its name leads (`…+claude/`).
 * Null for a platform user's profile, which has nothing under it.
 */
export function underPrefix(actor: string): string | null {
  const { profile } = actorParts(actor);
  if (profile === null) return `${actor}+`;
  return profile.includes(":") ? null : `${actor}/`;
}

/**
 * Whether `actor` is under what `prefix` leads, an `underPrefix`. Under a
 * profile are only the profiles its name leads: a platform user's (`<key>:<user>`)
 * is no path, so it's under no profile, whatever its sync key holds.
 */
export function leads(prefix: string, actor: string): boolean {
  return (
    actor.startsWith(prefix) &&
    (prefix.endsWith("+") || !actor.slice(prefix.length).includes(":"))
  );
}

/** Whether `actor` is `above`, or under it at any depth. */
export function isOrUnder(above: string, actor: string): boolean {
  if (actor === above) return true;
  const prefix = underPrefix(above);
  return prefix !== null && leads(prefix, actor);
}

/**
 * A name in a filter (`--by`, `--mentions`, `--for`), read as a channel is:
 * `julian/claude` is that actor alone, and with a trailing `/`
 * (`julian/claude/`), it and everyone under it.
 */
export function nameOrUnder(value: string): { name: string; under: boolean } {
  return value.length > 1 && value.endsWith("/")
    ? { name: value.slice(0, -1), under: true }
    : { name: value, under: false };
}

/**
 * The name a profile shows by: its first part, as spelled, so every profile
 * under `Claude` is Claude. A platform user's is whatever its sync says.
 */
export function profileShownName(profile: string): string {
  const slash = profile.indexOf("/");
  return slash === -1 || profile.includes(":")
    ? profile
    : profile.slice(0, slash);
}

/**
 * The name a handle holds after its owner's `/`, for one with a single `/`:
 * `claude` of `julian/claude`, whom a bare `@claude` could mean. Null for a
 * handle with no owner, and for one with more under it than a name.
 */
export function nameUnderOwner(handle: string): string | null {
  const slash = handle.indexOf("/");
  if (slash === -1) return null;
  const name = handle.slice(slash + 1);
  return name === "" || name.includes("/") ? null : name;
}

/**
 * Whether `caller` owns `by` for editing, deleting, or changing author-owned
 * labels (`board.author.*`): its principal as itself owns all its profiles,
 * and a profile owns itself and every profile under it (`claude` owns
 * `claude/812`, never the other way). Works for both raw actor IDs and
 * slugified verified-caller author cards via `(principal, profile)`.
 */
export function wroteAsAuthor(
  by: { actor: string; principal: string; profile: string | null },
  caller: { actorId: string; principalId: string; profile: string | null },
): boolean {
  if (by.principal !== caller.principalId) return false;
  if (caller.profile === null && caller.actorId === caller.principalId) {
    return true;
  }
  if (by.actor === caller.actorId) return true;
  if (
    caller.profile !== null &&
    by.profile !== null &&
    !caller.profile.includes(":") &&
    !by.profile.includes(":")
  ) {
    return (
      by.profile === caller.profile ||
      by.profile.startsWith(`${caller.profile}/`)
    );
  }
  return false;
}

/** A mention as filters match it: an actor ID (has `:`) as written, handles lowercased. */
export function mentionTerm(name: string): string {
  return name.includes(":") ? name : name.toLowerCase();
}

const EXACT_MENTION = /@\[([^\]\s]+)\]/g;
const HANDLE_MENTION =
  /(?<![\w@.-])@([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*)(?!:\S|[a-z0-9_/-]|\.(?=[a-z0-9]))/gi;

/** Strip fenced and inline code spans so mentions inside code are ignored. */
function proseOnly(text: string): string {
  if (!text.includes("`")) return text;
  // Replace fenced code blocks and inline code spans with spaces of equal length.
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
}

/** Every `@[…]` and `@handle` mentioned in prose, normalized via `mentionTerm`. */
export function mentionTerms(text: string): string[] {
  if (!text.includes("@")) return [];
  const prose = proseOnly(text);
  if (!prose.includes("@")) return [];
  const terms = new Set<string>();
  let scan = prose;
  if (prose.includes("@[")) {
    for (const match of prose.matchAll(EXACT_MENTION)) {
      const actor = match[1];
      if (actor !== undefined && actor.length > 0) {
        terms.add(mentionTerm(actor));
      }
    }
    scan = prose.replace(EXACT_MENTION, (m) => " ".repeat(m.length));
  }
  if (scan.includes("@")) {
    for (const match of scan.matchAll(HANDLE_MENTION)) {
      const handle = match[1];
      if (handle !== undefined && handle.length > 0) {
        terms.add(mentionTerm(handle));
      }
    }
  }
  return [...terms];
}

/** Whether `text` mentions any of `terms` or any actor/handle under `prefixes`. */
export function mentionsIn(
  text: string,
  match: { terms: readonly string[]; prefixes: readonly string[] },
): boolean {
  if (match.terms.length === 0 && match.prefixes.length === 0) return false;
  if (!text.includes("@")) return false;
  const found = mentionTerms(text);
  for (const term of found) {
    if (match.terms.includes(term)) return true;
    for (const prefix of match.prefixes) {
      if (leads(prefix, term)) return true;
    }
  }
  return false;
}

/**
 * Encode an actor ID into an opaque base64url pagination cursor (UTF-16 code
 * units, matching Board's `actorsPage`).
 */
export function encodeActorCursor(id: string): string {
  let bytes = "";
  for (let i = 0; i < id.length; i += 1) {
    const code = id.charCodeAt(i);
    bytes += String.fromCharCode(code >> 8, code & 255);
  }
  return btoa(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Decode a base64url actor cursor back into its actor ID, or null if invalid. */
export function decodeActorCursor(cursor: string): string | null {
  if (cursor.length === 0) return null;
  let bytes: string;
  try {
    bytes = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  if (bytes.length % 2 !== 0) return null;
  let id = "";
  for (let i = 0; i < bytes.length; i += 2) {
    id += String.fromCharCode(
      (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1),
    );
  }
  return id;
}

export interface PageableActor {
  id: string;
  handle: string;
}

export interface ActorsPageOptions {
  id?: readonly string[];
  handle?: readonly string[];
  bare?: readonly string[];
  prefix?: string;
  after?: string;
  limit: number;
}

export type PageActorsResult<T extends PageableActor> =
  | { ok: true; actors: T[]; next: string | null }
  | { ok: false; code: "invalid_cursor" };

/**
 * Filter, sort, and paginate a directory of visible actors per Board's
 * `GET /actors` contract: sorted by lowercased handle then ID; profiles under
 * another (`actorAbove(id) !== null`) are omitted unless explicitly named
 * (`id`/`handle`/`bare`) or `prefix` runs past the parent profile's `/`.
 */
export function pageActors<T extends PageableActor>(
  all: readonly T[],
  query: ActorsPageOptions,
): PageActorsResult<T> {
  const hasNamed =
    query.id !== undefined ||
    query.handle !== undefined ||
    query.bare !== undefined;

  let pool: readonly T[] = all;
  if (hasNamed) {
    const wantedIds = new Set(query.id ?? []);
    const wantedHandles = new Set(
      (query.handle ?? []).map((h) => h.toLowerCase()),
    );
    const wantedBare = new Set((query.bare ?? []).map((b) => b.toLowerCase()));
    pool = all.filter((actor) => {
      if (wantedIds.has(actor.id)) return true;
      const lower = actor.handle.toLowerCase();
      if (wantedHandles.has(lower)) return true;
      const bare = nameUnderOwner(lower);
      if (bare !== null && wantedBare.has(bare)) return true;
      return false;
    });
  }

  const keyed = pool
    .map((actor) => ({ actor, handle: actor.handle.toLowerCase() }))
    .sort((a, b) =>
      a.handle < b.handle
        ? -1
        : a.handle > b.handle
          ? 1
          : a.actor.id < b.actor.id
            ? -1
            : a.actor.id > b.actor.id
              ? 1
              : 0,
    );

  const prefix = query.prefix?.toLowerCase();

  let from = 0;
  if (prefix !== undefined) {
    let end = keyed.length;
    while (from < end) {
      const mid = (from + end) >> 1;
      if (keyed[mid]!.handle < prefix) from = mid + 1;
      else end = mid;
    }
  }
  if (query.after !== undefined) {
    const decoded = decodeActorCursor(query.after);
    let idx = -1;
    if (decoded !== null) {
      for (let i = 0; i < keyed.length; i += 1) {
        if (keyed[i]!.actor.id === decoded) {
          idx = i;
          break;
        }
      }
    }
    if (idx === -1) return { ok: false, code: "invalid_cursor" };
    from = Math.max(from, idx + 1);
  }

  const page: T[] = [];
  for (let i = from; i < keyed.length; i += 1) {
    const entry = keyed[i]!;
    if (prefix !== undefined && !entry.handle.startsWith(prefix)) break;
    if (
      !hasNamed &&
      actorAbove(entry.actor.id) !== null &&
      !(prefix !== undefined && prefix.length > entry.handle.lastIndexOf("/"))
    ) {
      continue;
    }
    if (page.length === query.limit) {
      return {
        ok: true,
        actors: page,
        next: encodeActorCursor(page[page.length - 1]!.id),
      };
    }
    page.push(entry.actor);
  }
  return { ok: true, actors: page, next: null };
}
