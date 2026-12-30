import { createHash, randomBytes } from "node:crypto";
import { HttpError, type Caller } from "@vercel/board";
import { FULL_ACCESS, parseCan } from "@vercel/board/access";
import type { BdResult } from "../../bd/transport.ts";
import { deriveActorSlug } from "../../model/actors.ts";
import { creatorOf } from "../../model/metadata.ts";
import { isOrUnder, isProfileName } from "../../model/profiles.ts";
import type { BdIssue, MetadataCodec } from "../../model/types.ts";
import {
  LEASE_CAP_S,
  LEASE_MIN_S,
  TASK_LABEL,
  leaseOutsideBand,
  type TaskAuthor,
  type TaskRecord,
  type TaskState,
} from "../../tasks/record.ts";
import {
  LEASE_DEFAULT_S,
  type RouteIdentity,
  type TaskEntry,
  type TaskIssueRow,
  type TaskRow,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Protocol failure shorthands: every path answers Board's error shape.
// ---------------------------------------------------------------------------

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function conflict(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

export function claimLost(id: string): HttpError {
  return conflict("claim_lost", `this claim on ${id} is over: claim it again`);
}

export function taskClaimed(id: string, until: string | null): HttpError {
  return conflict(
    "task_claimed",
    until === null ? `${id} is claimed` : `${id} is claimed until ${until}`,
  );
}

export function taskFinished(id: string, state: string): HttpError {
  return conflict("task_finished", `${id} is ${state}`);
}

export function taskNotOwned(id: string, channel: string): HttpError {
  return new HttpError(
    403,
    "task_not_owned",
    `${id} is someone else's task: its owner as itself, the profile that made it, or manage in ${channel} changes it`,
  );
}

export function invalidNeed(value: string, why: string): HttpError {
  return badRequest(`needs: ${JSON.stringify(value)} ${why}`, "invalid_needs");
}

export function notATask(id: string): HttpError {
  return new HttpError(404, "not_a_task", `${id} isn't a task`);
}

export function trackerFrozen(error: unknown): HttpError {
  const detail = error instanceof Error ? error.message : String(error);
  return new HttpError(
    503,
    "tracker_frozen",
    `the tracker is frozen for migration; try again when it lifts: ${detail}`,
  );
}

/** Whether bd refused a write because another actor holds the claim. */
export function isClaimRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "BdClaimRaceError" ||
      error.name === "BdLostGuardError" ||
      error.name === "BdNotHolderError")
  );
}

export function internalAt(message: string): HttpError {
  return new HttpError(500, "internal", message);
}

// ---------------------------------------------------------------------------
// Identity: who a caller is, mirroring the threads routes' normalization.
// ---------------------------------------------------------------------------

export function identityOf(caller: Caller): RouteIdentity {
  if ("identity" in caller) {
    const { principal, author, actor } = caller.identity;
    return {
      actorId: author.actor,
      principalId: author.principal,
      profile: author.profile,
      access: principal.access,
      handle: actor.handle,
      resolved: true,
      expiresAt:
        principal.expiresAt === undefined || principal.expiresAt === null
          ? null
          : principal.expiresAt.toISOString(),
      card: {
        // The bd actor slug the principal maps to (the mapIdentity
        // derivation), never the raw principal id: authorship reads back
        // through this card, so `by.actor` stays a valid BEADS_ACTOR shape.
        actor: deriveActorSlug(author.actor),
        actorId: author.actor,
        principal: author.principal,
        profile: author.profile,
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar ?? null,
        ...(actor.via !== undefined && { via: { ...actor.via } }),
        ...(actor.platform !== undefined && { platform: actor.platform }),
        ...(actor.person !== undefined && { person: actor.person }),
      },
    };
  }
  const actorId =
    caller.self === null ? "board:client" : `board:client:${caller.self}`;
  const access =
    caller.can === undefined
      ? FULL_ACCESS
      : FULL_ACCESS.narrow(parseCan(caller.can));
  return {
    actorId,
    principalId: actorId,
    profile: null,
    access,
    handle: caller.self ?? "client",
    resolved: false,
    expiresAt: null,
    card: {
      actor: actorId,
      actorId,
      principal: actorId,
      profile: null,
      kind: "deployment",
      handle: caller.self ?? "client",
      name: caller.self ?? "client",
      avatar: null,
    },
  };
}

/** The `Author` shape for `assignedBy` / `needsBy` on task records. */
export function authorRecordOf(identity: RouteIdentity): TaskAuthor {
  return {
    actor: identity.actorId,
    principal: identity.principalId,
    profile: identity.profile,
  };
}

/**
 * Whether `identity` may claim a task assigned to `task.for`: its owner's
 * principal writing as that profile or a profile above it (`claude` may
 * claim what's for `claude/812`), never the principal itself.
 */
export function assignedTo(task: TaskRecord, identity: RouteIdentity): boolean {
  return (
    task.for !== null &&
    task.owner === identity.principalId &&
    identity.actorId !== identity.principalId &&
    isOrUnder(identity.actorId, task.for)
  );
}

// ---------------------------------------------------------------------------
// Decoding & pure utilities.
// ---------------------------------------------------------------------------

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Decode one bd list row into what tasks read, or null. */
export function decodeTaskRow(
  codec: MetadataCodec,
  raw: unknown,
): TaskRow | null {
  const row = asRecord(raw);
  if (row === null) return null;
  const id = row.id;
  if (typeof id !== "string" || id === "") return null;
  let metadata: unknown = row.metadata;
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata) as unknown;
    } catch {
      metadata = undefined;
    }
  }
  let seq = 0;
  const blob = asRecord(metadata);
  if (blob !== null) {
    const carried = blob[`${codec.namespace}.seq`];
    if (typeof carried === "number" && Number.isSafeInteger(carried)) {
      seq = carried;
    }
  }
  return {
    id,
    title: typeof row.title === "string" ? row.title : "",
    description:
      typeof row.description === "string" ? row.description : undefined,
    status: typeof row.status === "string" ? row.status : "",
    assignee:
      typeof row.assignee === "string" && row.assignee !== ""
        ? row.assignee
        : null,
    labels: Array.isArray(row.labels)
      ? row.labels.filter((entry): entry is string => typeof entry === "string")
      : [],
    metadata,
    createdAt: typeof row.created_at === "string" ? row.created_at : "",
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    createdBy: creatorOf(codec.namespace, row.created_by, metadata),
    seq,
  };
}

/** A task row as the threads routes' IssueRow, so views build from either. */
export function toIssueRow(row: TaskRow): TaskIssueRow {
  const issue: BdIssue = {
    id: row.id,
    title: "",
    description: row.description ?? "",
    status: row.status,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    created_by: row.createdBy,
    metadata: row.metadata,
  };
  return { issue, labels: row.labels, seq: row.seq, assignee: row.assignee };
}

/** The bd id a create answered, from either output shape bd uses. */
export function createdIdOf(result: BdResult): string | null {
  const row = Array.isArray(result.data)
    ? asRecord(result.data[0])
    : asRecord(result.data);
  const id = row?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** The channel a task lives in, from its backend-owned bd label. */
export function channelOf(ns: string, row: TaskRow): string {
  const prefix = `${ns}.channel=`;
  for (const label of row.labels) {
    if (label.startsWith(prefix)) return label.slice(prefix.length);
  }
  return "";
}

/** The board.task label a row carries, if any. */
export function taskLabelOf(row: TaskRow): string | null {
  const prefix = `${TASK_LABEL}=`;
  for (const label of row.labels) {
    if (label.startsWith(prefix)) return label;
  }
  return null;
}

/** The label moves that re-point board.task at a state. */
export function stateMoves(
  row: TaskRow,
  state: TaskState,
): { add: string[]; remove: string[] } {
  const current = taskLabelOf(row);
  const next = `${TASK_LABEL}=${state}`;
  return {
    add: current === next ? [] : [next],
    remove: current === null || current === next ? [] : [current],
  };
}

/** Map a claim's asked-for lease onto milliseconds, within the bounds. */
export function leaseMs(seconds: number | undefined): number {
  const asked = seconds ?? LEASE_DEFAULT_S;
  const bounded = Math.min(
    Math.max(Math.floor(asked), LEASE_MIN_S),
    LEASE_CAP_S,
  );
  return bounded * 1000;
}

/**
 * A lease ask inside the board's band, or 400 before anything is read:
 * the floor and the cap are the protocol's, checked where the reference
 * board checks them — on the request's shape, ahead of the write.
 */
export function ensureLease(seconds: number | undefined): void {
  const problem = leaseOutsideBand(seconds);
  if (problem !== null) throw badRequest(problem);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Whether a claim's lease has run out. */
export function lapsed(entry: TaskEntry, now: number): boolean {
  const claim = entry.meta.claim;
  // An end that doesn't parse is no lease: the claim is over, not eternal.
  return claim !== null && !(Date.parse(claim.until) > now);
}

/** A task's state as claims and lists take it: a lapsed claim is ready. */
export function stateNow(entry: TaskEntry, now: number): TaskState {
  if (entry.task.state === "claimed" && lapsed(entry, now)) return "ready";
  return entry.task.state;
}

/** The claim fencing check: epoch, token, and an unexpired lease, or 409. */
export function fenced(
  entry: TaskEntry,
  proof: { epoch: number; token: string },
  now: number,
): void {
  const claim = entry.meta.claim;
  const live =
    entry.task.state === "claimed" &&
    claim !== null &&
    claim.epoch === proof.epoch &&
    Date.parse(claim.until) > now &&
    hashToken(proof.token) === claim.token;
  if (!live) throw claimLost(entry.row.id);
}

/** An assignee a task's owner may name: one of its own actor ids (including nested profile paths). */
export function ownActor(
  owner: string,
  actor: string | null | undefined,
): string | null {
  if (actor === undefined || actor === null) return null;
  const prefix = `${owner}+`;
  const profile = actor.startsWith(prefix) ? actor.slice(prefix.length) : null;
  if (
    actor.length > 256 ||
    profile === null ||
    !isProfileName(profile) ||
    profile !== profile.toLowerCase()
  ) {
    throw badRequest(
      `for: a task is assigned to one of its owner's profiles, ${JSON.stringify(owner)}+<profile>, got ${JSON.stringify(actor)}`,
    );
  }
  return actor;
}

/** The bd label strings a task's caller labels wear. */
export function callerLabelArgs(
  callerLabels: Record<string, string> | undefined,
): string[] {
  const args: string[] = [];
  for (const [name, value] of Object.entries(callerLabels ?? {})) {
    args.push(value === "" ? name : `${name}=${value}`);
  }
  return args.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Whether a task row's labels carry every named label condition. */
export function labelsMatch(
  row: TaskRow,
  conditions: readonly (readonly [string, string[] | null])[],
): boolean {
  return conditions.every(([name, values]) => {
    const carried = row.labels
      .filter((label) => label.startsWith(`${name}=`) || label === name)
      .map((label) => (label === name ? "" : label.slice(name.length + 1)));
    if (values === null) return carried.length > 0;
    return values.some((want) => carried.includes(want));
  });
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = asRecord(value);
  if (record === null) return JSON.stringify(value ?? null);
  const body = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",");
  return `{${body}}`;
}
