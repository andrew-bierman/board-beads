import { HttpError, type Caller } from "@vercel/board";
import { createLabels, guardLabelWrite } from "../../model/labels.ts";
import type {
  JsonValue,
  MessageAttachment,
  MessageLink,
  MessageMeta,
} from "../../model/types.ts";
import {
  createPersistedStore,
  type PersistedStore,
  type RouteCaller,
} from "../../state/persisted.ts";
import type { MessageEntry } from "../threads.ts";
import {
  MESSAGE_TEXT_MAX,
  type ImportLink,
  type PlatformUser,
  type SyncContext,
  type SyncRouteDeps,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Error shorthands, matching the threads routes' shapes.
// ---------------------------------------------------------------------------

export function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function textTooLong(): HttpError {
  return badRequest(
    `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
    "text_too_long",
  );
}

export function revisionConflict(revision: number): HttpError {
  return new HttpError(
    409,
    "revision_conflict",
    `the message is at revision ${revision}`,
  );
}

/** The typed answer a corrupt state document gives a direct read or write. */
export function isStateCorrupt(error: unknown): boolean {
  return error instanceof HttpError && error.code === "state_corrupt";
}

/** The records gate: sync somewhere, and never a caller board() narrowed. */
export function needSyncRecords(who: RouteCaller, what: string): void {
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
export function authorActorId(
  author: { id: string },
  from: string | null,
): string {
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
export function rewriteMentions(
  text: string,
  users: PlatformUser[],
  principalId: string,
): string {
  if (users.length === 0 || !text.includes("@[")) return text;
  let out = text;
  for (const user of users) {
    const token = `@[${user.id}]`;
    if (out.includes(token)) {
      out = out.split(token).join(`@[${principalId}+${user.id}]`);
    }
  }
  return out;
}

export function createSyncContext(deps: SyncRouteDeps): SyncContext {
  const store = deps.store;
  const state: PersistedStore = createPersistedStore(store);
  const labels = createLabels({ namespace: store.codec.namespace });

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
  const encodeFor = (meta: MessageMeta): Record<string, JsonValue> => {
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
    const encoded = encodeFor(meta);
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

  const threadOfExternal = async (
    externalThread: string,
  ): Promise<string | null> => {
    const found = await state.get("map", `thread:${externalThread}`);
    return typeof found?.data.boardThread === "string"
      ? found.data.boardThread
      : null;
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

  /**
   * Record where an import came from, unless it is recorded: a post whose
   * mapping write was lost is mended by the platform's retry of it.
   * Uses a single `state.list("map")` + `state.putAll("map", ...)` batch.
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
    const externalMessage = origin?.message;
    const needThread = boardThread === id;
    const needMessage = typeof externalMessage === "string";
    if (!needThread && !needMessage) return;

    const existingKeys = new Map(
      (await state.list("map")).map((row) => [row.key, row.data]),
    );
    const toWrite: { key: string; data: Record<string, JsonValue> }[] = [];
    if (needThread) {
      const tKey = `thread:${externalThread}`;
      const existing = existingKeys.get(tKey);
      if (typeof existing?.boardThread !== "string") {
        toWrite.push({
          key: tKey,
          data: {
            sub: "thread",
            externalThread,
            boardThread,
            owner,
          },
        });
      }
    }
    if (needMessage) {
      const mKey = `message:${externalThread}|${externalMessage}`;
      const existing = existingKeys.get(mKey);
      if (typeof existing?.boardMessage !== "string") {
        toWrite.push({
          key: mKey,
          data: {
            sub: "message",
            externalThread,
            externalMessage,
            boardThread,
            boardMessage: id,
            owner,
          },
        });
      }
    }
    if (toWrite.length > 0) {
      await state.putAll("map", toWrite);
    }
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

  /** Find the message an edit/delete/react/labels op names (returning fetched entry when available). */
  const resolveChanged = async (
    who: RouteCaller,
    body: {
      origin?: { thread: string; message?: string } | null;
      message?: string;
    },
    from: string | null,
  ): Promise<{ id: string; entry?: MessageEntry }> => {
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
        return { id: found };
      }
      const threadOwner = await threadOfExternal(origin.thread);
      if (threadOwner === null) {
        throw new HttpError(
          404,
          "message_not_found",
          "message not found: the platform thread isn't on the board",
        );
      }
      return { id: threadOwner };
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
      return { id: body.message, entry };
    }
    throw badRequest(
      "a change names the message it changes: pass origin or message",
    );
  };

  return {
    store,
    state,
    labels,
    storedLinks,
    entryOf,
    readableEntry,
    addLabels,
    removeLabels,
    applyLabelChanges,
    ensureLabelWrite,
    currentEntry,
    writeIssue,
    createIssue,
    findByClientId,
    threadOfExternal,
    messageOfExternal,
    repairMapping,
    targetsOf,
    mapPlatformUser,
    resolveChanged,
  };
}
