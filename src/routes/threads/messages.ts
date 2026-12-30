import {
  HttpError,
  type Attachment,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
  type ThreadsPage,
  type ThreadView,
} from "@vercel/board";
import { encodeMessageCursor } from "../../model/cursors.ts";
import { isAuthorLabel } from "../../model/labels.ts";
import { deriveTitle } from "../../model/message.ts";
import {
  applyDelete,
  applyEdit,
  applyLabelsChanged,
  applyReaction,
  checkRevisionFence,
  initialMessageMeta,
} from "../../model/metadata.ts";
import type { JsonValue } from "../../model/types.ts";
import { searchThreads } from "../search.ts";
import {
  addBdLabels,
  applyBdLabels,
  badRequest,
  bdLabelOf,
  channelLabel,
  clampLimit,
  conflict,
  createIssue,
  EMPTY_CURSOR,
  ensureChannel,
  ensureLabelWrite,
  ensurePermission,
  ensureReadable,
  ensureTextFits,
  ensureTextPresent,
  entryFromUpdateResult,
  entryLabels,
  forbidden,
  identityOf,
  messageOf,
  noFilesHere,
  replyTarget,
  resolveFeedSeq,
  revisionConflictAt,
  rootLabel,
  writeMeta,
  wroteAs,
} from "./helpers.ts";
import {
  DELETED_TITLE,
  LABEL_CONDITIONS_MAX,
  THREADS_LIMIT_DEFAULT,
  THREADS_LIMIT_MAX,
  type AuthorRecord,
  type BoardStore,
  type MessageEntry,
  type RouteIdentity,
  type ThreadsHooks,
} from "./types.ts";

export function createMessageRoutes(
  store: BoardStore,
  hooks: ThreadsHooks,
): Pick<
  ProtocolMethods,
  | "channelMessages"
  | "threads"
  | "message"
  | "posted"
  | "post"
  | "edit"
  | "delete"
  | "react"
  | "label"
> {
  const readableEntry = async (
    identity: RouteIdentity,
    id: string,
  ): Promise<MessageEntry> => {
    const entry = await store.entryById(id);
    if (entry === null) {
      throw new HttpError(404, "message_not_found", `message not found: ${id}`);
    }
    ensureReadable(identity.access, entry.meta.channel);
    return entry;
  };

  const authorOf = (entry: MessageEntry): AuthorRecord | null =>
    store.authorForSlug(entry.row.issue.created_by ?? null)?.by ?? null;

  const findOwnPost = async (
    identity: RouteIdentity,
    clientId: string,
    place: { channel: string; thread: string | null; replyTo: string | null },
  ): Promise<MessageView | null> => {
    const found = await store.rows([
      "list",
      "--has-metadata-key",
      `${store.codec.namespace}.client`,
    ]);
    for (const row of found) {
      const entry = messageOf(store, row);
      if (entry === null || entry.meta.client !== clientId) continue;
      const author = authorOf(entry);
      const samePlace =
        entry.meta.channel === place.channel &&
        entry.meta.thread === (place.thread ?? entry.row.issue.id) &&
        entry.meta.parent === place.replyTo;
      if (author === null || !wroteAs(author, identity) || !samePlace) {
        throw conflict(
          "duplicate_id",
          "that id was already used for a different write",
        );
      }
      const view = store.view(entry);
      if (!view.ok) {
        throw conflict(
          "duplicate_id",
          "that id was already used for a different write",
        );
      }
      return view.value;
    }
    return null;
  };

  /**
   * Create one message issue (root or reply), once the fences have held.
   * Batches all labels into one pre-metadata `bd update --add-label ...` spawn
   * (preserving the journal's pre-metadata no-op invariant) and decodes the
   * resulting entry straight from `writeMeta`'s update answer when complete.
   */
  const createMessage = async (
    input:
      | {
          kind: "root";
          actor: string;
          channel: string;
          labels: [string, string][];
          client: string | null;
          noSync: boolean;
          text: string;
          attachments?: readonly Attachment[];
          schedule?: { id: string; n: number } | null;
        }
      | {
          kind: "reply";
          actor: string;
          channel: string;
          labels: [string, string][];
          thread: string;
          parent: string;
          after: string | null;
          client: string | null;
          noSync: boolean;
          text: string;
          attachments?: readonly Attachment[];
          schedule?: { id: string; n: number } | null;
        },
  ): Promise<MessageEntry> => {
    const seq = await store.nextSeq();
    const issueId = await createIssue(store, {
      title: deriveTitle(input.text),
      description: input.text,
      actor: input.actor,
      dep:
        input.kind === "reply" && store.state().repliesTo ? input.parent : null,
    });
    const meta =
      input.kind === "root"
        ? initialMessageMeta({
            channel: input.channel,
            thread: issueId,
            client: input.client,
            noSync: input.noSync,
            attachments: input.attachments,
            schedule: input.schedule,
          })
        : initialMessageMeta({
            channel: input.channel,
            thread: input.thread,
            parent: input.parent,
            after: input.after,
            client: input.client,
            noSync: input.noSync,
            attachments: input.attachments,
            schedule: input.schedule,
          });
    const ns = store.codec.namespace;
    const allLabels = [
      channelLabel(ns, input.channel),
      ...(input.kind === "root" ? [rootLabel(ns)] : []),
      ...input.labels.map(([name, value]) => bdLabelOf(name, value)),
    ];
    let written: Awaited<ReturnType<typeof writeMeta>>;
    try {
      await addBdLabels(store, issueId, allLabels, input.actor);
      written = await writeMeta(store, issueId, meta, seq, input.actor);
    } catch (error) {
      await store
        .run(["delete", issueId, "--force"], input.actor)
        .catch(() => undefined);
      throw error;
    }
    const entry =
      entryFromUpdateResult(store, written) ?? (await store.entryById(issueId));
    if (entry === null) {
      throw new HttpError(
        500,
        "internal",
        "the message just written doesn't read back",
      );
    }
    return entry;
  };

  return {
    /** One channel's messages across its threads, oldest first. */
    async channelMessages(
      caller,
      query,
    ): Promise<Protocol["channelMessages"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      if (query.channel.endsWith("/")) {
        throw badRequest(
          `${JSON.stringify(query.channel)} is a pattern: name one channel`,
        );
      }
      const channel = ensureChannel(query.channel);
      if (!identity.access.readable(channel)) {
        return { messages: [], cursor: query.after ?? EMPTY_CURSOR };
      }
      const entries = await store.channelEntries(channel);
      const limit = clampLimit(
        query.limit,
        THREADS_LIMIT_DEFAULT,
        THREADS_LIMIT_MAX,
      );
      let page: MessageEntry[];
      if (query.after !== undefined) {
        const since = await resolveFeedSeq(
          store,
          query.after,
          channel,
          entries,
        );
        // `entries` is already sorted ascending by seq; binary-search the first row past `since`.
        let lo = 0;
        let hi = entries.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (entries[mid]!.row.seq <= since) lo = mid + 1;
          else hi = mid;
        }
        page = entries.slice(lo, lo + limit);
      } else {
        page = entries.slice(-limit);
      }
      const messages: MessageView[] = [];
      for (const entry of page) {
        const view = store.view(entry);
        if (view.ok) messages.push(view.value);
      }
      const last = page.at(-1);
      return {
        messages,
        cursor:
          last === undefined
            ? (query.after ?? EMPTY_CURSOR)
            : encodeMessageCursor(last.row.issue.id),
      };
    },

    /** Threads with a matching message, one summary each, by latest activity. */
    async threads(caller, query): Promise<ThreadsPage> {
      await store.ensureReady();
      const identity = identityOf(caller);
      if (query.after !== undefined && query.before !== undefined) {
        throw badRequest(
          "before pages backward: a read takes no after with it",
        );
      }
      const limit = clampLimit(
        query.limit,
        THREADS_LIMIT_DEFAULT,
        THREADS_LIMIT_MAX,
      );
      if (query.channel !== undefined) {
        ensureChannel(
          query.channel.endsWith("/")
            ? query.channel.slice(0, -1)
            : query.channel,
        );
      }
      const target =
        query.re === undefined ? null : await readableEntry(identity, query.re);
      return searchThreads(
        store,
        {
          actorId: identity.actorId,
          handle: identity.card.handle,
          access: identity.access,
        },
        query,
        { limit, target },
      );
    },

    /** The thread around any message: its root, and its replies in order. */
    async message(caller, query): Promise<ThreadView> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const entry = await readableEntry(identity, query.id);
      const rootId = entry.meta.thread;
      // Fetch channel entries once: when `query.id` is a reply, `root` lives in
      // the same channel so finding it here saves an extra `entryById(rootId)`.
      const channelEntries = await store.channelEntries(entry.meta.channel);
      const root =
        rootId === query.id
          ? entry
          : (channelEntries.find((one) => one.row.issue.id === rootId) ??
            (await store.entryById(rootId)));
      if (root === null) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${query.id}`,
        );
      }
      ensureReadable(identity.access, root.meta.channel);
      const allEntries =
        root.meta.channel === entry.meta.channel
          ? channelEntries
          : await store.channelEntries(root.meta.channel);
      // `allEntries` is already sorted ascending by `bySeq` from `channelEntries`.
      const replies = allEntries.filter(
        (one) => one.meta.thread === rootId && one.row.issue.id !== rootId,
      );
      const limit = clampLimit(
        query.limit,
        THREADS_LIMIT_DEFAULT,
        THREADS_LIMIT_MAX,
      );
      let page: MessageEntry[];
      if (query.after === undefined) {
        page = replies.slice(-limit);
      } else {
        const at = replies.findIndex((one) => one.row.issue.id === query.after);
        const atRoot = root.row.issue.id === query.after;
        if (at === -1 && !atRoot) {
          throw badRequest(
            `after: ${query.after} isn't a message of this thread`,
          );
        }
        const from = atRoot ? 0 : at + 1;
        page = replies.slice(from, from + limit);
      }
      const rootView = store.view(root);
      if (!rootView.ok) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${query.id}`,
        );
      }
      const replyViews: MessageView[] = [];
      for (const one of page) {
        const view = store.view(one);
        if (view.ok) replyViews.push(view.value);
      }
      const last = page.at(-1);
      return {
        message: rootView.value,
        replies: replyViews,
        cursor:
          last === undefined
            ? (query.after ?? encodeMessageCursor(root.row.issue.id))
            : encodeMessageCursor(last.row.issue.id),
      };
    },

    /** The caller's own post with a client id, as it landed. */
    async posted(caller, body): Promise<Protocol["posted"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const found = await store.rows([
        "list",
        "--has-metadata-key",
        `${store.codec.namespace}.client`,
      ]);
      for (const row of found) {
        const entry = messageOf(store, row);
        if (entry === null || entry.meta.client !== body.id) continue;
        const author = authorOf(entry);
        if (author === null || !wroteAs(author, identity)) continue;
        ensureReadable(identity.access, entry.meta.channel);
        const view = store.view(entry);
        if (!view.ok) break;
        return { message: view.value };
      }
      throw new HttpError(
        404,
        "post_not_found",
        `no post of yours has id ${body.id}`,
      );
    },

    /** Post or reply: the fences hold while the write lands. */
    async post(caller, input): Promise<Protocol["post"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ensureTextFits(input.text);
      let files: Attachment[] = [];
      if ((input.attachments?.length ?? 0) > 0) {
        if (hooks.attachments === undefined) {
          throw noFilesHere("posts carry no files here");
        }
        files = await hooks.attachments.resolve(caller, input.attachments);
      }
      if (files.length === 0) ensureTextPresent(input.text);
      const sentBy =
        caller.origin.schedule === undefined
          ? null
          : {
              id: `s${caller.origin.schedule.id}`,
              n: caller.origin.schedule.n,
            };
      ensureLabelWrite(store.labels, { set: input.labels });
      const actor = await store.mapIdentity(identity);

      if (input.re !== undefined) {
        if (input.channel !== undefined) {
          throw badRequest("a post takes channel or re, never both");
        }
        const re = input.re;
        const target = await replyTarget(store, identity, re);
        ensurePermission(identity.access, "post", target.meta.channel);
        if (Object.keys(input.labels ?? {}).length > 0) {
          ensurePermission(identity.access, "label", target.meta.channel);
        }
        const rootId = target.meta.thread;
        // Reuse `target` directly when replying to a thread root (common case),
        // skipping a redundant `entryById(rootId)` spawn.
        const root =
          rootId === target.row.issue.id
            ? target
            : await store.entryById(rootId);
        if (root === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${rootId}`,
          );
        }
        const place = {
          channel: target.meta.channel,
          thread: rootId,
          replyTo: re,
        };
        const run = async (): Promise<MessageView> => {
          const landed = await store.gate.run(`thread:${rootId}`, async () => {
            if (input.id !== undefined) {
              const replay = await findOwnPost(identity, input.id, place);
              if (replay !== null) return replay;
            }
            // `channelEntries` is already sorted ascending by `bySeq`.
            const channelAll = await store.channelEntries(place.channel);
            const members: MessageEntry[] = [];
            const replies: MessageEntry[] = [];
            for (let i = 0; i < channelAll.length; i += 1) {
              const one = channelAll[i]!;
              if (one.meta.thread !== rootId) continue;
              members.push(one);
              if (one.row.issue.id !== rootId) replies.push(one);
            }
            const newest = replies[replies.length - 1] ?? root;
            let after: string;
            if (input.after !== undefined) {
              const named = members.find(
                (one) => one.row.issue.id === input.after,
              );
              if (named === undefined) {
                throw badRequest(
                  `after: ${input.after} isn't a message of this thread`,
                  "invalid_after",
                );
              }
              if (newest.row.issue.id !== input.after) {
                throw conflict(
                  "newer_message",
                  `${newest.row.issue.id} came after it`,
                );
              }
              after = input.after;
            } else {
              after = newest.row.issue.id;
            }
            for (let i = 0; i < replies.length; i += 1) {
              const one = replies[i]!;
              if (one.meta.after === after) {
                throw conflict(
                  "newer_message",
                  `${one.row.issue.id} came after it`,
                );
              }
            }
            const entry = await createMessage({
              kind: "reply",
              actor,
              channel: place.channel,
              labels: Object.entries(input.labels ?? {}),
              thread: rootId,
              parent: re,
              after,
              client: input.id ?? null,
              noSync: input.noSync ?? false,
              text: input.text,
              attachments: files,
              schedule: sentBy,
            });
            const view = store.view(entry);
            if (!view.ok) {
              throw new HttpError(
                500,
                "internal",
                "the reply just written doesn't read back",
              );
            }
            store.notifyMessagePosted({
              message: view.value,
              actorId: identity.actorId,
              seq: entry.row.seq,
            });
            return view.value;
          });
          return landed;
        };
        const message =
          input.id !== undefined
            ? await store.gate.run(`client:${input.id}`, run)
            : await run();
        return { message };
      }

      if (input.channel === undefined) {
        throw badRequest("a post needs a channel");
      }
      if (input.after !== undefined) {
        throw badRequest("after is for replies", "invalid_after");
      }
      const channel = ensureChannel(input.channel);
      ensurePermission(identity.access, "post", channel);
      if (Object.keys(input.labels ?? {}).length > 0) {
        ensurePermission(identity.access, "label", channel);
      }
      const place = { channel, thread: null, replyTo: null };
      const run = async (): Promise<MessageView> => {
        if (input.id !== undefined) {
          const replay = await findOwnPost(identity, input.id, place);
          if (replay !== null) return replay;
        }
        const entry = await createMessage({
          kind: "root",
          actor,
          channel,
          labels: Object.entries(input.labels ?? {}),
          client: input.id ?? null,
          noSync: input.noSync ?? false,
          text: input.text,
          attachments: files,
          schedule: sentBy,
        });
        const view = store.view(entry);
        if (!view.ok) {
          throw new HttpError(
            500,
            "internal",
            "the post just written doesn't read back",
          );
        }
        store.notifyMessagePosted({
          message: view.value,
          actorId: identity.actorId,
          seq: entry.row.seq,
        });
        return view.value;
      };
      const message =
        input.id !== undefined
          ? await store.gate.run(`client:${input.id}`, run)
          : await run();
      return { message };
    },

    /** Edit: the author's own text, fenced at its revision. */
    async edit(caller, input): Promise<Protocol["edit"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ensureTextFits(input.text);
      ensureTextPresent(input.text);
      const actor = await store.mapIdentity(identity);
      await store.gate.run(`issue:${input.id}`, async () => {
        const entry = await store.entryById(input.id);
        if (entry === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${input.id}`,
          );
        }
        ensureReadable(identity.access, entry.meta.channel);
        const author = authorOf(entry);
        if (author === null || !wroteAs(author, identity)) {
          throw forbidden("only the author can edit a message");
        }
        if (entry.meta.deleted) {
          if (
            input.revision !== undefined &&
            input.revision !== entry.meta.revision
          ) {
            throw revisionConflictAt(entry.meta.revision);
          }
          throw badRequest("message was deleted", "message_deleted");
        }
        const fence = checkRevisionFence(entry.meta, input.revision);
        if (fence !== null) throw revisionConflictAt(fence.revision);
        const next = applyEdit(entry.meta, new Date().toISOString());
        const encoded = store.codec.encodeMessage(next);
        if (!encoded.ok) {
          throw badRequest(
            `the message's metadata is too large to store (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
          );
        }
        const blob: Record<string, JsonValue> = {
          ...encoded.value,
          [`${store.codec.namespace}.seq`]: entry.row.seq,
        };
        await store.run(
          [
            "update",
            input.id,
            `--title=${deriveTitle(input.text)}`,
            `--description=${input.text}`,
            `--metadata=${JSON.stringify(blob)}`,
            "--json",
          ],
          actor,
        );
      });
      return { ok: true };
    },

    /** Delete: a tombstone, never a removal. Deleting again is nothing. */
    async delete(caller, input): Promise<Protocol["delete"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const actor = await store.mapIdentity(identity);
      await store.gate.run(`issue:${input.id}`, async () => {
        const entry = await store.entryById(input.id);
        if (entry === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${input.id}`,
          );
        }
        ensureReadable(identity.access, entry.meta.channel);
        const author = authorOf(entry);
        if (author === null || !wroteAs(author, identity)) {
          throw forbidden("only the author can delete a message");
        }
        if (entry.meta.deleted) {
          if (
            input.revision !== undefined &&
            input.revision !== entry.meta.revision
          ) {
            throw revisionConflictAt(entry.meta.revision);
          }
          return;
        }
        const fence = checkRevisionFence(entry.meta, input.revision);
        if (fence !== null) throw revisionConflictAt(fence.revision);
        // Strip all caller labels in one batched update before writing the tombstone.
        const toRemove: string[] = [];
        for (const label of entry.row.labels) {
          const at = label.indexOf("=");
          const name = at === -1 ? label : label.slice(0, at);
          if (!store.labels.isOwnLabel(name)) toRemove.push(label);
        }
        if (toRemove.length === 1) {
          await store.run(["label", "remove", input.id, toRemove[0]!], actor);
        } else if (toRemove.length > 1) {
          await store.run(
            [
              "update",
              input.id,
              ...toRemove.flatMap((label) => ["--remove-label", label]),
              "--json",
            ],
            actor,
          );
        }
        await writeMeta(
          store,
          input.id,
          applyDelete(entry.meta),
          entry.row.seq,
          actor,
          [`--title=${DELETED_TITLE}`, "--description="],
        );
      });
      return { ok: true };
    },

    /** React: a version bump on the message, revision untouched. */
    async react(caller, input): Promise<Protocol["react"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const actor = await store.mapIdentity(identity);
      await store.gate.run(`issue:${input.id}`, async () => {
        const entry = await store.entryById(input.id);
        if (entry === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${input.id}`,
          );
        }
        ensureReadable(identity.access, entry.meta.channel);
        ensurePermission(identity.access, "react", entry.meta.channel);
        if (entry.meta.deleted) {
          throw badRequest("message was deleted", "message_deleted");
        }
        const next = applyReaction(
          entry.meta,
          input.emoji,
          identity.actorId,
          input.remove ?? false,
        );
        if (next === entry.meta) return;
        await writeMeta(store, input.id, next, entry.row.seq, actor);
      });
      return { ok: true };
    },

    /** Label: bd labels under the caller's namespaces, fenced by `if`. */
    async label(caller, input): Promise<Protocol["label"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const actor = await store.mapIdentity(identity);
      const setEntries = Object.entries(input.set ?? {});
      const unset = input.unset ?? [];
      ensureLabelWrite(store.labels, { set: input.set, unset });
      const conditions = Object.entries(input.if ?? {});
      if (conditions.length > LABEL_CONDITIONS_MAX) {
        throw badRequest(
          `a label write checks ${LABEL_CONDITIONS_MAX} labels at most`,
        );
      }
      await store.gate.run(`issue:${input.id}`, async () => {
        const entry = await store.entryById(input.id);
        if (entry === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${input.id}`,
          );
        }
        ensureReadable(identity.access, entry.meta.channel);
        ensurePermission(identity.access, "label", entry.meta.channel);
        if (entry.meta.deleted) {
          throw badRequest("message was deleted", "message_deleted");
        }
        const touchesAuthorLabel =
          setEntries.some(([name]) => isAuthorLabel(name)) ||
          unset.some((name) => isAuthorLabel(name));
        if (touchesAuthorLabel) {
          const author = authorOf(entry);
          if (author === null || !wroteAs(author, identity)) {
            throw forbidden(
              "only the author can change labels under board.author.",
            );
          }
        }
        const current = entryLabels(store, entry);
        for (const [name, want] of conditions) {
          const have = current[name];
          const holds = want === null ? have === undefined : have === want;
          if (holds) continue;
          throw conflict(
            "label_conflict",
            want === null
              ? `${name} is set`
              : have === undefined
                ? `${name} isn't set`
                : `${name} isn't ${want}`,
          );
        }
        await writeMeta(
          store,
          input.id,
          applyLabelsChanged(entry.meta),
          entry.row.seq,
          actor,
        );
        await applyBdLabels(
          store,
          input.id,
          actor,
          setEntries,
          unset,
          entry.row.labels,
        );
      });
      return { ok: true };
    },
  };
}
