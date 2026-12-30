import { HttpError } from "@vercel/board";
import {
  compileAccess,
  InvalidCan,
  PERMISSIONS,
  subPrefix,
  type GrantsRenameRefusal,
  type Known,
  type Permission,
} from "@vercel/board/access";
import {
  CAN_PATTERNS_MAX,
  GRANT_CLAIMS_MAX,
  GRANT_PRINCIPALS_MAX,
  GRANT_VALUE_MAX,
  GRANT_VALUES_MAX,
  type CanInput,
  type ExplainInput,
  type GrantPrincipal,
  type PrincipalInput,
  type WrittenCan,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Errors, as Board words them.
// ---------------------------------------------------------------------------

export const badRequest = (
  message: string,
  code = "invalid_request",
): HttpError => new HttpError(400, code, message);

export const forbidden = (message: string): HttpError =>
  new HttpError(403, "forbidden", message);

export const invalidGrant = (message: string): HttpError =>
  badRequest(message, "invalid_grant");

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
export function issuerName(iss: string): string {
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
export function checkPrincipal(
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
export const principalKey = (principal: GrantPrincipal): string =>
  JSON.stringify(principal);

/** The OIDC issuers grants name. */
export const grantIssuers = (
  grants: readonly { principals: readonly GrantPrincipal[] }[],
): string[] => {
  const seen = new Set<string>();
  for (let i = 0; i < grants.length; i += 1) {
    const principals = grants[i]!.principals;
    for (let j = 0; j < principals.length; j += 1) {
      const principal = principals[j]!;
      if (principal.kind === "oidc") seen.add(principal.issuer);
    }
  }
  return [...seen];
};

const PERMISSION_ORDER = new Map<string, number>(
  PERMISSIONS.map((permission, index) => [permission, index]),
);

/**
 * A grant's `can`, as written and normalized the way Board keeps it (`*` first, then patterns
 * sorted; each list deduplicated in permission order), or a 400 `invalid_grant`. Board's own
 * pattern and permission checks run through `compileAccess`.
 */
export function checkCan(can: CanInput): WrittenCan {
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
export function checkGrant(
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
export function removes(
  removal: GrantPrincipal,
  principal: GrantPrincipal,
): boolean {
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
export function joined(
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
// Explain's named principal (a port of Board's own).
// ---------------------------------------------------------------------------

/** The principal an explain query names, as a token of its would make it. */
export function principalNamed(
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
export function renameRefused(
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
