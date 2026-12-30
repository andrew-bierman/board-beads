import { createHash } from "node:crypto";
import type { ActorAssignments, MapPrincipalResult } from "./types.ts";

export const emptyActorAssignments: ActorAssignments = { principals: {} };

/**
 * The slug a principal maps to, deterministically: a sanitized readable base plus a
 * short digest of the exact principal. The digest makes it bijective in practice while
 * sanitizing keeps hostile principals (spaces, unicode, control chars, any length)
 * inside a valid BEADS_ACTOR slug, reproducibly.
 */
export function deriveActorSlug(principal: string): string {
  const digest = createHash("sha256")
    .update(principal, "utf8")
    .digest("hex")
    .slice(0, 8);
  const base = principal
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return base.length > 0 ? `${base}-${digest}` : digest;
}

interface ReverseSlugCacheEntry {
  bySlug: Map<string, string>;
  keyCount: number;
}

const reverseSlugCache = new WeakMap<
  ActorAssignments["principals"],
  ReverseSlugCacheEntry
>();

function getReverseSlugIndex(
  principals: ActorAssignments["principals"],
): Map<string, string> {
  let ownKeyCount = 0;
  for (const key in principals) {
    if (Object.hasOwn(principals, key)) ownKeyCount += 1;
  }
  const cached = reverseSlugCache.get(principals);
  if (cached !== undefined && cached.keyCount === ownKeyCount) {
    return cached.bySlug;
  }
  const bySlug = new Map<string, string>();
  for (const principal in principals) {
    if (!Object.hasOwn(principals, principal)) continue;
    const mapped = principals[principal];
    if (typeof mapped === "string" && !bySlug.has(mapped)) {
      bySlug.set(mapped, principal);
    }
  }
  reverseSlugCache.set(principals, { bySlug, keyCount: ownKeyCount });
  return bySlug;
}

/**
 * Map a principal to its slug, recording the assignment. Remapping a principal already
 * present returns its existing slug unchanged — restart-stable fencing. A slug held by
 * someone else (or reserved, e.g. the system actor's) answers a typed collision, never
 * a silent reuse.
 */
export function mapPrincipal(
  assignments: ActorAssignments,
  principal: string,
  options?: { reserved?: readonly string[] },
): MapPrincipalResult {
  if (principal.trim().length === 0) {
    return {
      ok: false,
      error: { code: "invalid_principal", principal },
    };
  }
  const existing = slugForPrincipal(assignments, principal);
  if (existing !== null) {
    return { ok: true, value: { assignments, slug: existing } };
  }
  const slug = deriveActorSlug(principal);
  const holder = principalForSlug(assignments, slug);
  if (holder !== null) {
    return {
      ok: false,
      error: { code: "actor_collision", principal, slug, heldBy: holder },
    };
  }
  if (options?.reserved?.includes(slug)) {
    return {
      ok: false,
      error: { code: "actor_collision", principal, slug, heldBy: null },
    };
  }
  const nextPrincipals: Record<string, string> = {
    ...assignments.principals,
    [principal]: slug,
  };
  const prevCached = reverseSlugCache.get(assignments.principals);
  if (prevCached !== undefined) {
    const bySlug = new Map(prevCached.bySlug);
    bySlug.set(slug, principal);
    reverseSlugCache.set(nextPrincipals, {
      bySlug,
      keyCount: prevCached.keyCount + 1,
    });
  }
  return {
    ok: true,
    value: {
      assignments: {
        principals: nextPrincipals,
      },
      slug,
    },
  };
}

/** Reverse resolution for author views: the principal a bd actor slug belongs to. */
export function principalForSlug(
  assignments: ActorAssignments,
  slug: string,
): string | null {
  const bySlug = getReverseSlugIndex(assignments.principals);
  const hit = bySlug.get(slug);
  if (
    hit !== undefined &&
    Object.hasOwn(assignments.principals, hit) &&
    assignments.principals[hit] === slug
  ) {
    return hit;
  }
  // Self-heal if `assignments.principals` was ever mutated in place with the same key count.
  for (const principal in assignments.principals) {
    if (!Object.hasOwn(assignments.principals, principal)) continue;
    if (assignments.principals[principal] === slug) {
      reverseSlugCache.delete(assignments.principals);
      return principal;
    }
  }
  return null;
}

/** The slug a principal is mapped to, or null when it has never been mapped. */
export function slugForPrincipal(
  assignments: ActorAssignments,
  principal: string,
): string | null {
  // Own keys only: `constructor` is a principal like any other.
  return Object.hasOwn(assignments.principals, principal)
    ? (assignments.principals[principal] ?? null)
    : null;
}
