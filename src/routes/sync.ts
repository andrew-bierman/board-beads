/**
 * The sync-record routes: `syncImport`, `syncReceipt`, `syncThread`,
 * `syncFind`, `syncCopies`, `inboxPush`, `inboxNext`, `inboxAck`, `inbox`,
 * `typing`, `readSource`, `joinSource`, `synced`, `linked` — the records a
 * board's sync keeps through its backend, platform-less: no platform
 * adapters exist here, by design, so every platform-facing surface answers
 * the protocol-correct minimal body.
 *
 * What lives where:
 *   - an import is a real message issue, written through the store like any
 *     post: its platform user is a profile of the importer
 *     (`by.actor = '<principal>+<author id>'`, a persisted actor card with
 *     the author's name and the importer as its via), its `from` and
 *     `origin` ride the message's metadata slots, its idempotency id rides
 *     the client slot, and `mentioned` users become actors with the text
 *     rewritten to their actor IDs.
 *   - platform→board IDs (syncFind, the one-platform-thread claim), a
 *     thread's targets (syncThread, synced), and message copies (syncCopies)
 *     are persisted records in `src/state/persisted.ts`; a copy also rides
 *     the message's `external` metadata slot.
 *   - the inbox is one persisted queue per caller per sync key: pushes
 *     dedupe by the platform's event ID, pulls lease one platform thread at
 *     a time and in order, acks hand the next one over. Event IDs past the
 *     protocol's 300 characters are refused; the platform's retry lands once.
 *   - `linked` answers 404 `message_not_found` for every link: with no
 *     platform adapters, no link is one this board synced.
 *   - `typing` answers the threads that took it (none here); `readSource`
 *     and `joinSource` answer 404 `not_synced_here` unless the board itself
 *     runs the sync entry, which it never does alone.
 *   - every records write needs `sync` somewhere and a caller board() has
 *     not narrowed: 403 `forbidden` otherwise — a narrowed caller's sync is
 *     its project's job.
 *
 * Export shape: `createSyncRoutes({ store })` builds the route table; the
 * orchestrator spreads `routes` into the backend's method table.
 */
import { randomUUID } from "node:crypto";
import {
  HttpError,
  type Caller,
  type Protocol,
  type ProtocolMethods,
  type SourceEvent,
} from "@vercel/board";
import {
  createPersistedStore,
  routeCallerOf,
  type PersistedStore,
  type RouteCaller,
  type StateRecord,
} from "../state/persisted.ts";
import type { BoardStore, MessageEntry } from "./threads.ts";
import { entryFromUpdateResult } from "./threads/helpers.ts";
import { deriveTitle } from "../model/message.ts";
import {
  createLabels,
  isAuthorLabel,
  guardLabelWrite,
} from "../model/labels.ts";
import { wroteAsAuthor } from "../model/profiles.ts";
import {
  applyDelete,
  applyEdit,
  applyLabelsChanged,
  applyReaction,
  checkRevisionFence,
  initialMessageMeta,
} from "../model/metadata.ts";
import type {
  JsonValue,
  MessageAttachment,
  MessageLink,
  MessageMeta,
} from "../model/types.ts";
import type { AttachmentResolver } from "./files.ts";
import { guardBdRoutes } from "./unavailable.ts";

/** The longest inbox event ID a board takes (the protocol's own bound). */
export const INBOX_EVENT_ID_MAX: number = 300;
/** Inbox page size and queue batch, as the protocol bounds them. */
const INBOX_LIMIT_DEFAULT = 10;
const INBOX_LIMIT_MAX = 50;
const INBOX_BATCH_MAX = 50;
/** An inbox lease, like a match lease: five minutes. */
const INBOX_LEASE_MS = 5 * 60_000;
/** Tries an inbox event gets before it is given up on. */
const INBOX_TRIES_MAX = 5;
/** The message text bound, as the threads routes hold it. */
const MESSAGE_TEXT_MAX = 10_000;

export type SyncRouteTable = Pick<
  ProtocolMethods,
  | "syncImport"
  | "syncReceipt"
  | "syncThread"
  | "syncFind"
  | "syncCopies"
  | "inboxPush"
  | "inboxNext"
  | "inboxAck"
  | "inbox"
  | "typing"
  | "readSource"
  | "joinSource"
  | "synced"
  | "linked"
>;

export interface SyncRouteDeps {
  store: BoardStore;
  /** Turns a copied file's attachment ID into the file; without one, links carry no copies. */
  attachments?: AttachmentResolver;
}

export interface SyncRoutes {
  routes: SyncRouteTable;
}

/** A link as an import sends it: a copied file names its attachment by ID. */
type ImportLink = NonNullable<
  Extract<Protocol["syncImport"]["input"], { op: "links" }>["links"]
>[number];

interface PlatformUser {
  id: string;
  handle: string;
  name: string;
  avatar: string | null;
  isBot: boolean;
  person?: string;
}

// ---------------------------------------------------------------------------
// Error shorthands, matching the threads routes' shapes.
// ---------------------------------------------------------------------------

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function textTooLong(): HttpError {
  return badRequest(
    `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
    "text_too_long",
  );
}

function revisionConflict(revision: number): HttpError {
  return new HttpError(
    409,
    "revision_conflict",
    `the message is at revision ${revision}`,
  );
}

/** The typed answer a corrupt state document gives a direct read or write. */
function isStateCorrupt(error: unknown): boolean {
  return error instanceof HttpError && error.code === "state_corrupt";
}

/** The records gate: sync somewhere, and never a caller board() narrowed. */
function needSyncRecords(who: RouteCaller, what: string): void {
  if (who.narrowed) {
    throw forbidden(
      `this token is narrowed with x-board-can, so it can't ${what}: that's its project's sync's job`,
    );
  }
  if (!who.access.anywhere("sync")) {
    throw forbidden(`this token can't ${what}: it needs sync`);
  }
}

/** Platform author IDs this board authenticates are never import authors. */
const RESERVED_AUTHOR_PREFIXES = [
  "vercel:",
  "github:",
  "oidc:",
  "local:",
  "board:",
];

/**
 * The actor id a platform user of one import writes as: a profile of the
 * importer's principal, `<principal>+<author id>`. An ID that doesn't start
 * with its sync key, or one this board authenticates, is refused.
 */
function authorActorId(author: { id: string }, from: string | null): string {
  if (from !== null && !author.id.startsWith(`${from}:`)) {
    throw forbidden(
      `a platform user of ${from} has an ID that starts with ${from}:, got ${JSON.stringify(author.id)}`,
    );
  }
  for (const prefix of RESERVED_AUTHOR_PREFIXES) {
    if (author.id.startsWith(prefix)) {
      throw forbidden(
        `${JSON.stringify(author.id)} is an ID this board authenticates`,
      );
    }
  }
  if (author.id.length === 0 || author.id.length > 300) {
    throw forbidden("a platform user's ID is 1 to 300 characters");
  }
  return `+${author.id}`; // the principal is prefixed by the caller below
}

/** Rewrite `@[<platform id>]` mentions to the users' actor IDs. */
function rewriteMentions(
  text: string,
  users: PlatformUser[],
  principalId: string,
): string {
  let out = text;
  for (const user of users) {
    out = out.split(`@[${user.id}]`).join(`@[${principalId}+${user.id}]`);
  }
  return out;
}

export function createSyncRoutes(deps: SyncRouteDeps): SyncRoutes {
  const store = deps.store;

  /**
   * An import's links, as the message keeps them: a file the import copied
   * for one names the board's stored attachment, held to the caller's reach.
   */
  const storedLinks = async (
    caller: Caller,
    links: readonly ImportLink[] | undefined,
  ): Promise<MessageLink[]> => {
    if (links === undefined || links.length === 0) return [];
    const copied = links.flatMap((link) =>
      (link.snapshot?.files ?? []).flatMap((file) =>
        file.attachment === undefined ? [] : [file.attachment],
      ),
    );
    if (copied.length > 0 && deps.attachments === undefined) {
      throw new HttpError(
        501,
        "no_files",
        "this board keeps no files for link snapshots",
      );
    }
    const files = new Map<string, MessageAttachment>();
    const uniqueCopied = [...new Set(copied)];
    if (uniqueCopied.length > 0 && deps.attachments !== undefined) {
      const resolved = await deps.attachments.resolve(caller, uniqueCopied);
      for (const file of resolved) {
        files.set(file.id, {
          id: file.id,
          name: file.name,
          type: file.type,
          size: file.size,
        });
      }
    }
    return links.map((link) => ({
      url: link.url,
      message: link.message === null ? null : String(link.message),
      unavailable: link.unavailable ?? null,
      snapshot:
        link.snapshot === null || link.snapshot === undefined
          ? null
          : {
              author: link.snapshot.author,
              text: link.snapshot.text,
              createdAt: link.snapshot.createdAt ?? null,
              files: link.snapshot.files.map((file) => {
                const stored =
                  file.attachment === undefined
                    ? undefined
                    : files.get(file.attachment);
                return {
                  name: file.name,
                  url: file.url ?? null,
                  ...(stored !== undefined && { attachment: stored }),
                };
              }),
            },
    }));
  };
  const state: PersistedStore = createPersistedStore(store);
  const labels = createLabels({ namespace: store.codec.namespace });

  // --- shared reads ---

  /** The message entry an id names, or null. */
  const entryOf = async (id: string) => store.entryById(id);

  /** The readable message an id names, at the caller's sight. */
  const readableEntry = async (who: RouteCaller, id: string) => {
    const entry = await entryOf(id);
    if (entry === null || !who.access.readable(entry.meta.channel)) {
      throw new HttpError(404, "message_not_found", `message not found: ${id}`);
    }
    return entry;
  };

  /** Add one or more labels in a single `bd update`/`label` spawn. */
  const addLabels = async (
    id: string,
    toAdd: readonly string[],
    actor: string,
  ): Promise<void> => {
    if (toAdd.length === 0) return;
    if (toAdd.length === 1) {
      await store.run(["label", "add", id, toAdd[0]!], actor);
      return;
    }
    await store.run(
      [
        "update",
        id,
        ...toAdd.flatMap((label) => ["--add-label", label]),
        "--json",
      ],
      actor,
    );
  };

  /** Remove one or more exact stored labels in a single spawn. */
  const removeLabels = async (
    id: string,
    toRemove: readonly string[],
    actor: string,
  ): Promise<void> => {
    if (toRemove.length === 0) return;
    if (toRemove.length === 1) {
      await store.run(["label", "remove", id, toRemove[0]!], actor);
      return;
    }
    await store.run(
      [
        "update",
        id,
        ...toRemove.flatMap((label) => ["--remove-label", label]),
        "--json",
      ],
      actor,
    );
  };

  /** Apply a set of label additions and removals in one `bd update` spawn. */
  const applyLabelChanges = async (
    id: string,
    toAdd: readonly string[],
    toRemove: readonly string[],
    actor: string,
  ): Promise<void> => {
    if (toAdd.length === 0 && toRemove.length === 0) return;
    if (toAdd.length === 1 && toRemove.length === 0) {
      await store.run(["label", "add", id, toAdd[0]!], actor);
      return;
    }
    if (toAdd.length === 0 && toRemove.length === 1) {
      await store.run(["label", "remove", id, toRemove[0]!], actor);
      return;
    }
    const args = ["update", id];
    for (const label of toAdd) args.push("--add-label", label);
    for (const label of toRemove) args.push("--remove-label", label);
    args.push("--json");
    await store.run(args, actor);
  };

  /** Hold a whole label write to what a caller may set and bd can carry. */
  const ensureLabelWrite = (
    write: Parameters<typeof guardLabelWrite>[1],
  ): void => {
    const refusal = guardLabelWrite(labels, write);
    if (refusal === null) return;
    throw badRequest(
      refusal.code === "reserved_label"
        ? `${refusal.label} is a reserved prefix`
        : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
      refusal.code,
    );
  };

  /** The message as it stands inside its gate, or 404. */
  const currentEntry = async (id: string) => {
    const current = await entryOf(id);
    if (current === null) {
      throw new HttpError(404, "message_not_found", `message not found: ${id}`);
    }
    return current;
  };

  /** Encode a metadata blob through the codec (size-guarded). */
  const encodeFor = async (
    meta: MessageMeta,
  ): Promise<Record<string, JsonValue>> => {
    const encoded = store.codec.encodeMessage(meta);
    if (!encoded.ok) {
      throw badRequest(
        `the message's metadata is too large to store (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
        "metadata_too_large",
      );
    }
    return encoded.value;
  };

  /** One metadata (+ optional text / seq) update on a message issue. */
  const writeIssue = async (
    id: string,
    meta: MessageMeta,
    actor: string,
    text?: string,
    seq?: number,
    title?: string,
  ) => {
    const encoded = await encodeFor(meta);
    const blob: Record<string, JsonValue> =
      seq === undefined
        ? encoded
        : { ...encoded, [`${store.codec.namespace}.seq`]: seq };
    const args = ["update", id, `--metadata=${JSON.stringify(blob)}`, "--json"];
    if (text !== undefined) args.splice(2, 0, `--description=${text}`);
    if (title !== undefined) args.splice(2, 0, `--title=${title}`);
    return store.run(args, actor);
  };

  /** Create one message issue, as the threads routes do. */
  const createIssue = async (input: {
    title: string;
    text: string;
    dep?: string | null;
    actor: string;
  }): Promise<string> => {
    const args = [
      "create",
      `--title=${input.title}`,
      `--description=${input.text}`,
      "--type=task",
      "--json",
    ];
    if (input.dep !== undefined && input.dep !== null) {
      args.push(`--deps=replies-to:${input.dep}`);
    }
    const created = await store.run(args, input.actor);
    const row = Array.isArray(created.data) ? created.data[0] : created.data;
    const id =
      row !== null && typeof row === "object" && !Array.isArray(row)
        ? (row as Record<string, unknown>).id
        : undefined;
    if (typeof id !== "string" || id === "") {
      throw new HttpError(500, "internal", "bd create returned no issue id");
    }
    return id;
  };

  /** The message an import's client id landed as, or null. */
  const findByClientId = async (clientId: string): Promise<string | null> => {
    const found = await store.rows([
      "list",
      "--has-metadata-key",
      `${store.codec.namespace}.client`,
    ]);
    for (const row of found) {
      const decoded = store.codec.decode(row.issue.metadata);
      if (
        decoded.ok &&
        decoded.value.role === "message" &&
        decoded.value.client === clientId
      ) {
        return row.issue.id;
      }
    }
    return null;
  };

  // --- the platform→board mapping records ---

  const threadOfExternal = async (
    externalThread: string,
  ): Promise<string | null> => {
    const found = await state.get("map", `thread:${externalThread}`);
    return typeof found?.data.boardThread === "string"
      ? found.data.boardThread
      : null;
  };

  /**
   * Record where an import came from, unless it is recorded: a post whose
   * mapping write was lost is mended by the platform's retry of it.
   */
  const repairMapping = async (id: string, owner: string): Promise<void> => {
    const entry = await entryOf(id);
    const origin = entry?.meta.origin;
    if (
      entry === null ||
      entry.meta.deleted ||
      origin === null ||
      typeof origin !== "object" ||
      Array.isArray(origin)
    ) {
      return;
    }
    const externalThread = origin?.thread;
    if (typeof externalThread !== "string") return;
    const boardThread = entry.meta.thread;
    if (
      boardThread === id &&
      (await threadOfExternal(externalThread)) === null
    ) {
      await state.put("map", `thread:${externalThread}`, {
        sub: "thread",
        externalThread,
        boardThread,
        owner,
      });
    }
    const externalMessage = origin?.message;
    if (
      typeof externalMessage === "string" &&
      (await messageOfExternal(externalThread, externalMessage)) === null
    ) {
      await state.put("map", `message:${externalThread}|${externalMessage}`, {
        sub: "message",
        externalThread,
        externalMessage,
        boardThread,
        boardMessage: id,
        owner,
      });
    }
  };

  const messageOfExternal = async (
    externalThread: string,
    externalMessage: string,
  ): Promise<string | null> => {
    const found = await state.get(
      "map",
      `message:${externalThread}|${externalMessage}`,
    );
    return typeof found?.data.boardMessage === "string"
      ? found.data.boardMessage
      : null;
  };

  /** A board thread's delivery targets, in the order they were attached. */
  const targetsOf = async (
    boardThread: string,
  ): Promise<Record<string, JsonValue>[]> => {
    const rows = await state.list("target");
    return rows
      .filter((row) => row.data.boardThread === boardThread)
      .map((row) => row.data);
  };

  /** Map a platform user to its persisted actor card; answers its bd slug. */
  const mapPlatformUser = async (
    who: RouteCaller,
    user: PlatformUser,
    from: string | null,
    onlyIfUnknown = false,
  ): Promise<string> => {
    const actorId = `${who.principalId}${authorActorId(user, from)}`;
    if (onlyIfUnknown) {
      const existing = store.state().assignments.principals[actorId];
      if (existing !== undefined) return existing;
    }
    const card = {
      actor: actorId,
      actorId,
      principal: who.principalId,
      profile: user.id,
      kind: "external",
      handle: user.handle,
      name: user.name,
      avatar: user.avatar,
      via: { name: who.card.handle, environment: null },
      ...(from !== null && from !== "" && { platform: from }),
      ...(user.person !== undefined && { person: user.person }),
    };
    return store.mapIdentity({
      actorId,
      principalId: who.principalId,
      profile: user.id,
      access: who.access,
      expiresAt: null,
      card,
    });
  };

  /** Find the message an edit/delete/react/labels op names. */
  const resolveChanged = async (
    who: RouteCaller,
    body: {
      origin?: { thread: string; message?: string } | null;
      message?: string;
    },
    from: string | null,
  ): Promise<string> => {
    if (body.origin !== undefined && body.origin !== null) {
      const origin = body.origin;
      if (from === null) {
        throw badRequest(
          "an import with an origin names the sync key it came through: pass `from`",
        );
      }
      if (!origin.thread.startsWith(`${from}:`)) {
        throw badRequest(
          `an import's platform locations belong to its sync key: ${origin.thread} isn't ${from}'s`,
        );
      }
      if (origin.message !== undefined) {
        const found = await messageOfExternal(origin.thread, origin.message);
        if (found === null) {
          throw new HttpError(
            404,
            "message_not_found",
            "message not found: the platform message isn't on the board",
          );
        }
        return found;
      }
      const threadOwner = await threadOfExternal(origin.thread);
      if (threadOwner === null) {
        throw new HttpError(
          404,
          "message_not_found",
          "message not found: the platform thread isn't on the board",
        );
      }
      return threadOwner;
    }
    if (body.message !== undefined) {
      const entry = await entryOf(body.message);
      if (entry === null || !who.access.readable(entry.meta.channel)) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${body.message}`,
        );
      }
      if (from !== null && entry.meta.from !== from) {
        // Only an import can take an import down: another's is out of sight.
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${body.message}`,
        );
      }
      return body.message;
    }
    throw badRequest(
      "a change names the message it changes: pass origin or message",
    );
  };

  const routes: SyncRouteTable = {
    /**
     * A platform's write as its platform author. Posts are idempotent by
     * their platform event id; every other op finds its message from its
     * platform origin (or its board id, its own only).
     */
    async syncImport(
      caller,
      body,
    ): Promise<{ message: string | null; dropped?: string[] }> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "import");
      const author: PlatformUser = {
        id: body.author.id,
        handle: body.author.handle,
        name: body.author.name,
        avatar: body.author.avatar ?? null,
        isBot: body.author.isBot,
        ...(body.author.person !== undefined && {
          person: body.author.person,
        }),
      };
      const from = body.from ?? null;

      if (body.op === "post") {
        const mentioned = body.mentioned ?? [];
        const text = rewriteMentions(
          body.text ?? "",
          [...mentioned, author],
          who.principalId,
        );
        if (text.length > MESSAGE_TEXT_MAX) throw textTooLong();
        ensureLabelWrite({ set: body.labels ?? {} });

        // Idempotency first: the same platform event answers the same message.
        const origin = body.origin ?? null;
        const replayed = async (): Promise<string | null> => {
          if (body.id === undefined) return null;
          const replay = await findByClientId(body.id);
          if (replay === null) return null;
          await repairMapping(replay, who.principalId);
          return replay;
        };
        const replay = await replayed();
        if (replay !== null) return { message: replay };

        if (origin === null) {
          throw badRequest(
            "an import's post names where it came from: pass origin",
          );
        }
        if (from === null) {
          throw badRequest(
            "an import with an origin names the sync key it came through: pass `from`",
          );
        }
        for (const location of [
          origin.channel,
          origin.thread,
          origin.subthread,
        ]) {
          if (
            location !== undefined &&
            location !== null &&
            !location.startsWith(`${from}:`)
          ) {
            throw badRequest(
              `an import's platform locations belong to its sync key: ${location} isn't ${from}'s`,
            );
          }
        }
        if (
          origin.subthread !== null &&
          !origin.subthread.startsWith(`${origin.thread}:`)
        ) {
          throw badRequest(
            `an import's subthread is in its thread: ${origin.subthread} isn't in ${origin.thread}`,
          );
        }
        if (body.re !== undefined) {
          // A reply: its platform thread must already be this thread's.
          const target = await readableEntry(who, body.re);
          if (!who.access.can("post", target.meta.channel)) {
            throw forbidden(`this token can't post in ${target.meta.channel}`);
          }
          const rootId = target.meta.thread;
          const owner = await threadOfExternal(origin.thread);
          if (owner !== rootId) {
            throw new HttpError(
              409,
              "not_synced",
              `${origin.thread} isn't synced with this thread`,
            );
          }
          const authorSlug = await mapPlatformUser(who, author, from);
          for (const user of mentioned)
            await mapPlatformUser(who, user, from, true);
          const created = await store.gate.run(
            `sync:${from}:${origin.thread}`,
            async () => {
              // A retry may have raced the first try here.
              const landed = await replayed();
              if (landed !== null) return { id: landed, seq: null };
              if (
                origin.message !== null &&
                (await messageOfExternal(origin.thread, origin.message)) !==
                  null
              ) {
                throw new HttpError(
                  409,
                  "already_synced",
                  `${origin.message} in ${origin.thread} is already on the board`,
                );
              }
              const seq = await store.nextSeq();
              const issueId = await createIssue({
                title: deriveTitle(text),
                text,
                dep: body.re,
                actor: authorSlug,
              });
              const meta = initialMessageMeta({
                channel: target.meta.channel,
                thread: rootId,
                parent: body.re,
                after: null,
                client: body.id ?? null,
                from,
                origin: origin as unknown as JsonValue,
                noSync: body.noSync ?? false,
                links: await storedLinks(caller, body.links),
              });
              await addLabels(
                issueId,
                [
                  `${store.codec.namespace}.channel=${target.meta.channel}`,
                  ...Object.entries(body.labels ?? {}).map(([name, value]) =>
                    value === "" ? name : `${name}=${value}`,
                  ),
                ],
                authorSlug,
              );
              const written = await writeIssue(
                issueId,
                meta,
                authorSlug,
                undefined,
                seq,
              );
              if (origin.message !== null) {
                await state.put(
                  "map",
                  `message:${origin.thread}|${origin.message}`,
                  {
                    sub: "message",
                    externalThread: origin.thread,
                    externalMessage: origin.message,
                    boardThread: rootId,
                    boardMessage: issueId,
                    owner: who.principalId,
                  },
                );
              }
              return {
                id: issueId,
                seq,
                entry: entryFromUpdateResult(store, written),
              };
            },
          );
          if (created.seq === null) return { message: created.id };
          const importedEntry: MessageEntry | null =
            created.entry ?? (await entryOf(created.id));
          if (importedEntry !== null) {
            const importedView = store.view(importedEntry);
            if (importedView.ok) {
              store.notifyMessagePosted({
                message: importedView.value,
                actorId: `${who.principalId}${authorActorId(author, from)}`,
                seq: created.seq,
              });
            }
          }
          return { message: created.id };
        }

        // A root: its platform thread must be no board thread's yet.
        const channel = body.channel;
        if (channel === undefined) throw badRequest("a post needs a channel");
        if (!who.access.can("post", channel)) {
          throw forbidden(`this token can't post in ${channel}`);
        }
        const authorSlug = await mapPlatformUser(who, author, from);
        for (const user of mentioned)
          await mapPlatformUser(who, user, from, true);
        const created = await store.gate.run(
          `sync:${from}:${origin.thread}`,
          async () => {
            const landed = await replayed();
            if (landed !== null) return { id: landed, seq: null };
            const again = await threadOfExternal(origin.thread);
            if (again !== null) {
              throw new HttpError(
                409,
                "already_synced",
                `${origin.thread} is already synced with another thread`,
              );
            }
            const seq = await store.nextSeq();
            const issueId = await createIssue({
              title: deriveTitle(text),
              text,
              actor: authorSlug,
            });
            const meta = initialMessageMeta({
              channel,
              thread: issueId,
              client: body.id ?? null,
              from,
              origin: origin as unknown as JsonValue,
              noSync: body.noSync ?? false,
              links: await storedLinks(caller, body.links),
            });
            await addLabels(
              issueId,
              [
                `${store.codec.namespace}.channel=${channel}`,
                `${store.codec.namespace}.root`,
                ...Object.entries(body.labels ?? {}).map(([name, value]) =>
                  value === "" ? name : `${name}=${value}`,
                ),
              ],
              authorSlug,
            );
            const written = await writeIssue(
              issueId,
              meta,
              authorSlug,
              undefined,
              seq,
            );
            const mapEntries: {
              key: string;
              data: Record<string, JsonValue>;
            }[] = [
              {
                key: `thread:${origin.thread}`,
                data: {
                  sub: "thread",
                  externalThread: origin.thread,
                  boardThread: issueId,
                  owner: who.principalId,
                },
              },
            ];
            if (origin.message !== null) {
              mapEntries.push({
                key: `message:${origin.thread}|${origin.message}`,
                data: {
                  sub: "message",
                  externalThread: origin.thread,
                  externalMessage: origin.message,
                  boardThread: issueId,
                  boardMessage: issueId,
                  owner: who.principalId,
                },
              });
            }
            await state.putAll("map", mapEntries);
            return {
              id: issueId,
              seq,
              entry: entryFromUpdateResult(store, written),
            };
          },
        );
        if (created.seq === null) return { message: created.id };
        const importedEntry: MessageEntry | null =
          created.entry ?? (await entryOf(created.id));
        if (importedEntry !== null) {
          const importedView = store.view(importedEntry);
          if (importedView.ok) {
            store.notifyMessagePosted({
              message: importedView.value,
              actorId: `${who.principalId}${authorActorId(author, from)}`,
              seq: created.seq,
            });
          }
        }
        return { message: created.id };
      }

      // edit / delete / react / labels / links: find the message from its origin.
      const targetId = await resolveChanged(who, body, from);
      const entry = await entryOf(targetId);
      if (entry === null) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${targetId}`,
        );
      }
      if (!who.access.can("post", entry.meta.channel)) {
        throw forbidden(`this token can't post in ${entry.meta.channel}`);
      }
      // Update the platform user's persisted actor card on every op so
      // `person` stays current (and clears when omitted).
      const authorSlug = await mapPlatformUser(who, author, from);

      if (body.op === "links") {
        // The links replace the message's own: a copy no longer named is let go.
        const links = await storedLinks(caller, body.links);
        await store.gate.run(`issue:${targetId}`, async () => {
          const current = await currentEntry(targetId);
          const { links: _dropped, ...rest } = current.meta;
          await writeIssue(
            targetId,
            links.length > 0 ? { ...rest, links } : rest,
            authorSlug,
          );
        });
        return { message: targetId };
      }

      if (body.op === "edit") {
        const text = rewriteMentions(
          body.text,
          [...(body.mentioned ?? []), author],
          who.principalId,
        );
        if (text.length > MESSAGE_TEXT_MAX) throw textTooLong();
        for (const user of body.mentioned ?? [])
          await mapPlatformUser(who, user, from, true);
        await store.gate.run(`issue:${targetId}`, async () => {
          const { meta } = await currentEntry(targetId);
          const fence = checkRevisionFence(meta, body.revision);
          if (fence !== null) throw revisionConflict(fence.revision);
          await writeIssue(
            targetId,
            applyEdit(meta, new Date().toISOString()),
            authorSlug,
            text,
          );
        });
        return { message: targetId };
      }

      if (body.op === "delete") {
        await store.gate.run(`issue:${targetId}`, async () => {
          const { meta, row } = await currentEntry(targetId);
          const fence = checkRevisionFence(meta, body.revision);
          if (fence !== null) throw revisionConflict(fence.revision);
          // As the board's own delete: the caller's labels go, then the text.
          const toRemove = row.labels.filter(
            (label) => !labels.isOwnLabel(label.split("=")[0] ?? label),
          );
          await removeLabels(targetId, toRemove, authorSlug);
          // The title is cut from the text, so it goes with it, in one write.
          await writeIssue(
            targetId,
            applyDelete(meta),
            authorSlug,
            "",
            undefined,
            "(deleted message)",
          );
        });
        // Cleanup: the platform IDs name nothing anymore.
        const origin = body.origin ?? null;
        if (origin !== null) {
          if (origin.message !== undefined) {
            await state.drop(
              "map",
              `message:${origin.thread}|${origin.message}`,
            );
          } else {
            await state.drop("map", `thread:${origin.thread}`);
          }
        }
        return { message: targetId };
      }

      if (body.op === "react") {
        const actorId = `${who.principalId}${authorActorId(author, from)}`;
        await store.gate.run(`issue:${targetId}`, async () => {
          const { meta } = await currentEntry(targetId);
          const reacted = applyReaction(meta, body.emoji, actorId, body.remove);
          if (reacted === meta) return; // already so: nothing to write
          await writeIssue(targetId, reacted, authorSlug);
        });
        return { message: targetId };
      }

      // labels
      const setEntries = Object.entries(body.set ?? {});
      const unsetNames = body.unset ?? [];
      const touchedNames = [...setEntries.map(([name]) => name), ...unsetNames];
      ensureLabelWrite({ set: body.set ?? {}, unset: unsetNames });
      if (touchedNames.some((name) => isAuthorLabel(name))) {
        const messageAuthor = store.authorForSlug(
          entry.row.issue.created_by ?? null,
        );
        const importingActor = {
          actorId: `${who.principalId}${authorActorId(author, from)}`,
          principalId: who.principalId,
          profile: author.id,
        };
        if (
          messageAuthor === null ||
          !wroteAsAuthor(messageAuthor.by, importingActor)
        ) {
          throw forbidden(
            "labels under board.author. belong to the message's author",
          );
        }
      }
      await store.gate.run(`issue:${targetId}`, async () => {
        const current = await currentEntry(targetId);
        const stored = current.row.labels;
        const toAdd = new Set<string>();
        const toRemove = new Set<string>();
        for (const [name, value] of setEntries) {
          const label = value === "" ? name : `${name}=${value}`;
          toAdd.add(label);
          for (const existing of stored) {
            if (
              existing !== label &&
              (existing === name || existing.startsWith(`${name}=`))
            ) {
              toRemove.add(existing);
            }
          }
        }
        for (const name of unsetNames) {
          for (const existing of stored) {
            if (existing === name || existing.startsWith(`${name}=`)) {
              toRemove.add(existing);
            }
          }
        }
        await applyLabelChanges(
          targetId,
          [...toAdd],
          [...toRemove],
          authorSlug,
        );
        await writeIssue(
          targetId,
          applyLabelsChanged(current.meta),
          authorSlug,
        );
      });
      return { message: targetId };
    },

    /** What sync did on a platform: a thread target, a copy, files, a failure. */
    async syncReceipt(caller, body) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "record a receipt");
      const entry = await readableEntry(who, body.message);
      const boardThread = entry.meta.thread;

      if (body.kind === "thread") {
        const attached = await store.gate.run(
          `target:${boardThread}|${body.target}`,
          async () => {
            // A platform thread is one board thread's: a target that is a
            // thread claims it, so imports into it land here, and one
            // another thread holds is refused rather than taken over.
            if (body.targetKind === "thread") {
              const owner = await threadOfExternal(body.target);
              if (owner !== null && owner !== boardThread) {
                throw new HttpError(
                  409,
                  "already_synced",
                  `${body.target} is already synced with another thread`,
                );
              }
              if (owner === null) {
                await state.put("map", `thread:${body.target}`, {
                  sub: "thread",
                  externalThread: body.target,
                  boardThread,
                  owner: who.principalId,
                });
              }
            }
            const existing = (await targetsOf(boardThread)).some(
              (row) => row.target === body.target,
            );
            if (existing) return false;
            await state.put("target", `${boardThread}|${body.target}`, {
              boardThread,
              target: body.target,
              targetKind: body.targetKind,
              cause: body.cause,
              owner: who.principalId,
            });
            return true;
          },
        );
        return { ok: true, attached };
      }

      // message / files / failed: the target must already be the thread's.
      if (
        !(await targetsOf(boardThread)).some(
          (row) => row.target === body.target,
        )
      ) {
        throw badRequest(
          `${body.target} isn't one of this thread's targets`,
          "not_a_target",
        );
      }

      if (body.kind === "message") {
        // Its platform IDs must be no other message's.
        const clash = await messageOfExternal(
          body.external.thread,
          body.external.message,
        );
        if (clash !== null && clash !== body.message) {
          throw new HttpError(
            409,
            "already_synced",
            `${body.external.message} in ${body.external.thread} is already on the board`,
          );
        }
        await store.gate.run(`issue:${body.message}`, async () => {
          const current = await entryOf(body.message);
          if (current === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${body.message}`,
            );
          }
          const external: Record<
            string,
            { thread: string; message: string | null }
          > = {
            ...current.meta.external,
            [body.target]: {
              thread: body.external.thread,
              message: body.external.message,
            },
          };
          await writeIssue(
            body.message,
            { ...current.meta, external },
            store.systemActor,
          );
        });
        await state.putAll("map", [
          {
            key: `message:${body.external.thread}|${body.external.message}`,
            data: {
              sub: "message",
              externalThread: body.external.thread,
              externalMessage: body.external.message,
              boardThread,
              boardMessage: body.message,
              owner: who.principalId,
            },
          },
          {
            key: `copy:${body.message}|${body.target}`,
            data: {
              sub: "copy",
              boardMessage: body.message,
              target: body.target,
              thread: body.external.thread,
              message: body.external.message,
              owner: who.principalId,
            },
          },
        ]);
        return { ok: true };
      }

      if (body.kind === "files") {
        await state.put("map", `files:${body.message}|${body.target}`, {
          boardMessage: body.message,
          target: body.target,
          files: body.files === null ? null : [...body.files],
          owner: who.principalId,
        });
        return { ok: true };
      }

      await state.put("map", `failed:${body.message}|${body.target}`, {
        boardMessage: body.message,
        target: body.target,
        error: body.error,
        owner: who.principalId,
      });
      return { ok: true };
    },

    /** A board thread's sync, by its key. */
    async syncThread(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await readableEntry(who, input.thread);
      const boardThread = entry.meta.thread;
      const external: Record<string, string> = {};
      const names: string[] = [];
      for (const row of await targetsOf(boardThread)) {
        const target = typeof row.target === "string" ? row.target : "";
        if (target === "") continue;
        names.push(target);
        if (row.targetKind === "thread") external[target] = target;
      }
      return {
        thread: boardThread,
        root: boardThread,
        channel: entry.meta.channel,
        targets: names,
        external,
      };
    },

    /** What platform IDs are on the board. */
    async syncFind(
      caller,
      input,
    ): Promise<{ thread: string | null; message: string | null }> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      let thread: string | null = null;
      let message: string | null = null;
      if (input.post !== undefined) {
        message = await findByClientId(input.post);
      }
      if (input.thread !== undefined) {
        if (input.message !== undefined) {
          // One map list resolves both thread and message mappings together.
          const mapByKey = new Map(
            (await state.list("map")).map((row) => [row.key, row.data]),
          );
          const threadRec = mapByKey.get(`thread:${input.thread}`);
          thread =
            typeof threadRec?.boardThread === "string"
              ? threadRec.boardThread
              : null;
          if (thread !== null) {
            const msgRec = mapByKey.get(
              `message:${input.thread}|${input.message}`,
            );
            message =
              typeof msgRec?.boardMessage === "string"
                ? msgRec.boardMessage
                : null;
          }
        } else {
          thread = await threadOfExternal(input.thread);
        }
      }
      const toCheck = [message, thread].filter(
        (id): id is string => id !== null,
      );
      if (toCheck.length > 0) {
        const checked = await store.entriesByIds(toCheck);
        if (message !== null) {
          const entry = checked.get(message) ?? null;
          if (entry === null || !who.access.readable(entry.meta.channel)) {
            message = null;
          }
        }
        if (thread !== null) {
          const entry = checked.get(thread) ?? null;
          if (entry === null || !who.access.readable(entry.meta.channel)) {
            thread = null;
          }
        }
      }
      return { thread, message };
    },

    /** Messages' copies on platforms the caller's sync recorded. */
    async syncCopies(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const copies: Record<
        string,
        Record<string, { thread: string; message: string }>
      > = {};
      for (const record of await state.list("map")) {
        if (record.data.sub !== "copy" || record.data.owner !== who.principalId)
          continue;
        const { boardMessage, target, thread, message } = record.data;
        if (
          typeof boardMessage !== "string" ||
          typeof target !== "string" ||
          typeof thread !== "string" ||
          typeof message !== "string" ||
          !input.message.includes(boardMessage)
        ) {
          continue;
        }
        const slot = copies[boardMessage] ?? {};
        slot[target] = { thread, message };
        copies[boardMessage] = slot;
      }
      return { copies };
    },

    /** Platform events into the caller's inbox, deduplicated by their platform IDs. */
    async inboxPush(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "push to an inbox");
      const events = input.events;
      if (events.length > INBOX_BATCH_MAX) {
        throw badRequest(
          `an inbox push carries at most ${INBOX_BATCH_MAX} events`,
          "too_many_events",
        );
      }
      for (const one of events) {
        if (one.id.length === 0 || one.id.length > INBOX_EVENT_ID_MAX) {
          throw badRequest(
            `an inbox event ID is ${INBOX_EVENT_ID_MAX} characters at most, got ${one.id.length}`,
          );
        }
        for (const location of [
          one.event.channel,
          one.event.thread,
          "subthread" in one.event ? one.event.subthread : null,
        ]) {
          if (location !== null && !location.startsWith(`${input.key}:`)) {
            throw badRequest(
              `an inbox's platform locations belong to its sync key: ${location} isn't ${input.key}'s`,
            );
          }
        }
      }
      if (events.length === 0) return { ok: true };
      // Batch dedupe, sequence allocation, and persistence across the whole push
      // instead of 4-5 sequential bd spawns per event. `state.list("inbox")`
      // skips corrupt state documents cleanly (R24), matching `inboxGetOrSkip`.
      await store.gate.run(
        `inbox:${who.principalId}:${input.key}`,
        async () => {
          const existing = await state.list("inbox");
          const existingByKey = new Map(
            existing.map((record) => [record.key, record]),
          );
          const seenKeys = new Set<string>();
          const fresh: { key: string; one: (typeof events)[number] }[] = [];
          for (const one of events) {
            const key = inboxKeyOf(who, input.key, one.id);
            if (seenKeys.has(key) || existingByKey.has(key)) continue;
            const legacy = existingByKey.get(legacyInboxKeyOf(who, one.id));
            if (legacy !== undefined && legacy.data.inbox === input.key)
              continue;
            seenKeys.add(key);
            fresh.push({ key, one });
          }
          if (fresh.length === 0) return;
          const firstSeq = await store.nextSeqBatch(fresh.length);
          const now = new Date().toISOString();
          await state.putAll(
            "inbox",
            fresh.map(({ key, one }, index) => ({
              key,
              data: {
                owner: who.principalId,
                inbox: input.key,
                id: one.id,
                at: now,
                thread: one.event.thread,
                seq: firstSeq + index,
                lease: "",
                until: null,
                attempt: 0,
                done: false,
                event: one.event as unknown as JsonValue,
                rawText: JSON.stringify(one.raw ?? null),
              },
            })),
          );
        },
      );
      return { ok: true };
    },

    /** The caller's next inbox events, leased, one platform thread at a time and in order. */
    async inboxNext(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "pull from an inbox");
      const limit = clampLimit(
        input.limit,
        INBOX_LIMIT_DEFAULT,
        INBOX_LIMIT_MAX,
      );
      // Chosen and leased in one gated section, so two pulls never hand out
      // the same event.
      const token = randomUUID().replace(/-/g, "").slice(0, 32);
      const leased = await state.rewrite("inbox", (records) => {
        const now = Date.now();
        const waiting = records
          .filter(
            ({ data }) =>
              data.owner === who.principalId &&
              data.inbox === input.key &&
              data.done !== true,
          )
          .sort((a, b) => seqOf(a) - seqOf(b));
        const out: { key: string; data: Record<string, JsonValue> }[] = [];
        const threads = new Set<string>();
        let handed = 0;
        for (const { key, data } of waiting) {
          if (handed >= limit) break;
          const thread = typeof data.thread === "string" ? data.thread : "";
          if (thread === "" || threads.has(thread)) continue; // one at a time, per thread
          const held = typeof data.lease === "string" && data.lease !== "";
          const until = typeof data.until === "number" ? data.until : 0;
          if (held && until > now) {
            threads.add(thread); // what follows in its thread waits for it
            continue;
          }
          // A lease that ran out was a try that never answered.
          const attempt =
            (typeof data.attempt === "number" ? data.attempt : 0) +
            (held ? 1 : 0);
          if (attempt >= INBOX_TRIES_MAX) {
            out.push({ key, data: { ...data, done: true, lease: "" } });
            continue;
          }
          threads.add(thread);
          handed += 1;
          out.push({
            key,
            data: {
              ...data,
              lease: token,
              until: now + INBOX_LEASE_MS,
              attempt,
            },
          });
        }
        return out;
      });
      const items: Protocol["inboxNext"]["output"]["items"] = [];
      for (const record of leased) {
        if (record.data.done === true) continue;
        const event = record.data.event;
        if (event === null || typeof event !== "object" || Array.isArray(event))
          continue;
        const rawText = record.data.rawText;
        items.push({
          id: eventIdOf(record),
          key: typeof record.data.inbox === "string" ? record.data.inbox : "",
          thread:
            typeof record.data.thread === "string" ? record.data.thread : "",
          lease: typeof record.data.lease === "string" ? record.data.lease : "",
          attempt:
            typeof record.data.attempt === "number" ? record.data.attempt : 0,
          event:
            event as Protocol["inboxNext"]["output"]["items"][number]["event"],
          raw:
            typeof rawText === "string"
              ? (JSON.parse(rawText) as JsonValue)
              : null,
        });
      }
      return { items };
    },

    /** How an inbox event went: done, or an error to try again. */
    async inboxAck(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "ack an inbox event");
      /** The ack's checks and mutation, shared by both write paths. */
      const ack = (
        data: Record<string, JsonValue>,
      ): Record<string, JsonValue> => {
        if (
          data.owner !== who.principalId ||
          data.inbox !== input.key ||
          data.done === true
        ) {
          throw NO_ITEM();
        }
        const until = typeof data.until === "number" ? data.until : 0;
        if (data.lease !== input.lease || until <= Date.now()) {
          throw new HttpError(
            409,
            "stale_lease",
            "that lease ran out, and the event was pulled again",
          );
        }
        if (input.error !== undefined) {
          const attempt = typeof data.attempt === "number" ? data.attempt : 0;
          if (attempt + 1 >= INBOX_TRIES_MAX)
            return { ...data, done: true, lease: "" };
          return { ...data, lease: "", until: null, attempt: attempt + 1 };
        }
        return { ...data, done: true, lease: "" };
      };
      // One pushed by an earlier version is under a key without its sync's.
      for (const key of [
        inboxKeyOf(who, input.key, input.id),
        legacyInboxKeyOf(who, input.id),
      ]) {
        try {
          await state.patch("inbox", key, ack);
          return { ok: true };
        } catch (error) {
          // A corrupt sibling document holds nothing this could ack.
          if (
            !isStateCorrupt(error) &&
            !(error instanceof HttpError && error.code === "not_found")
          ) {
            throw error;
          }
        }
      }
      throw NO_ITEM();
    },

    /** Raw platform events, newest first, for debugging sync. */
    async inbox(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "read an inbox");
      const rows = await state.list("inbox");
      const events = rows
        .filter(
          (row) =>
            row.data.owner === who.principalId &&
            row.data.inbox === input.key &&
            row.data.event !== undefined, // a settled one keeps only its ID
        )
        .filter(
          (row) =>
            input.channel === undefined ||
            eventChannelOf(row) === input.channel,
        )
        .sort((a, b) => seqOf(b) - seqOf(a))
        .slice(0, clampLimit(input.limit, 50, 500))
        .map((row) => ({
          id: eventIdOf(row),
          channel: eventChannelOf(row),
          createdAt: typeof row.data.at === "string" ? row.data.at : "",
          sync: typeof row.data.inbox === "string" ? row.data.inbox : "",
          event: row.data.event as SourceEvent["event"],
          raw:
            typeof row.data.rawText === "string"
              ? (JSON.parse(row.data.rawText) as JsonValue)
              : null,
        }));
      return { events };
    },

    /** Typing in the platform threads the message's thread is synced to. */
    async typing(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await readableEntry(who, input.id);
      if (!who.access.can("post", entry.meta.channel)) {
        throw forbidden(`this token can't post in ${entry.meta.channel}`);
      }
      // No platform adapters: nothing took it.
      return { targets: [] };
    },

    /** Read a platform channel on demand — only where the board runs the entry. */
    async readSource(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (
        !(store.binding()?.sync ?? []).some((entry) => entry.key === input.key)
      ) {
        throw new HttpError(
          404,
          "not_synced_here",
          `this board doesn't run sync entry ${input.key}: read it where its sync runs`,
        );
      }
      if (!who.access.everywhere("manage")) {
        throw forbidden(
          "this token can't read a source: it needs manage in every channel",
        );
      }
      needSyncRecords(who, "read a source");
      throw new HttpError(
        501,
        "not_supported",
        "this board keeps no platform adapters",
      );
    },

    /** Add the board's app to a public channel — only where the board runs the entry. */
    async joinSource(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (
        !(store.binding()?.sync ?? []).some((entry) => entry.key === input.key)
      ) {
        throw new HttpError(
          404,
          "not_synced_here",
          `this board doesn't run sync entry ${input.key}: join it where its sync runs`,
        );
      }
      if (!who.access.everywhere("manage")) {
        throw forbidden(
          "this token can't join a source: it needs manage in every channel",
        );
      }
      needSyncRecords(who, "join a source");
      throw new HttpError(
        501,
        "not_supported",
        "this board keeps no platform adapters",
      );
    },

    /** Where a message's thread is synced, and its copy on each target. */
    async synced(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await readableEntry(who, input.id);
      const rows: Protocol["synced"]["output"]["targets"] = [];
      for (const row of await targetsOf(entry.meta.thread)) {
        const target = typeof row.target === "string" ? row.target : "";
        if (target === "") continue;
        const copy = entry.meta.external[target];
        const threadTarget = row.targetKind === "thread" ? target : null;
        rows.push({
          target,
          key: target.slice(0, Math.max(target.indexOf(":"), 0)),
          thread: copy?.thread ?? threadTarget,
          message: copy?.message ?? null,
          url: null,
          undelivered: null,
        });
      }
      return { targets: rows };
    },

    /**
     * The thread of the board message a platform link names. No platform
     * adapters exist here, so no link is one this board synced — every
     * answer is the same 404, and none says what's out of sight.
     */
    async linked() {
      await store.ensureReady();
      throw new HttpError(
        404,
        "message_not_found",
        "no message on this board for that link",
      );
    },
  };

  /** An event's record key: its platform ID is its sync key's own. */
  function inboxKeyOf(who: RouteCaller, sync: string, id: string): string {
    return `${who.principalId}|${sync}|${id}`;
  }

  /** The key earlier versions stored an event under. */
  function legacyInboxKeyOf(who: RouteCaller, id: string): string {
    return `${who.principalId}|${id}`;
  }

  function seqOf(record: StateRecord): number {
    return typeof record.data.seq === "number" ? record.data.seq : 0;
  }

  /** The platform's own event id. */
  function eventIdOf(record: StateRecord): string {
    if (typeof record.data.id === "string") return record.data.id;
    return record.key.slice(record.key.indexOf("|") + 1);
  }

  /** The platform channel an event came from. */
  function eventChannelOf(record: StateRecord): string {
    const event = record.data.event;
    const channel =
      event !== null && typeof event === "object" && !Array.isArray(event)
        ? event.channel
        : undefined;
    return typeof channel === "string" ? channel : "";
  }

  function clampLimit(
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

  function NO_ITEM(): HttpError {
    return new HttpError(
      404,
      "no_item",
      "no inbox event by that id is waiting for this token",
    );
  }

  return { routes: guardBdRoutes(routes) };
}
