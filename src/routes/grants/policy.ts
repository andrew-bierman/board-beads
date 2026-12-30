import {
  HttpError,
  type Caller,
  type GrantView,
  type PrincipalView,
} from "@vercel/board";
import {
  checkGrantChange,
  compileAccess,
  parseCan,
  type Access,
  type GrantChange,
  type PrincipalKind,
} from "@vercel/board/access";
import { routeCallerOf } from "../../state/persisted.ts";
import type {
  AccessIn,
  GrantCaller,
  GrantPrincipal,
  GrantRow,
  GrantState,
  Named,
  Standing,
  StoredGrant,
} from "./types.ts";
import { forbidden } from "./validation.ts";

// ---------------------------------------------------------------------------
// IDs and views.
// ---------------------------------------------------------------------------

export const grantId = (id: number): string => `g${id}`;

/** The number a grant ID names: `g12` is 12. Null for one that names none. */
export function indexOf(id: string): number | null {
  const found = /^g([1-9]\d{0,15})$/.exec(id);
  return found?.[1] === undefined ? null : Number(found[1]);
}

/** A principal as views show it: IDs, and the names the board knows, which here are none. */
export function principalView(principal: GrantPrincipal): PrincipalView {
  switch (principal.kind) {
    case "user":
      return {
        kind: "user",
        userId: principal.userId,
        email: principal.email ?? null,
      };
    case "project":
      return {
        kind: "project",
        projectId: principal.projectId,
        name: principal.name ?? null,
        environments: [...principal.environments],
        teamId: principal.teamId ?? null,
      };
    case "github":
      return {
        kind: "github",
        repository: principal.repository,
        repositoryId: principal.repositoryId ?? null,
        ...(principal.workflow !== undefined && {
          workflow: principal.workflow,
        }),
        ...(principal.branch !== undefined && { branch: principal.branch }),
        ...(principal.event !== undefined && { event: principal.event }),
      };
    case "oidc":
      return {
        kind: "oidc",
        issuer: principal.issuer,
        claims: Object.fromEntries(
          Object.entries(principal.claims).map(([name, value]) => [
            name,
            typeof value === "string" ? value : [...value],
          ]),
        ),
        ...(principal.audience !== undefined && {
          audience: principal.audience,
        }),
      };
    case "all-projects":
      return {
        kind: "all-projects",
        environments: [...principal.environments],
      };
    case "app":
      return {
        kind: "app",
        clientId: principal.clientId,
        name: principal.name ?? null,
      };
    default:
      return { kind: principal.kind };
  }
}

export const grantView = (row: GrantRow): GrantView => ({
  id: grantId(row.id),
  principals: row.principals.map(principalView),
  can: Object.fromEntries(
    Object.entries(row.can).map(([pattern, grant]) => [
      pattern,
      grant === "all" ? "all" : [...grant],
    ]),
  ),
  capped: false,
  by: row.by,
  at: row.at,
});

export const storedGrant = (row: GrantRow): StoredGrant => ({
  id: grantId(row.id),
  principals: row.principals,
  can: row.can,
});

export const storedOf = (state: GrantState): StoredGrant[] =>
  [...state.grants.values()].sort((a, b) => a.id - b.id).map(storedGrant);

// ---------------------------------------------------------------------------
// Who may change grants, and how a change is judged (ports of Board's own).
// ---------------------------------------------------------------------------

/** The caller as a grant write sees it: board()'s verified identity, or this deployment's own code. */
export function grantCallerOf(caller: Caller): GrantCaller {
  if ("identity" in caller) {
    return {
      principal: caller.identity.principal,
      actor: caller.identity.actor.id,
    };
  }
  const who = routeCallerOf(caller);
  const kind: PrincipalKind = "deployment";
  return {
    principal: {
      id: who.actorId,
      kind,
      handle: who.card.handle,
      ...(caller.can !== undefined && { scope: caller.can }),
      access: who.access,
    },
    actor: who.card.actor,
  };
}

/** The board's owner: its local user, whom no host's verifier made. */
const isOwner = (principal: GrantCaller["principal"]): boolean =>
  principal.kind === "person" &&
  principal.id.startsWith("local:user:") &&
  principal.facts?.issuer !== "host";

/** Whether the caller may list the grants: `manage` at `*`, or the owner as far as its scope allows. */
export function lists({ principal }: GrantCaller): boolean {
  if (principal.access.at("manage", "*")) return true;
  return (
    isOwner(principal) &&
    (principal.scope === undefined ||
      compileAccess(parseCan(principal.scope)).at("manage", "*"))
  );
}

export function mayList(who: GrantCaller, what: string): void {
  if (!lists(who))
    throw forbidden(`this token can't ${what}: it needs manage at *`);
}

/** For a caller that may not list grants, one beyond its reach answers as one that isn't there. */
export const unreachable = (what: string): HttpError =>
  forbidden(
    `this token can't ${what}: it needs manage wherever that grant reaches`,
  );

/** `grants` with `everyone` taken out of them: what the caller's own limits are. */
const withoutEveryone = (grants: readonly StoredGrant[]): StoredGrant[] =>
  grants.flatMap((grant) => {
    const principals = grant.principals.filter(
      (principal) => principal.kind !== "everyone",
    );
    return principals.length === 0 ? [] : [{ ...grant, principals }];
  });

const NO_ACCESS: Access = compileAccess([]);

/** What the caller may do on `grants`, and by its own limits alone: null for an owner nothing narrows. */
export async function changerAccess(
  { principal }: GrantCaller,
  grants: readonly StoredGrant[],
  accessIn: AccessIn,
): Promise<Standing | null> {
  if (isOwner(principal)) {
    if (principal.scope === undefined) return null;
    const scoped = compileAccess(parseCan(principal.scope));
    return { caller: scoped, own: scoped };
  }
  const [caller, own] = await Promise.all([
    accessIn(principal, grants),
    accessIn(principal, withoutEveryone(grants)),
  ]);
  if (caller === null || own === null)
    throw forbidden(
      "this token can't change grants: it may do nothing on this board",
    );
  return { caller, own };
}

/** The standing a write is judged by on `before`; with `left`, the grants as it'd leave them, a lockout too. */
export async function standingOf(
  who: GrantCaller,
  before: readonly StoredGrant[],
  accessIn: AccessIn,
  left: readonly StoredGrant[] | undefined,
): Promise<Standing | null> {
  const access = await changerAccess(who, before, accessIn);
  if (access === null || left === undefined) return access;
  if (isOwner(who.principal)) return { ...access, then: access };
  const [caller, own] = await Promise.all([
    accessIn(who.principal, left),
    accessIn(who.principal, withoutEveryone(left)),
  ]);
  return {
    ...access,
    then: { caller: caller ?? NO_ACCESS, own: own ?? NO_ACCESS },
  };
}

export const THIS_GRANT: Named = { what: "this grant", doing: "this grant" };
export const ISSUER: Named = {
  what: "naming an oidc issuer",
  doing: "naming an oidc issuer",
};

/** A refusal unless `standing` may change grants so: 403 for what it may not do, 409 `grant_lockout` for what it couldn't take back. */
export function judge(
  who: GrantCaller,
  standing: Standing | null,
  change: Pick<GrantChange, "changed" | "revoked">,
  after: readonly StoredGrant[],
  { what, doing }: Named = THIS_GRANT,
): void {
  if (standing === null) return;
  const refused = checkGrantChange({ ...standing, after, ...change });
  if (refused === null) return;
  if (refused.reason === "reach") {
    if (change.revoked !== undefined && !lists(who)) throw unreachable(what);
    throw forbidden(
      `${change.revoked !== undefined ? `this token can't ${what}: it` : what} reaches ${refused.pattern}, where you can't manage grants`,
    );
  }
  if (refused.reason === "lockout") {
    const where =
      change.revoked !== undefined && !lists(who)
        ? "where it reaches"
        : `in ${refused.pattern}`;
    throw new HttpError(
      409,
      "grant_lockout",
      `${doing} would leave you unable to manage grants ${where}`,
      {
        hint: "Name yourself with manage there, in a grant made before it or in the same write. Or send lockMeOut to go ahead: only someone who still manages grants there could change it then.",
      },
    );
  }
  throw forbidden(
    `you can't let anyone in: everyone gets ${refused.permission} in ${refused.pattern}, which you can't`,
  );
}

export async function mayGrant(
  who: GrantCaller,
  change: Pick<GrantChange, "changed" | "revoked">,
  before: readonly StoredGrant[],
  after: readonly StoredGrant[],
  accessIn: AccessIn,
  named: Named,
  left: readonly StoredGrant[] | undefined,
): Promise<void> {
  judge(
    who,
    await standingOf(who, before, accessIn, left),
    change,
    after,
    named,
  );
}

/** Naming an oidc principal makes the board fetch its issuer's keys, so it takes manage everywhere. */
export const namesIssuer = (principals: readonly GrantPrincipal[]): boolean =>
  principals.some((principal) => principal.kind === "oidc");
