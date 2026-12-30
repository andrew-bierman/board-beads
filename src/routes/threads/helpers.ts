import { HttpError, type Caller } from "@vercel/board";
import { FULL_ACCESS, parseCan } from "@vercel/board/access";
import type { Access, Permission } from "@vercel/board/access";
import type { BdResult } from "../../bd/transport.ts";
import { deriveActorSlug } from "../../model/actors.ts";
import { decodeMessageCursor, encodeOlderCursor } from "../../model/cursors.ts";
import { guardLabelWrite } from "../../model/labels.ts";
import { creatorOf } from "../../model/metadata.ts";
import { isProfileName, wroteAsAuthor } from "../../model/profiles.ts";
import type {
  JsonValue,
  LabelRefusal,
  LabelsApi,
  MessageMeta,
  MetadataCodec,
} from "../../model/types.ts";
import {
  CHANNEL_PATTERN,
  MESSAGE_TEXT_MAX,
  SELF_ID_PATTERN,
  type AuthorRecord,
  type BoardStore,
  type IssueRow,
  type MessageEntry,
  type RouteIdentity,
} from "./types.ts";

/** Narrow an unknown bd list row into what the routes read, or null. */
export function decodeRow(codec: MetadataCodec, raw: unknown): IssueRow | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const row = raw as Record<string, unknown>;
  const id = row.id;
  if (typeof id !== "string" || id === "") return null;
  const labels = Array.isArray(row.labels)
    ? row.labels.filter((entry): entry is string => typeof entry === "string")
    : [];
  let metadata: unknown = row.metadata;
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata) as unknown;
    } catch {
      metadata = undefined;
    }
  }
  let seq = 0;
  if (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata)
  ) {
    const carried = (metadata as Record<string, unknown>)[
      `${codec.namespace}.seq`
    ];
    if (typeof carried === "number" && Number.isSafeInteger(carried)) {
      seq = carried;
    }
  }
  return {
    issue: {
      id,
      title: typeof row.title === "string" ? row.title : "",
      description:
        typeof row.description === "string" ? row.description : undefined,
      status: typeof row.status === "string" ? row.status : "",
      created_at:
        typeof row.created_at === "string" ? row.created_at : undefined,
      updated_at:
        typeof row.updated_at === "string" ? row.updated_at : undefined,
      created_by: creatorOf(codec.namespace, row.created_by, metadata),
      metadata,
    },
    labels,
    seq,
    assignee:
      typeof row.assignee === "string" && row.assignee !== ""
        ? row.assignee
        : null,
  };
}

/** Deterministic message order: the backend sequence, then the id for safety. */
export function bySeq(a: IssueRow, b: IssueRow): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0;
}

/** The backend-owned bd label carrying a message's channel. */
export function channelLabel(namespace: string, channel: string): string {
  return `${namespace}.channel=${channel}`;
}

/** The backend-owned bd label marking a thread root. */
export function rootLabel(namespace: string): string {
  return `${namespace}.root`;
}

/**
 * Refuse a namespace the stored keys can't carry: `board` is Board's own
 * prefix, and bd splits labels on commas and this backend splits them on `=`.
 */
export function ensureNamespace(namespace: string): void {
  if (
    namespace === "" ||
    namespace === "board" ||
    namespace.startsWith("board.") ||
    /[=,\s\p{Cc}]/u.test(namespace)
  ) {
    throw new TypeError(
      `board-beads: ${JSON.stringify(namespace)} can't be a label namespace: board is reserved, and one holds no =, comma, space, or control character`,
    );
  }
}

/** One caller label as bd stores it: `name=value` with a value, bare without. */
export function bdLabelOf(name: string, value: string | undefined): string {
  return value === undefined || value === "" ? name : `${name}=${value}`;
}

/** The bd id a create answered, from either output shape bd uses. */
export function createdId(result: BdResult): string | null {
  const data = result.data;
  const row = Array.isArray(data) ? data[0] : data;
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    return null;
  }
  const id = (row as Record<string, unknown>).id;
  return typeof id === "string" && id !== "" ? id : null;
}

// ---------------------------------------------------------------------------
// Protocol failure shorthands: every path answers Board's error shape.
// ---------------------------------------------------------------------------

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function textTooLong(): HttpError {
  return badRequest(
    `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
    "text_too_long",
  );
}

export function labelRefusal(refusal: LabelRefusal): HttpError {
  return badRequest(
    refusal.code === "reserved_label"
      ? `${refusal.label} is a reserved prefix: board.* is Board's, and ${refusal.label.split(".")[0] ?? ""}.* is this backend's`
      : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
    refusal.code,
  );
}

/** Refuse a label write that names a reserved label or one bd can't carry. */
export function ensureLabelWrite(
  labels: LabelsApi,
  write: { set?: Record<string, string>; unset?: readonly string[] },
): void {
  const refusal = guardLabelWrite(labels, write);
  if (refusal !== null) throw labelRefusal(refusal);
}

/** Clamp a page size to the protocol bounds. */
export function clampLimit(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw badRequest(
      `limit must be a whole number of at least 1, got ${String(limit)}`,
    );
  }
  return Math.min(limit, max);
}

/** Validate a channel path, for posts and channel creates. */
export function ensureChannel(channel: string): string {
  if (
    channel.length === 0 ||
    channel.length > 2048 ||
    !CHANNEL_PATTERN.test(channel)
  ) {
    throw badRequest(
      `${JSON.stringify(channel)} isn't a channel: use lowercase segments joined by /`,
    );
  }
  return channel;
}

/** Who a caller is: board()'s verified identity, or this deployment's own code. */
export function identityOf(caller: Caller): RouteIdentity {
  if ("identity" in caller) {
    const { principal, author, actor } = caller.identity;
    return {
      actorId: author.actor,
      principalId: author.principal,
      profile: author.profile,
      access: principal.access,
      expiresAt:
        principal.expiresAt === undefined || principal.expiresAt === null
          ? null
          : principal.expiresAt.toISOString(),
      card: {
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
  if (
    caller.self !== null &&
    !SELF_ID_PATTERN.test(caller.self) &&
    !(caller.self === caller.self.toLowerCase() && isProfileName(caller.self))
  ) {
    throw badRequest(
      `as: profiles use lowercase letters, numbers, - and _, with / between parts, got: ${caller.self}`,
      "invalid_profile",
    );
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

/** Whether the author record a message carries is this caller's to change. */
export function wroteAs(by: AuthorRecord, identity: RouteIdentity): boolean {
  return wroteAsAuthor(by, identity);
}

/** Hold a read to the channels the caller can read: out of sight is not-found. */
export function ensureReadable(access: Access, channel: string): void {
  if (!access.readable(channel)) {
    throw new HttpError(404, "message_not_found", "message not found");
  }
}

/** Hold a write to its permission in the message's channel. */
export function ensurePermission(
  access: Access,
  permission: Permission,
  channel: string,
): void {
  if (!access.can(permission, channel)) {
    throw forbidden(`this caller can't ${permission} in ${channel}`);
  }
}

/** A message's text within the protocol bound. */
export function ensureTextFits(text: string): void {
  if (text.length > MESSAGE_TEXT_MAX) throw textTooLong();
}

/** Empty text is only meaningful beside attachments. */
export function ensureTextPresent(text: string): void {
  if (text.length === 0) throw badRequest("a message needs text");
}

export function conflict(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

export function revisionConflictAt(revision: number): HttpError {
  return conflict(
    "revision_conflict",
    `the message moved past revision ${revision}`,
  );
}

export function noFilesHere(what: string): HttpError {
  return new HttpError(501, "no_files", `this board keeps no files: ${what}`);
}

/** The labels map a message shows callers, from its bd labels (ours filtered). */
export function entryLabels(
  store: BoardStore,
  entry: MessageEntry,
): Record<string, string> {
  return store.labels.fromBdLabels(entry.row.labels);
}

/** A listed row as a message, or null (foreign, corrupt, or no message). */
export function messageOf(
  store: BoardStore,
  row: IssueRow,
): MessageEntry | null {
  const decoded = store.codec.decode(row.issue.metadata);
  if (!decoded.ok || decoded.value.role !== "message") return null;
  return { row, meta: decoded.value };
}

/**
 * Decode a complete `MessageEntry` from a `bd update --json` result when the
 * response includes full labels (specifically `<ns>.channel=`) and metadata,
 * allowing callers to skip a trailing `entryById` subprocess.
 */
export function entryFromUpdateResult(
  store: BoardStore,
  result: BdResult,
): MessageEntry | null {
  const raw = Array.isArray(result.data) ? result.data[0] : result.data;
  const row = decodeRow(store.codec, raw);
  if (row === null) return null;
  const prefix = `${store.codec.namespace}.channel=`;
  if (!row.labels.some((label) => label.startsWith(prefix))) return null;
  return messageOf(store, row);
}

/** The composite cursor for an empty page: a boundary before every message. */
export const EMPTY_CURSOR: string = encodeOlderCursor({
  updated_at: "1970-01-01T00:00:00.000Z",
  id: "0",
});

/**
 * Resolve a channel-messages cursor: the composite pair for an empty page, or
 * a message id of this channel, whose sequence the read continues from.
 * Checks already-loaded `entries` first to avoid a redundant `entryById` spawn.
 */
export async function resolveFeedSeq(
  store: BoardStore,
  raw: string,
  channel: string,
  entries?: readonly MessageEntry[],
): Promise<number> {
  if (raw === EMPTY_CURSOR) return 0;
  const asMessage = decodeMessageCursor(raw);
  if (!asMessage.ok) {
    throw badRequest(
      `${JSON.stringify(raw)} isn't a cursor on this board`,
      "invalid_cursor",
    );
  }
  let entry: MessageEntry | null = null;
  if (entries !== undefined) {
    for (let i = 0; i < entries.length; i += 1) {
      const candidate = entries[i]!;
      if (candidate.row.issue.id === asMessage.value) {
        entry = candidate;
        break;
      }
    }
  }
  if (entry === null) {
    entry = await store.entryById(asMessage.value);
  }
  if (entry === null || entry.meta.channel !== channel) {
    throw badRequest(
      `${JSON.stringify(raw)} isn't a cursor on this board`,
      "invalid_cursor",
    );
  }
  return entry.row.seq;
}

/** Create the bd issue a message lives in; returns its id. */
export async function createIssue(
  store: BoardStore,
  input: {
    title: string;
    description: string;
    actor: string;
    dep?: string | null;
    /** Keep the issue's bare create off the events feed (never-message rows hold feed walks). */
    withoutJournal?: boolean;
  },
): Promise<string> {
  const args = [
    "create",
    `--title=${input.title}`,
    `--description=${input.description}`,
    "--type=task",
    "--json",
  ];
  if (input.dep !== undefined && input.dep !== null) {
    args.push(`--deps=replies-to:${input.dep}`);
  }
  const id = createdId(
    await (input.withoutJournal === true
      ? store.transport.run(args, {
          extraEnv: { BEADS_ACTOR: input.actor },
          omitEnv: ["BD_EVENTS_JOURNAL"],
        })
      : store.run(args, input.actor)),
  );
  if (id === null) {
    throw new HttpError(500, "internal", "bd create returned no issue id");
  }
  return id;
}

/** Write one message's metadata blob (bd merges keys; the gate serializes callers). */
export async function writeMeta(
  store: BoardStore,
  id: string,
  meta: MessageMeta,
  seq: number,
  actor: string,
  /** Fields that land in the same write. */
  fields: readonly string[] = [],
): Promise<BdResult> {
  const encoded = store.codec.encodeMessage(meta);
  if (!encoded.ok) {
    throw badRequest(
      `the message's metadata is too large to store (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
    );
  }
  const blob: Record<string, JsonValue> = {
    ...encoded.value,
    [`${store.codec.namespace}.seq`]: seq,
  };
  return store.run(
    ["update", id, ...fields, `--metadata=${JSON.stringify(blob)}`, "--json"],
    actor,
  );
}

/** Add one or more bd labels in a single update/label spawn. */
export async function addBdLabels(
  store: BoardStore,
  id: string,
  labels: readonly string[],
  actor: string,
): Promise<void> {
  if (labels.length === 0) return;
  if (labels.length === 1) {
    await store.run(["label", "add", id, labels[0]!], actor);
    return;
  }
  await store.run(
    [
      "update",
      id,
      ...labels.flatMap((label) => ["--add-label", label]),
      "--json",
    ],
    actor,
  );
}

/**
 * Set and unset caller labels on an issue in a single `bd update` spawn
 * instead of spawning a separate `bd label add`/`remove` per label.
 */
export async function applyBdLabels(
  store: BoardStore,
  id: string,
  actor: string,
  set: [string, string][],
  unset: string[],
  stored: readonly string[],
): Promise<void> {
  const toAdd = new Set<string>();
  const toRemove = new Set<string>();
  for (const [name, value] of set) {
    const wanted = bdLabelOf(name, value);
    toAdd.add(wanted);
    // bd keeps every `name=value` it was given: a set replaces the key's
    // value, so the ones it held before go.
    for (const label of stored) {
      if (
        label !== wanted &&
        (label === name || label.startsWith(`${name}=`))
      ) {
        toRemove.add(label);
      }
    }
  }
  // bd removes a label only by its exact stored string (`name=value`, or a
  // bare `name`): removing by the caller's bare name is a silent no-op.
  for (const name of unset) {
    for (const label of stored) {
      if (label === name || label.startsWith(`${name}=`)) {
        toRemove.add(label);
      }
    }
  }
  if (toAdd.size === 0 && toRemove.size === 0) return;
  if (toAdd.size === 1 && toRemove.size === 0) {
    const [label] = toAdd;
    await store.run(["label", "add", id, label!], actor);
    return;
  }
  if (toRemove.size === 1 && toAdd.size === 0) {
    const [label] = toRemove;
    await store.run(["label", "remove", id, label!], actor);
    return;
  }
  const args = ["update", id];
  for (const label of toAdd) args.push("--add-label", label);
  for (const label of toRemove) args.push("--remove-label", label);
  args.push("--json");
  await store.run(args, actor);
}

/** The message a reply answers, held to the caller's readability. */
export async function replyTarget(
  store: BoardStore,
  identity: RouteIdentity,
  re: string,
): Promise<MessageEntry> {
  const target = await store.entryById(re);
  if (target === null) {
    throw new HttpError(404, "message_not_found", `message not found: ${re}`);
  }
  ensureReadable(identity.access, target.meta.channel);
  return target;
}
