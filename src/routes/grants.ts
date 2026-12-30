/**
 * The grants routes: `grants`, `createGrant`, `createGrants`, `updateGrant`,
 * `explain`, `revokeGrant` — who the board lets in, and what they may do
 * where — plus the `trust` board() checks every request against, and the
 * grants' half of a channel rename.
 *
 * What the protocol holds here, as Board's own `local()` board keeps it:
 *   - a grant names up to 32 principals and one `can`, kept as written; the
 *     same principals again are another grant. IDs are `g<n>`, counting up,
 *     never reused (a revoked grant leaves a tombstone that holds its number).
 *   - listing the grants, and explaining a principal other than the caller,
 *     takes `manage` at `*` (or being the board's owner, the local user).
 *   - a write is judged by Board's `checkGrantChange`: `manage` at each
 *     pattern it touches (403), nobody let in past what `everyone` gets
 *     (403), and a change its maker couldn't take back is 409
 *     `grant_lockout` unless it says `lockMeOut`.
 *   - `createGrants` lands all of its grants or none, judged together, so a
 *     lock and the grant that keeps its maker in pass in one write.
 *   - `updateGrant` on a grant that isn't there is 404 `grant_not_found`;
 *     `revokeGrant` on one that's gone answers `revoked: false`.
 *
 * The starting grants: a board with no grant written yet answers the three
 * grants every Board board starts with — g1, every person, everything; g2,
 * every project on the board's team, in every environment, read, post,
 * react, label, and sync; g3, every app on the team, read, post, react, and
 * label. They're revocable and changeable like any other. People keep full
 * access out of the box, as they had under the old hard-coded open grant
 * (an `everyone` grant lets no one in by itself, so that grant only ever
 * mattered to people); a grant on `everyone` at `*` would instead make every
 * narrowed caller's grant write fail admission, which conformance refuses.
 *
 * Storage: one `grant` state document (`src/state/persisted.ts`), a record
 * per grant keyed `g<n>`. A starting grant has no record until it's changed
 * or revoked. Every write goes through one gate, re-reads the document,
 * judges, and writes in a single document write, so writes serialize and
 * IDs stay monotonic. The single-writer contract lets reads come from an
 * in-memory copy that each write refreshes.
 *
 * Most of the rules here are ports of Board's internal grant helpers
 * (principal checks, the judge, explain's named principals), kept small and
 * close to the original so the two answer alike.
 */
import {
  HttpError,
  type Backend,
  type BoardBinding,
  type Caller,
  type Explanation,
  type GrantView,
  type PrincipalView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import {
  checkGrantChange,
  compileAccess,
  InvalidCan,
  parseCan,
  PERMISSIONS,
  renamedGrants,
  subPrefix,
  type Access,
  type GrantChange,
  type GrantsRenameRefusal,
  type Known,
  type Permission,
  type PrincipalKind,
} from "@vercel/board/access";
import {
  createPersistedStore,
  routeCallerOf,
  type PersistedStore,
} from "../state/persisted.ts";
import type { BoardStore } from "./threads.ts";
import { canonical } from "@vercel/board/schemas";
import type { JsonValue } from "../model/types.ts";
import { guardBdRoutes } from "./unavailable.ts";

type Trust = NonNullable<Backend["trust"]>;
/** A grant as board() reads it from `trust.grants()`. */
export type StoredGrant = Awaited<ReturnType<Trust["grants"]>>[number];
type GrantPrincipal = StoredGrant["principals"][number];
type WrittenCan = StoredGrant["can"];
type PrincipalInput = Protocol["createGrant"]["input"]["principals"][number];
type CanInput = Protocol["createGrant"]["input"]["can"];
type ExplainInput = Protocol["explain"]["input"];

export type GrantRouteTable = Pick<
  ProtocolMethods,
  | "grants"
  | "createGrant"
  | "createGrants"
  | "updateGrant"
  | "explain"
  | "revokeGrant"
>;

/**
 * The grants' half of a channel rename, for the rename route to call once
 * it has checked the channel can move: judges the caller and writes the
 * lines that change no channel's access (Board's `first`), and answers the
 * step that finishes the grants once the channel has moved (`then`).
 */
export type RenameGrants = (
  caller: Caller,
  rename: { from: string; to: string },
) => Promise<() => Promise<void>>;

export interface GrantRouteDeps {
  store: BoardStore;
}

export interface GrantRoutes {
  routes: GrantRouteTable;
  /** What board() checks requests against: the grants as stored. */
  trust: Trust;
  /** Moves grant lines with a renamed channel. */
  renameGrants: RenameGrants;
}

/** A grant as this store keeps it: its number, whom it names, what it gives, and who changed it last. */
interface GrantRow {
  id: number;
  principals: GrantPrincipal[];
  can: WrittenCan;
  by: string | null;
  at: string | null;
}

interface GrantState {
  grants: Map<number, GrantRow>;
  /** The number the next grant gets: past every grant ever made, revoked ones included. */
  next: number;
}

/** How many patterns a grant's `can` may name. */
const CAN_PATTERNS_MAX = 64;
const GRANT_PRINCIPALS_MAX = 32;
const GRANT_CLAIMS_MAX = 32;
const GRANT_VALUES_MAX = 32;
const GRANT_VALUE_MAX = 1000;

/** The grants every board starts with, as Board's own boards do. */
const STARTING_GRANTS: readonly GrantRow[] = [
  {
    id: 1,
    principals: [{ kind: "all-users" }],
    can: { "*": "all" },
    by: null,
    at: null,
  },
  {
    id: 2,
    principals: [
      {
        kind: "all-projects",
        environments: ["production", "preview", "development"],
      },
    ],
    can: { "*": ["read", "post", "react", "label", "sync"] },
    by: null,
    at: null,
  },
  {
    id: 3,
    principals: [{ kind: "all-apps" }],
    can: { "*": ["read", "post", "react", "label"] },
    by: null,
    at: null,
  },
];
const FIRST_FREE_ID = STARTING_GRANTS.length + 1;

// ---------------------------------------------------------------------------
// Errors, as Board words them.
// ---------------------------------------------------------------------------

const badRequest = (message: string, code = "invalid_request"): HttpError =>
  new HttpError(400, code, message);
const forbidden = (message: string): HttpError =>
  new HttpError(403, "forbidden", message);
const invalidGrant = (message: string): HttpError =>
  badRequest(message, "invalid_grant");

// ---------------------------------------------------------------------------
// IDs and views.
// ---------------------------------------------------------------------------

const grantId = (id: number): string => `g${id}`;

/** The number a grant ID names: `g12` is 12. Null for one that names none. */
function indexOf(id: string): number | null {
  const found = /^g([1-9]\d{0,15})$/.exec(id);
  return found?.[1] === undefined ? null : Number(found[1]);
}

/** A principal as views show it: IDs, and the names the board knows, which here are none. */
function principalView(principal: GrantPrincipal): PrincipalView {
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

const grantView = (row: GrantRow): GrantView => ({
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

const storedGrant = (row: GrantRow): StoredGrant => ({
  id: grantId(row.id),
  principals: row.principals,
  can: row.can,
});

const storedOf = (state: GrantState): StoredGrant[] =>
  [...state.grants.values()].sort((a, b) => a.id - b.id).map(storedGrant);

// ---------------------------------------------------------------------------
// What a grant takes: principals and `can`, checked (ports of Board's own).
// ---------------------------------------------------------------------------

const VERCEL_ISSUER = /^https:\/\/oidc\.vercel\.com(?:\/[a-z0-9-]+)?$/;
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const TEAM_ENVIRONMENTS = ["production", "preview", "development"];
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const USER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
/** A login that's a user's ID where the board's verifier names people by one. */
const LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/;
const APP_ID = USER_ID;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** `gitlab.com`, `example.com/oidc`: an issuer as a principal's ID names it, `:` and `%` escaped. */
function issuerName(iss: string): string {
  const url = new URL(iss);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}`.replace(
    /[%:]/g,
    (char) => (char === "%" ? "%25" : "%3A"),
  );
}

/** Whether `host` is on the board's own network rather than the internet. */
function privateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (
    name.startsWith("[") ||
    /^\d+(\.\d+){3}$/.test(name) ||
    /^\d+$/.test(name)
  )
    return true;
  if (!name.includes(".") || name === "localhost") return true;
  return /\.(localhost|local|internal|home|lan|corp|intranet)$/.test(name);
}

/** `ci.yml` is `.github/workflows/ci.yml`, as GitHub names a workflow. */
const workflowPath = (workflow: string): string =>
  workflow.includes("/") ? workflow : `.github/workflows/${workflow}`;

/** Environments without repeats: production, preview, development, then custom ones by ID. */
function environmentsOf(given: readonly string[]): string[] {
  const rank = (environment: string): number =>
    TEAM_ENVIRONMENTS.includes(environment)
      ? TEAM_ENVIRONMENTS.indexOf(environment)
      : TEAM_ENVIRONMENTS.length;
  return [...new Set(given)].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
  );
}

/** An OIDC issuer a grant may name: an https URL on the internet that isn't Vercel's or GitHub's. */
function checkIssuer(issuer: string, trusted: readonly string[]): void {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw invalidGrant(
      `an oidc principal's issuer is an https URL, got ${issuer}`,
    );
  }
  if (VERCEL_ISSUER.test(issuer))
    throw invalidGrant(
      "name Vercel's deployments as a project or all-projects, not as an oidc issuer",
    );
  if (issuer === GITHUB_ISSUER)
    throw invalidGrant(
      "name GitHub Actions runs as a github principal, not as an oidc issuer",
    );
  if (
    url.protocol !== "https:" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw invalidGrant(
      `an oidc principal's issuer is an https URL with no query or credentials, got ${issuer}`,
    );
  if (privateHost(url.hostname))
    throw invalidGrant(
      `an oidc principal's issuer is on the internet, not ${url.hostname}`,
    );
  const name = issuerName(issuer);
  const other = trusted.find(
    (candidate) =>
      candidate !== issuer &&
      /^https:/.test(candidate) &&
      issuerName(candidate) === name,
  );
  if (other !== undefined)
    throw invalidGrant(
      `issuers ${other} and ${issuer} name the same principals, oidc:${name}:<sub>: use ${other}`,
    );
}

/** An issuer's claims, keys and lists sorted; a grant (not a removal) must name a `sub`. */
function checkClaims(
  issuer: string,
  given: Readonly<Record<string, string | readonly string[]>>,
  removal: boolean,
): Record<string, string | string[]> {
  const entries = Object.entries(given);
  if (!removal && !entries.some(([name]) => name === "sub"))
    throw invalidGrant(
      `name a sub for ${issuer}, like project_path:acme/api:*: it signs tokens for everyone it serves, and only a sub says whose a token is`,
    );
  if (entries.length > GRANT_CLAIMS_MAX)
    throw invalidGrant(
      `an oidc principal names at most ${GRANT_CLAIMS_MAX} claims`,
    );
  const claims: Record<string, string | string[]> = {};
  for (const [name, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    const values = typeof value === "string" ? [value] : [...new Set(value)];
    if (values.length === 0 || values.some((one) => one === ""))
      throw invalidGrant(
        `claim ${name} has no value to match: give a string, or a list of them`,
      );
    if (
      values.length > GRANT_VALUES_MAX ||
      values.some((one) => one.length > GRANT_VALUE_MAX)
    )
      throw invalidGrant(
        `claim ${name} lists at most ${GRANT_VALUES_MAX} values of up to ${GRANT_VALUE_MAX} characters`,
      );
    const wild =
      name === "sub" && !removal
        ? values.find((one) => one.includes("*") && subPrefix(one) === null)
        : undefined;
    if (wild === "*")
      throw invalidGrant(
        `sub * is everyone ${issuer} serves: name a sub, or how one starts, like project_path:acme/api:*`,
      );
    if (wild !== undefined)
      throw invalidGrant(
        `a sub's * goes last, right after a : or a /, like project_path:acme/api:*, got ${wild}`,
      );
    const sorted = values.sort();
    claims[name] =
      sorted.length === 1 && sorted[0] !== undefined ? sorted[0] : sorted;
  }
  return claims;
}

/**
 * A principal as a board that verifies tokens itself keeps it, or a 400 `invalid_grant`.
 * `removal`: one to take out of a grant, which goes by who it is. `team`: the board's team, which a
 * named project is kept on. `logins`: the verifier names people by login, so an email is an ID.
 */
function checkPrincipal(
  input: PrincipalInput,
  trusted: readonly string[],
  removal: boolean,
  team: string | null,
  logins: boolean,
): GrantPrincipal {
  switch (input.kind) {
    case "user": {
      if (input.email !== undefined && input.userId !== undefined)
        throw invalidGrant("a user is its email or its userId, not both");
      if (input.email !== undefined && !logins)
        throw invalidGrant(
          `this board can't look up ${input.email}: it verifies tokens itself, so name the user by ID, { kind: 'user', userId }`,
        );
      const login = (
        input.email ??
        (logins && input.userId?.includes("@") ? input.userId : undefined)
      )?.toLowerCase();
      if (login !== undefined) {
        if (!LOGIN.test(login))
          throw invalidGrant(
            `a user here is the login they're known by, like ada@example.com, got ${login}`,
          );
        return { kind: "user", userId: login };
      }
      if (input.userId === undefined || !USER_ID.test(input.userId))
        throw invalidGrant("a user is its userId, letters, numbers, and ._-");
      return { kind: "user", userId: input.userId };
    }
    case "project":
      if (!PROJECT_ID.test(input.project))
        throw invalidGrant(
          `this board can't look up the project ${input.project}: it verifies tokens itself, so name it by ID, prj_…`,
        );
      if (removal)
        return { kind: "project", projectId: input.project, environments: [] };
      if (input.environments === undefined)
        throw invalidGrant(
          "a project names the environments its deployments get in from, like ['production']",
        );
      return {
        kind: "project",
        projectId: input.project,
        environments: environmentsOf(input.environments),
        ...(team !== null && { teamId: team }),
      };
    case "all-projects": {
      if (removal) return { kind: "all-projects", environments: [] };
      if (input.environments === undefined)
        throw invalidGrant(
          "all-projects names the environments its deployments get in from, like ['production']",
        );
      const custom = input.environments.filter(
        (environment) => !TEAM_ENVIRONMENTS.includes(environment),
      );
      if (custom[0] !== undefined)
        throw invalidGrant(
          `all-projects names production, preview, or development: ${custom[0]} is one project's`,
        );
      return {
        kind: "all-projects",
        environments: environmentsOf(input.environments),
      };
    }
    case "github":
      if (!REPOSITORY.test(input.repository))
        throw invalidGrant(
          `a github principal's repository is owner/name, got ${input.repository}`,
        );
      return {
        kind: "github",
        repository: input.repository,
        ...(input.workflow !== undefined && {
          workflow: workflowPath(input.workflow),
        }),
        ...(input.branch !== undefined && {
          branch: input.branch.replace(/^refs\/heads\//, ""),
        }),
        ...(input.event !== undefined && { event: input.event }),
      };
    case "oidc":
      checkIssuer(input.issuer, trusted);
      return {
        kind: "oidc",
        issuer: input.issuer,
        claims: checkClaims(input.issuer, input.claims, removal),
        ...(input.audience !== undefined && { audience: input.audience }),
      };
    case "app":
      if (!APP_ID.test(input.app))
        throw invalidGrant(
          `an app is its client ID, letters, numbers, and ._-, got ${input.app}`,
        );
      return { kind: "app", clientId: input.app };
    case "all-users":
    case "all-apps":
    case "everyone":
      return { kind: input.kind };
  }
}

/** Two principals with one key are the same principal. */
const principalKey = (principal: GrantPrincipal): string =>
  JSON.stringify(principal);

/** The OIDC issuers grants name. */
const grantIssuers = (
  grants: readonly { principals: readonly GrantPrincipal[] }[],
): string[] => [
  ...new Set(
    grants.flatMap((grant) =>
      grant.principals.flatMap((principal) =>
        principal.kind === "oidc" ? [principal.issuer] : [],
      ),
    ),
  ),
];

const PERMISSION_ORDER = new Map<string, number>(
  PERMISSIONS.map((permission, index) => [permission, index]),
);

/**
 * A grant's `can`, as written and normalized the way Board keeps it (`*` first, then patterns
 * sorted; each list deduplicated in permission order), or a 400 `invalid_grant`. Board's own
 * pattern and permission checks run through `compileAccess`.
 */
function checkCan(can: CanInput): WrittenCan {
  const entries = Object.entries(can);
  if (entries.length === 0)
    throw invalidGrant(
      "a grant's can names at least one channel pattern, like { '*': ['read'] }",
    );
  if (entries.length > CAN_PATTERNS_MAX)
    throw invalidGrant(
      `a grant's can names at most ${CAN_PATTERNS_MAX} channel patterns`,
    );
  const out: Record<string, "all" | Permission[]> = {};
  for (const [pattern, grant] of entries.sort(([a], [b]) =>
    a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b),
  )) {
    for (const permission of grant === "all" ? [] : grant) {
      if (!PERMISSION_ORDER.has(permission))
        throw invalidGrant(
          `unknown permission ${permission} at ${pattern}: use ${PERMISSIONS.join(", ")}, or all`,
        );
    }
    const written: "all" | Permission[] =
      grant === "all"
        ? "all"
        : [...new Set(grant as Permission[])].sort(
            (a, b) =>
              (PERMISSION_ORDER.get(a) ?? 0) - (PERMISSION_ORDER.get(b) ?? 0),
          );
    try {
      compileAccess({ [pattern]: written });
    } catch (error) {
      if (error instanceof InvalidCan) throw invalidGrant(error.message);
      throw error;
    }
    out[pattern] = written;
  }
  return out;
}

/** Principals checked, without repeats, and a `can` kept as written. */
function checkGrant(
  body: { principals: readonly PrincipalInput[]; can: CanInput },
  trusted: readonly string[],
  team: string | null,
  logins: boolean,
): { principals: GrantPrincipal[]; can: WrittenCan } {
  if (body.principals.length === 0)
    throw invalidGrant("a grant names at least one principal");
  if (body.principals.length > GRANT_PRINCIPALS_MAX)
    throw invalidGrant(
      `a grant names at most ${GRANT_PRINCIPALS_MAX} principals`,
    );
  const seen = [...trusted];
  const checked = body.principals.map((input) => {
    const principal = checkPrincipal(input, seen, false, team, logins);
    if (principal.kind === "oidc") seen.push(principal.issuer);
    return principal;
  });
  return {
    principals: [
      ...new Map(
        checked.map((principal) => [principalKey(principal), principal]),
      ).values(),
    ],
    can: checkCan(body.can),
  };
}

/** Whether `removal` takes `principal` out of a grant: the same one, whatever its environments. */
function removes(removal: GrantPrincipal, principal: GrantPrincipal): boolean {
  if (removal.kind !== principal.kind) return false;
  switch (removal.kind) {
    case "user":
      return principal.kind === "user" && removal.userId === principal.userId;
    case "project":
      return (
        principal.kind === "project" &&
        removal.projectId === principal.projectId
      );
    case "github":
      return (
        principal.kind === "github" &&
        removal.repository === principal.repository &&
        (removal.workflow === undefined ||
          removal.workflow === principal.workflow) &&
        (removal.branch === undefined || removal.branch === principal.branch) &&
        (removal.event === undefined || removal.event === principal.event)
      );
    case "oidc":
      return (
        principal.kind === "oidc" &&
        removal.issuer === principal.issuer &&
        removal.audience === principal.audience &&
        JSON.stringify(removal.claims) === JSON.stringify(principal.claims)
      );
    case "app":
      return (
        principal.kind === "app" && removal.clientId === principal.clientId
      );
    default:
      return true;
  }
}

/** `added` joined into `principal` when it's the same one (a project's environments together); else null. */
function joined(
  added: GrantPrincipal,
  principal: GrantPrincipal,
): GrantPrincipal | null {
  if (added.kind === "project" && principal.kind === "project") {
    if (added.projectId !== principal.projectId) return null;
    return {
      ...principal,
      environments: environmentsOf([
        ...principal.environments,
        ...added.environments,
      ]),
    };
  }
  if (added.kind === "all-projects" && principal.kind === "all-projects") {
    return {
      ...principal,
      environments: environmentsOf([
        ...principal.environments,
        ...added.environments,
      ]),
    };
  }
  return principalKey(added) === principalKey(principal) ? principal : null;
}

// ---------------------------------------------------------------------------
// Who may change grants, and how a change is judged (ports of Board's own).
// ---------------------------------------------------------------------------

/** The caller as the judge reads it: its principal (with what board() let it do), and its actor. */
interface GrantCaller {
  principal: Known & { access: Access };
  actor: string;
}

/** The caller as a grant write sees it: board()'s verified identity, or this deployment's own code. */
function grantCallerOf(caller: Caller): GrantCaller {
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
function lists({ principal }: GrantCaller): boolean {
  if (principal.access.at("manage", "*")) return true;
  return (
    isOwner(principal) &&
    (principal.scope === undefined ||
      compileAccess(parseCan(principal.scope)).at("manage", "*"))
  );
}

function mayList(who: GrantCaller, what: string): void {
  if (!lists(who))
    throw forbidden(`this token can't ${what}: it needs manage at *`);
}

/** For a caller that may not list grants, one beyond its reach answers as one that isn't there. */
const unreachable = (what: string): HttpError =>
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

type AccessIn = (
  principal: Known,
  grants: readonly StoredGrant[],
) => Promise<Access | null>;

interface Standing {
  caller: Access;
  own: Access;
  then?: { caller: Access; own: Access };
}

const NO_ACCESS = compileAccess([]);

/** What the caller may do on `grants`, and by its own limits alone: null for an owner nothing narrows. */
async function changerAccess(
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
async function standingOf(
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

interface Named {
  what: string;
  doing: string;
}
const THIS_GRANT: Named = { what: "this grant", doing: "this grant" };
const ISSUER: Named = {
  what: "naming an oidc issuer",
  doing: "naming an oidc issuer",
};

/** A refusal unless `standing` may change grants so: 403 for what it may not do, 409 `grant_lockout` for what it couldn't take back. */
function judge(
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

async function mayGrant(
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
const namesIssuer = (principals: readonly GrantPrincipal[]): boolean =>
  principals.some((principal) => principal.kind === "oidc");

// ---------------------------------------------------------------------------
// Explain's named principal (a port of Board's own).
// ---------------------------------------------------------------------------

/** The principal an explain query names, as a token of its would make it. */
function principalNamed(
  query: ExplainInput,
  team: string | null,
  logins: boolean,
): Known {
  if (query.user !== undefined) {
    if (query.user.includes("@")) {
      if (!logins)
        throw badRequest(
          `this board can't look up ${query.user}: it verifies tokens itself, so name the user by ID`,
        );
      const login = query.user.toLowerCase();
      return { id: `vercel:user:${login}`, kind: "person", handle: login };
    }
    return {
      id: `vercel:user:${query.user}`,
      kind: "person",
      handle: query.user,
    };
  }
  if (query.project !== undefined) {
    if (!PROJECT_ID.test(query.project))
      throw badRequest(
        `this board can't look up the project ${query.project}: it verifies tokens itself, so name it by ID, prj_…`,
      );
    const environment = query.environment ?? "production";
    return {
      id: `vercel:project:${query.project}:${environment}`,
      kind: "deployment",
      handle: query.project,
      facts: {
        issuer: "vercel",
        iss: "",
        claims: {
          project_id: query.project,
          environment,
          ...(team !== null && { owner_id: team }),
        },
      },
    };
  }
  if (query.github !== undefined) {
    const repository = query.github;
    const branch = query.branch ?? "main";
    const claims: Record<string, string> = { repository };
    if (query.workflow !== undefined)
      claims.workflow_ref = `${repository}/${workflowPath(query.workflow)}@refs/heads/${branch}`;
    claims.ref = `refs/heads/${branch}`;
    if (query.event !== undefined) claims.event_name = query.event;
    return {
      id: `github:repo:${repository}`,
      kind: "workflow",
      handle: repository,
      facts: { issuer: "github", iss: GITHUB_ISSUER, claims },
    };
  }
  const iss = query.oidc ?? "";
  const claims: Record<string, string> = {};
  for (const pair of query.claim ?? []) {
    const at = pair.indexOf("=");
    if (at <= 0)
      throw badRequest(`a claim is name=value, and ${pair} isn't one`);
    claims[pair.slice(0, at)] = pair.slice(at + 1);
  }
  let name: string;
  try {
    name = issuerName(iss);
  } catch {
    throw badRequest(`an oidc issuer is an https URL, got ${iss}`);
  }
  return {
    id: `oidc:${name}:${claims.sub ?? "explain"}`,
    kind: "workflow",
    handle: claims.sub ?? "oidc",
    facts: {
      issuer: "oidc",
      iss,
      claims,
      ...(query.audience !== undefined && { audiences: [query.audience] }),
    },
  };
}

// ---------------------------------------------------------------------------
// Renames (ports of Board's own).
// ---------------------------------------------------------------------------

/** Why a channel can't keep its access through a rename: 409 `channel_granted`. */
function renameRefused(
  refused: GrantsRenameRefusal,
  from: string,
  listed: boolean,
): HttpError {
  const refusal = (message: string, hint: string): HttpError =>
    new HttpError(409, "channel_granted", message, { hint });
  const and = (ids: readonly string[]): string =>
    ids.length > 1
      ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1) ?? ""}`
      : (ids[0] ?? "");
  const these = (ids: readonly string[]): string =>
    listed ? and(ids) : ids.length > 1 ? "grants" : "a grant";
  const those = (ids: readonly string[]): string =>
    listed ? and(ids) : ids.length > 1 ? "those grants" : "that grant";
  switch (refused.reason) {
    case "nested": {
      const [near, far] = refused.patterns;
      const [nearer, farther] = refused.grants;
      return refusal(
        `${these(nearer)} at ${near} and ${these(farther)} at ${far} both decide ${from}: only one can go with it`,
        `Take ${near} out of ${those(nearer)} or ${far} out of ${those(farther)}, or close ${near} to everyone.`,
      );
    }
    case "granted":
      return refusal(
        `${these(refused.grants)} ${refused.grants.length > 1 ? "name" : "names"} ${refused.pattern} already, and would decide ${from} there`,
        `Take ${refused.pattern} out of ${those(refused.grants)}, or rename ${from} to another path.`,
      );
    case "channel":
      return refusal(
        `a channel is under ${refused.pattern} already, which the grants of ${from} would reach`,
        `Rename ${from} to a path with no channel under it.`,
      );
    case "full":
      return refusal(
        `${these([refused.grant])} reaches ${from} and has no room for another pattern`,
        `Take a pattern out of ${those([refused.grant])} first.`,
      );
  }
}

// ---------------------------------------------------------------------------
// Storage.
// ---------------------------------------------------------------------------

/** Patterns in Board's order, `*` first and the rest sorted: bd's JSON store keeps keys in its own. */
const ordered = (can: WrittenCan): WrittenCan =>
  Object.fromEntries(
    Object.entries(can).sort(([a], [b]) =>
      a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b),
    ),
  );

/** One stored record back as a grant, or null for one that doesn't decode. */
function decodeRow(
  id: number,
  data: Record<string, JsonValue>,
): GrantRow | null {
  const { principals, can, by, at } = data;
  if (!Array.isArray(principals) || principals.length === 0) return null;
  if (can === null || typeof can !== "object" || Array.isArray(can))
    return null;
  if (by !== null && typeof by !== "string") return null;
  if (at !== null && typeof at !== "string") return null;
  if (
    !principals.every(
      (one) =>
        one !== null &&
        typeof one === "object" &&
        !Array.isArray(one) &&
        typeof one.kind === "string",
    )
  )
    return null;
  // Written by this module from checked principals and a checked `can`.
  return {
    id,
    principals: principals as unknown as GrantPrincipal[],
    can: ordered(can as unknown as WrittenCan),
    by,
    at,
  };
}

/** A grant as its record: JSON all the way down. */
const encodeRow = (row: GrantRow): Record<string, JsonValue> =>
  JSON.parse(
    JSON.stringify({
      id: row.id,
      principals: row.principals,
      can: row.can,
      by: row.by,
      at: row.at,
      revoked: false,
    }),
  ) as Record<string, JsonValue>;

async function readState(persisted: PersistedStore): Promise<GrantState> {
  const grants = new Map<number, GrantRow>(
    STARTING_GRANTS.map((row) => [row.id, structuredClone(row)]),
  );
  let next = FIRST_FREE_ID;
  // Strict list refuses a corrupt grant document when no healthy document exists,
  // avoiding a redundant `persisted.get` scan before `persisted.list`.
  for (const record of await persisted.list("grant", { strict: true })) {
    const id = indexOf(record.key);
    if (id === null) continue;
    next = Math.max(next, id + 1);
    if (record.data.revoked === true) {
      grants.delete(id);
      continue;
    }
    const row = decodeRow(id, record.data);
    if (row === null) grants.delete(id);
    else grants.set(id, row);
  }
  return { grants, next };
}

// ---------------------------------------------------------------------------
// The routes.
// ---------------------------------------------------------------------------

export function createGrantRoutes(deps: GrantRouteDeps): GrantRoutes {
  const store = deps.store;
  const persisted = createPersistedStore(store);
  let cached: GrantState | null = null;
  /** Counts grant writes: a read that began before one may answer without it. */
  let writes = 0;

  const binding = (): BoardBinding => {
    const bound = store.binding();
    if (bound === null)
      throw new HttpError(
        500,
        "internal",
        "the grants were asked for before board() bound the backend",
      );
    return bound;
  };
  const accessIn: AccessIn = (principal, grants) =>
    binding().accessNow(principal, grants);
  const team = async (): Promise<string | null> =>
    (await binding().project()).teamId;
  const logins = (): boolean => binding().logins;

  /** The grants as they are: the in-memory copy, read from bd once. */
  const current = async (): Promise<GrantState> => {
    while (cached === null) {
      await store.ensureReady();
      const began = writes;
      const read = await readState(persisted);
      if (began === writes) cached ??= read;
    }
    return cached;
  };

  /**
   * One grant write: under the grants' gate, the grants re-read from bd, `decide` judges and
   * answers the rows to write (and what to return); they land in one document write.
   */
  const write = async <T>(
    decide: (state: GrantState) => Promise<{
      rows: { key: string; data: Record<string, JsonValue> }[];
      out: T;
    }>,
  ): Promise<T> => {
    await store.ensureReady();
    return store.gate.run("grants", async () => {
      const state = await readState(persisted);
      cached = state;
      const { rows, out } = await decide(state);
      if (rows.length > 0) {
        try {
          await persisted.putAll("grant", rows);
        } finally {
          // Whatever became of the write, the copy from before it is stale.
          writes += 1;
          cached = null;
        }
        // Apply the committed rows onto `state` in memory rather than spawning
        // a redundant post-write `readState` scan.
        for (const { key, data } of rows) {
          const id = indexOf(key);
          if (id === null) continue;
          state.next = Math.max(state.next, id + 1);
          if (data.revoked === true) {
            state.grants.delete(id);
            continue;
          }
          const decoded = decodeRow(id, data);
          if (decoded === null) state.grants.delete(id);
          else state.grants.set(id, decoded);
        }
        cached = state;
      }
      return out;
    });
  };

  const tombstone = (id: number): Record<string, JsonValue> => ({
    id,
    revoked: true,
  });

  /** Makes `bodies`' grants in one write, all or none, judged together. */
  const create = async (
    who: GrantCaller,
    bodies: readonly { principals: readonly PrincipalInput[]; can: CanInput }[],
    lockMeOut: boolean,
  ): Promise<GrantView[]> => {
    const boardTeam = await team();
    const at = new Date().toISOString();
    return write(async (state) => {
      const before = storedOf(state);
      const made: GrantRow[] = [];
      for (const body of bodies) {
        const checked = checkGrant(
          body,
          grantIssuers([...before, ...made]),
          boardTeam,
          logins(),
        );
        made.push({
          id: state.next + made.length,
          ...checked,
          by: who.actor,
          at,
        });
      }
      const after = [...before, ...made.map(storedGrant)];
      const standing = await standingOf(
        who,
        before,
        accessIn,
        lockMeOut ? undefined : after,
      );
      made.forEach((grant, index) => {
        const named =
          made.length === 1
            ? THIS_GRANT
            : {
                what: `grant ${index + 1} of ${made.length}`,
                doing: `grant ${index + 1} of ${made.length}`,
              };
        judge(who, standing, { changed: { can: grant.can } }, after, named);
        if (namesIssuer(grant.principals))
          judge(
            who,
            standing && { caller: standing.caller, own: standing.own },
            { changed: { can: { "*": "all" } } },
            after,
            ISSUER,
          );
      });
      return {
        rows: made.map((row) => ({
          key: grantId(row.id),
          data: encodeRow(row),
        })),
        out: made.map(grantView),
      };
    });
  };

  const routes: GrantRouteTable = {
    /** The board's grants: needs `manage` at `*`, or the owner. */
    async grants(caller) {
      const who = grantCallerOf(caller);
      mayList(who, "list grants");
      const state = await current();
      return {
        grants: [...state.grants.values()]
          .sort((a, b) => a.id - b.id)
          .map(grantView),
      };
    },

    async createGrant(caller, { lockMeOut, ...body }) {
      const [grant] = await create(
        grantCallerOf(caller),
        [body],
        lockMeOut === true,
      );
      if (grant === undefined)
        throw new HttpError(500, "internal", "a grant was judged and not made");
      return { grant };
    },

    async createGrants(caller, { grants, lockMeOut }) {
      return {
        grants: await create(grantCallerOf(caller), grants, lockMeOut === true),
      };
    },

    /** Adds and removes principals, or replaces `can`; 404 `grant_not_found` for one that isn't there. */
    async updateGrant(caller, { id, add, remove, can, lockMeOut }) {
      const who = grantCallerOf(caller);
      const boardTeam = await team();
      const at = new Date().toISOString();
      return write(async (state) => {
        const index = indexOf(id);
        const row = index === null ? undefined : state.grants.get(index);
        if (row === undefined) {
          if (!lists(who)) throw unreachable(`update ${id}`);
          throw new HttpError(404, "grant_not_found", `grant not found: ${id}`);
        }
        const before = storedOf(state);
        const named = { what: `update ${id}`, doing: `updating ${id}` };
        const without = before.filter((other) => other.id !== grantId(row.id));
        await mayGrant(
          who,
          { revoked: { can: row.can } },
          before,
          without,
          accessIn,
          named,
          undefined,
        );
        const others = grantIssuers(without);
        let principals = [...row.principals];
        for (const input of remove ?? []) {
          const removal = checkPrincipal(input, others, true, null, logins());
          const kept = principals.filter(
            (principal) => !removes(removal, principal),
          );
          if (kept.length === principals.length)
            throw badRequest(
              `${id} doesn't name that ${removal.kind} principal`,
              "not_in_grant",
            );
          principals = kept;
        }
        for (const input of add ?? []) {
          const added = checkPrincipal(
            input,
            [...others, ...grantIssuers([{ principals }])],
            false,
            boardTeam,
            logins(),
          );
          const slot = principals.findIndex(
            (principal) => joined(added, principal) !== null,
          );
          const existing = slot === -1 ? undefined : principals[slot];
          const merged =
            existing === undefined ? null : joined(added, existing);
          if (merged === null) principals.push(added);
          else principals[slot] = merged;
        }
        if (principals.length === 0)
          throw badRequest(
            `that leaves ${id} naming no one: revoke it instead`,
            "grant_empty",
          );
        if (principals.length > GRANT_PRINCIPALS_MAX)
          throw invalidGrant(
            `a grant names at most ${GRANT_PRINCIPALS_MAX} principals`,
          );
        const next = can === undefined ? row.can : checkCan(can);
        const updated: GrantRow = {
          id: row.id,
          principals,
          can: next,
          by: who.actor,
          at,
        };
        const after = [...without, storedGrant(updated)];
        await mayGrant(
          who,
          {
            revoked: { can: row.can },
            ...((add !== undefined || can !== undefined) && {
              changed: { can: next },
            }),
          },
          before,
          after,
          accessIn,
          named,
          lockMeOut === true ? undefined : after,
        );
        const fresh = principals.filter(
          (principal) => !row.principals.includes(principal),
        );
        if (namesIssuer(fresh))
          await mayGrant(
            who,
            { changed: { can: { "*": "all" } } },
            before,
            after,
            accessIn,
            ISSUER,
            undefined,
          );
        return {
          rows: [{ key: grantId(row.id), data: encodeRow(updated) }],
          out: { grant: grantView(updated) },
        };
      });
    },

    /** What decides a channel for the caller, or with `manage` at `*`, for a principal it names. */
    async explain(caller, query): Promise<Explanation> {
      const who = grantCallerOf(caller);
      const named =
        query.user !== undefined ||
        query.project !== undefined ||
        query.github !== undefined ||
        query.oidc !== undefined ||
        query.app !== undefined;
      if (named) mayList(who, "explain what another principal may do");
      if (query.app !== undefined) {
        return {
          channel: query.channel,
          pattern: null,
          over: [],
          level: null,
          grants: [],
          capped: null,
          can: [],
        };
      }
      const { id, kind, handle, facts, scope } = who.principal;
      const principal: Known = named
        ? principalNamed(query, await team(), logins())
        : {
            id,
            kind,
            handle,
            ...(facts !== undefined && { facts }),
            ...(scope !== undefined && { scope }),
          };
      const state = await current();
      const decided = await binding().explain(principal, query.channel);
      const shown = lists(who) ? decided.grants : [];
      return {
        channel: query.channel,
        pattern: decided.pattern,
        over: decided.over,
        level: decided.level,
        grants: shown.flatMap((grant) => {
          const row = state.grants.get(indexOf(grant.id) ?? 0);
          return row === undefined ? [] : [grantView(row)];
        }),
        capped: null,
        can: decided.permissions,
      };
    },

    /** `revoked: false` when it was already gone. */
    async revokeGrant(caller, { id, lockMeOut }) {
      const who = grantCallerOf(caller);
      return write<{ revoked: boolean }>(async (state) => {
        const index = indexOf(id);
        const row = index === null ? undefined : state.grants.get(index);
        if (row === undefined) {
          if (!lists(who)) throw unreachable(`revoke ${id}`);
          return { rows: [], out: { revoked: false } };
        }
        const before = storedOf(state);
        const after = before.filter((other) => other.id !== grantId(row.id));
        await mayGrant(
          who,
          { revoked: { can: row.can } },
          before,
          after,
          accessIn,
          { what: `revoke ${id}`, doing: `revoking ${id}` },
          lockMeOut === true ? undefined : after,
        );
        return {
          rows: [{ key: grantId(row.id), data: tombstone(row.id) }],
          out: { revoked: true },
        };
      });
    },
  };

  /** Every channel path on the board, from the channel labels bd counts. */
  const channelPaths = async (): Promise<string[]> => {
    const answer = await store.run(["label", "list-all", "--json"]);
    const raws = Array.isArray(answer.data) ? answer.data : [];
    const prefix = `${store.codec.namespace}.channel=`;
    const paths: string[] = [];
    for (const raw of raws) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw))
        continue;
      const { label, count } = raw as Record<string, unknown>;
      if (typeof count === "number" && count <= 0) continue;
      if (typeof label === "string" && label.startsWith(prefix))
        paths.push(label.slice(prefix.length));
    }
    return paths;
  };

  /**
   * A rename's grants: `renamedGrants`' rule, judged as Board judges it (`manage` where the
   * channel is and where it goes, and reach at every line written or taken out). bd can't write
   * the grants and the channel's move at once, so the lines that change no channel's access
   * (`first`) land now, before the move, and the rest (`then`) once it's done. A grant someone
   * changed in between keeps their change: `then` only lands on a grant still as `first` left it.
   */
  const renameGrants: RenameGrants = async (caller, { from, to }) => {
    const who = grantCallerOf(caller);
    const paths = await channelPaths();
    const under = {
      from: paths.some((path) => path !== from && path.startsWith(`${from}/`)),
      to: paths.some((path) => path.startsWith(`${to}/`)),
    };
    const at = new Date().toISOString();
    const planned = await write(async (state) => {
      const before = storedOf(state);
      const result = renamedGrants({ grants: before, from, to, under });
      if ("refused" in result)
        throw renameRefused(result.refused, from, lists(who));
      const standing = await changerAccess(who, before, accessIn);
      if (standing !== null) {
        for (const channel of [from, to]) {
          if (!standing.caller.can("manage", channel))
            throw forbidden(`this token can't manage ${channel}`);
        }
        if (result.patterns.length > 0) {
          const after = before.map((grant) => {
            const change = result.then.find((one) => one.id === grant.id);
            return change === undefined ? grant : { ...grant, can: change.can };
          });
          const refused = checkGrantChange({
            ...standing,
            after,
            revoked: {
              can: Object.fromEntries(
                result.patterns.map((pattern) => [pattern, []]),
              ),
            },
          });
          if (refused !== null)
            throw forbidden(
              lists(who)
                ? `this token can't rename ${from}: its grants would change at ${refused.pattern}, where you can't manage grants`
                : `this token can't rename ${from}: it needs manage wherever the channel's grants would change`,
            );
        }
      }
      const rowsOf = (
        changes: readonly { id: string; can: WrittenCan }[],
      ): GrantRow[] =>
        changes.flatMap((change) => {
          const row = state.grants.get(indexOf(change.id) ?? 0);
          return row === undefined
            ? []
            : [{ ...row, can: change.can, by: who.actor, at }];
        });
      const first = rowsOf(result.first);
      // What each grant `then` changes should still say when `then` lands: as `first` left it,
      // or as it was here when `first` didn't touch it.
      const expected = new Map<number, string>();
      for (const row of rowsOf(result.then)) {
        const left = first.find((one) => one.id === row.id);
        const was = left?.can ?? state.grants.get(row.id)?.can;
        if (was !== undefined) expected.set(row.id, canonical(was));
      }
      return {
        rows: first.map((row) => ({
          key: grantId(row.id),
          data: encodeRow(row),
        })),
        out: { then: rowsOf(result.then), expected },
      };
    });
    return async () => {
      if (planned.then.length === 0) return;
      await write(async (state) => {
        const rows = planned.then.flatMap((row) => {
          const now = state.grants.get(row.id);
          if (now === undefined) return [];
          if (canonical(now.can) !== planned.expected.get(row.id)) return [];
          return [{ key: grantId(row.id), data: encodeRow(row) }];
        });
        return { rows, out: undefined };
      });
    };
  };

  const trust: Trust = {
    grants: async () => storedOf(await current()),
  };

  return { routes: guardBdRoutes(routes), trust, renameGrants };
}
