import { HttpError, type ProtocolMethods } from "@vercel/board";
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
import { wroteAsAuthor } from "../../model/profiles.ts";
import type { JsonValue } from "../../model/types.ts";
import { routeCallerOf } from "../../state/persisted.ts";
import type { MessageEntry } from "../threads.ts";
import { entryFromUpdateResult } from "../threads/helpers.ts";
import {
  authorActorId,
  badRequest,
  forbidden,
  needSyncRecords,
  revisionConflict,
  rewriteMentions,
  textTooLong,
} from "./helpers.ts";
import {
  MESSAGE_TEXT_MAX,
  type PlatformUser,
  type SyncContext,
} from "./types.ts";

export function createSyncImportHandler(
  ctx: SyncContext,
): Pick<ProtocolMethods, "syncImport"> {
  const { store, state, labels } = ctx;

  return {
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
        ctx.ensureLabelWrite({ set: body.labels ?? {} });

        // Idempotency first: the same platform event answers the same message.
        const origin = body.origin ?? null;
        const replayed = async (): Promise<string | null> => {
          if (body.id === undefined) return null;
          const replay = await ctx.findByClientId(body.id);
          if (replay === null) return null;
          await ctx.repairMapping(replay, who.principalId);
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
          const target = await ctx.readableEntry(who, body.re);
          if (!who.access.can("post", target.meta.channel)) {
            throw forbidden(`this token can't post in ${target.meta.channel}`);
          }
          const rootId = target.meta.thread;
          const owner = await ctx.threadOfExternal(origin.thread);
          if (owner !== rootId) {
            throw new HttpError(
              409,
              "not_synced",
              `${origin.thread} isn't synced with this thread`,
            );
          }
          const authorSlug = await ctx.mapPlatformUser(who, author, from);
          for (const user of mentioned)
            await ctx.mapPlatformUser(who, user, from, true);
          const created = await store.gate.run(
            `sync:${from}:${origin.thread}`,
            async () => {
              // A retry may have raced the first try here.
              const landed = await replayed();
              if (landed !== null) return { id: landed, seq: null };
              if (
                origin.message !== null &&
                (await ctx.messageOfExternal(origin.thread, origin.message)) !==
                  null
              ) {
                throw new HttpError(
                  409,
                  "already_synced",
                  `${origin.message} in ${origin.thread} is already on the board`,
                );
              }
              const seq = await store.nextSeq();
              const issueId = await ctx.createIssue({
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
                links: await ctx.storedLinks(caller, body.links),
              });
              await ctx.addLabels(
                issueId,
                [
                  `${store.codec.namespace}.channel=${target.meta.channel}`,
                  ...Object.entries(body.labels ?? {}).map(([name, value]) =>
                    value === "" ? name : `${name}=${value}`,
                  ),
                ],
                authorSlug,
              );
              const written = await ctx.writeIssue(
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
            created.entry ?? (await ctx.entryOf(created.id));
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
        const authorSlug = await ctx.mapPlatformUser(who, author, from);
        for (const user of mentioned)
          await ctx.mapPlatformUser(who, user, from, true);
        const created = await store.gate.run(
          `sync:${from}:${origin.thread}`,
          async () => {
            const landed = await replayed();
            if (landed !== null) return { id: landed, seq: null };
            const again = await ctx.threadOfExternal(origin.thread);
            if (again !== null) {
              throw new HttpError(
                409,
                "already_synced",
                `${origin.thread} is already synced with another thread`,
              );
            }
            const seq = await store.nextSeq();
            const issueId = await ctx.createIssue({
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
              links: await ctx.storedLinks(caller, body.links),
            });
            await ctx.addLabels(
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
            const written = await ctx.writeIssue(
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
          created.entry ?? (await ctx.entryOf(created.id));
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
      const resolved = await ctx.resolveChanged(who, body, from);
      const targetId = resolved.id;
      const entry = resolved.entry ?? (await ctx.entryOf(targetId));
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
      const authorSlug = await ctx.mapPlatformUser(who, author, from);

      if (body.op === "links") {
        // The links replace the message's own: a copy no longer named is let go.
        const links = await ctx.storedLinks(caller, body.links);
        await store.gate.run(`issue:${targetId}`, async () => {
          const current = await ctx.currentEntry(targetId);
          const { links: _dropped, ...rest } = current.meta;
          await ctx.writeIssue(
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
          await ctx.mapPlatformUser(who, user, from, true);
        await store.gate.run(`issue:${targetId}`, async () => {
          const { meta } = await ctx.currentEntry(targetId);
          const fence = checkRevisionFence(meta, body.revision);
          if (fence !== null) throw revisionConflict(fence.revision);
          await ctx.writeIssue(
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
          const { meta, row } = await ctx.currentEntry(targetId);
          const fence = checkRevisionFence(meta, body.revision);
          if (fence !== null) throw revisionConflict(fence.revision);
          // As the board's own delete: the caller's labels go, then the text.
          const toRemove = row.labels.filter(
            (label) => !labels.isOwnLabel(label.split("=")[0] ?? label),
          );
          await ctx.removeLabels(targetId, toRemove, authorSlug);
          // The title is cut from the text, so it goes with it, in one write.
          await ctx.writeIssue(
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
          const { meta } = await ctx.currentEntry(targetId);
          const reacted = applyReaction(meta, body.emoji, actorId, body.remove);
          if (reacted === meta) return; // already so: nothing to write
          await ctx.writeIssue(targetId, reacted, authorSlug);
        });
        return { message: targetId };
      }

      // labels
      const setEntries = Object.entries(body.set ?? {});
      const unsetNames = body.unset ?? [];
      const touchedNames = [...setEntries.map(([name]) => name), ...unsetNames];
      ctx.ensureLabelWrite({ set: body.set ?? {}, unset: unsetNames });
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
        const current = await ctx.currentEntry(targetId);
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
        await ctx.applyLabelChanges(
          targetId,
          [...toAdd],
          [...toRemove],
          authorSlug,
        );
        await ctx.writeIssue(
          targetId,
          applyLabelsChanged(current.meta),
          authorSlug,
        );
      });
      return { message: targetId };
    },
  };
}
