import {
  HttpError,
  type ChannelsPage,
  type Discovery,
  type Me,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import { actorAbove, pageActors } from "../../model/profiles.ts";
import type { JsonValue } from "../../model/types.ts";
import { newMoveNonce } from "../../tasks/record.ts";
import {
  addBdLabels,
  badRequest,
  channelLabel,
  clampLimit,
  createIssue,
  ensureChannel,
  ensurePermission,
  identityOf,
  messageOf,
} from "./helpers.ts";
import {
  ACTORS_LIMIT_DEFAULT,
  ACTORS_LIMIT_MAX,
  BACKEND_VERSION,
  CHANNELS_LIMIT_DEFAULT,
  CHANNELS_LIMIT_MAX,
  IN_PROCESS_URL,
  type ActorCard,
  type BoardStore,
  type ThreadsHooks,
} from "./types.ts";

export function createChannelRoutes(
  store: BoardStore,
  hooks: ThreadsHooks,
): Pick<
  ProtocolMethods,
  "discovery" | "me" | "channels" | "createChannel" | "renameChannel" | "actors"
> {
  return {
    /** Where the board is: its URL, and what it syncs. */
    async discovery(): Promise<Discovery> {
      await store.ensureReady();
      const board = store.binding();
      const url = board?.url() ?? IN_PROCESS_URL;
      const project =
        board !== null ? await board.project() : { id: null, teamId: null };
      return {
        version: BACKEND_VERSION,
        url,
        audience: url,
        team_id: project.teamId,
        project_id: project.id,
        sync: board !== null ? board.sync.map((entry) => ({ ...entry })) : [],
      };
    },

    /** Who this caller writes as, and what it may do. */
    async me(caller): Promise<Me> {
      const identity = identityOf(caller);
      let avatar = identity.card.avatar;
      if (avatar === null && actorAbove(identity.actorId) !== null) {
        await store.ensureReady();
        const byId = new Map(
          store
            .actorCards()
            .map((card) => [card.actorId ?? card.actor, card] as const),
        );
        for (
          let above = actorAbove(identity.actorId);
          above !== null;
          above = actorAbove(above)
        ) {
          const found = byId.get(above);
          if (found?.avatar) {
            avatar = found.avatar;
            break;
          }
        }
      }
      return {
        actor: identity.actorId,
        principal: identity.principalId,
        kind: identity.card.kind as Protocol["me"]["output"]["kind"],
        handle: identity.card.handle,
        name: identity.card.name,
        avatar,
        profile: identity.profile,
        ...(identity.card.via !== undefined && {
          via: { ...identity.card.via },
        }),
        expiresAt: identity.expiresAt,
        can: identity.access.summary(),
      };
    },

    /** A page of the board's channels: the ones this caller may read. */
    async channels(caller, query): Promise<ChannelsPage> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const answer = await store.run(["label", "list-all", "--json"]);
      const data = answer.data;
      const raws = Array.isArray(data) ? data : [];
      const prefix = `${store.codec.namespace}.channel=`;
      const visible: string[] = [];
      for (const raw of raws) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          continue;
        }
        const row = raw as Record<string, unknown>;
        const label = row.label;
        const count = row.count;
        if (typeof count === "number" && count <= 0) continue;
        if (typeof label !== "string" || !label.startsWith(prefix)) continue;
        const path = label.slice(prefix.length);
        if (query.prefix !== undefined && !path.startsWith(query.prefix)) {
          continue;
        }
        if (query.after !== undefined && path <= query.after) continue;
        if (!identity.access.readable(path)) continue;
        visible.push(path);
      }
      visible.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const limit = clampLimit(
        query.limit,
        CHANNELS_LIMIT_DEFAULT,
        CHANNELS_LIMIT_MAX,
      );
      const page = visible.slice(0, limit);
      const last = page.at(-1);
      return {
        channels: page.map((path) => ({ path })),
        cursor: "0",
        next: visible.length > limit && last !== undefined ? last : null,
      };
    },

    /** Makes a channel before anything posts to it, or finds the one that's there. */
    async createChannel(
      caller,
      body,
    ): Promise<Protocol["createChannel"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const channel = ensureChannel(body.path);
      ensurePermission(identity.access, "read", channel);
      ensurePermission(identity.access, "post", channel);
      const actor = await store.mapIdentity(identity);
      const created = await store.gate.run(`channel:${channel}`, async () => {
        const existing = await store.rows([
          "list",
          "--label",
          channelLabel(store.codec.namespace, channel),
        ]);
        if (existing.length > 0) return false;
        const issueId = await createIssue(store, {
          title: `board-beads channel ${channel}`,
          description: "",
          actor,
          withoutJournal: true,
        });
        await addBdLabels(
          store,
          issueId,
          [channelLabel(store.codec.namespace, channel)],
          actor,
        );
        return true;
      });
      return { channel: { path: channel }, created };
    },

    /** Move a channel and every message in it to a new path. */
    async renameChannel(
      caller,
      body,
    ): Promise<Protocol["renameChannel"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const from = ensureChannel(body.from);
      const to = ensureChannel(body.to);
      ensurePermission(identity.access, "manage", from);
      ensurePermission(identity.access, "manage", to);
      if (from === to) {
        throw badRequest(`${from} is already its path`);
      }
      const actor = await store.mapIdentity(identity);
      const ns = store.codec.namespace;
      const fromLabel = `${ns}.channel=${from}`;
      const toLabel = `${ns}.channel=${to}`;
      await store.gate.run("channels:rename", async () => {
        const [fromRows, toRows] =
          store.transport.engine === "br"
            ? await Promise.all([
                store.rows(["list", "--all", "--label", fromLabel]),
                store.rows(["list", "--all", "--label", toLabel]),
              ])
            : [
                await store.rows(["list", "--all", "--label", fromLabel]),
                await store.rows(["list", "--all", "--label", toLabel]),
              ];
        if (fromRows.length === 0) {
          throw new HttpError(404, "channel_not_found", `no channel ${from}`);
        }
        if (toRows.length > 0) {
          throw new HttpError(
            409,
            "channel_exists",
            `${to} is a channel already`,
          );
        }
        const finishGrants = await hooks.renameGrants?.(caller, { from, to });
        // `bd update --metadata` merges keys without clobbering, and an issue's
        // role never flips between message and non-message, so reuse `row`
        // directly instead of spawning a redundant `rowById` per message.
        for (const row of fromRows) {
          await store.gate.run(`issue:${row.issue.id}`, async () => {
            const decoded = store.codec.decode(row.issue.metadata);
            const args = [
              "update",
              row.issue.id,
              "--add-label",
              toLabel,
              "--remove-label",
              fromLabel,
            ];
            if (decoded.ok && decoded.value.role === "message") {
              args.push(
                `--metadata=${JSON.stringify({ [`${ns}.channel`]: to })}`,
              );
            }
            args.push("--json");
            await store.transport.run(args, {
              extraEnv: { BEADS_ACTOR: actor },
              omitEnv: ["BD_EVENTS_JOURNAL"],
            });
          });
        }
        const stateId = store.state().stateIssueId;
        if (stateId !== null) {
          const renameRecord: JsonValue = {
            n: newMoveNonce(),
            from,
            to,
            by: {
              actor: identity.card.actor,
              principal: identity.principalId,
              profile: identity.profile,
            },
          };
          await store.run(
            [
              "update",
              stateId,
              `--metadata=${JSON.stringify({ [`${ns}.channel_rename`]: renameRecord })}`,
              "--json",
            ],
            actor,
          );
        }
        await finishGrants?.();
      });
      const notify = (
        store as BoardStore & {
          _notifyChannelRenamed?: (event: { from: string; to: string }) => void;
        }
      )._notifyChannelRenamed;
      notify?.({ from, to });
      return { channel: { path: to } };
    },

    /** Who has written here, held to what the caller can read, filtered and paged. */
    async actors(caller, query): Promise<Protocol["actors"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const cards: ActorCard[] = [];
      if (identity.access.readsAll) {
        for (const card of store.actorCards()) cards.push(card);
      } else {
        const seenSlugs = new Set<string>();
        const seenIds = new Set<string>([identity.actorId]);
        const found = await store.rows([
          "list",
          "--has-metadata-key",
          `${store.codec.namespace}.role`,
        ]);
        for (const row of found) {
          const entry = messageOf(store, row);
          if (entry === null) continue;
          if (identity.access.readable(entry.meta.channel)) {
            const creator = entry.row.issue.created_by ?? "";
            if (creator !== "") seenSlugs.add(creator);
          }
        }
        for (const [key, value] of Object.entries(
          store.state().assignments.principals,
        )) {
          if (!key.startsWith("card:")) continue;
          const slug = key.slice("card:".length);
          const card = store.parseCard(value);
          if (card === null) continue;
          const canonicalId = card.actorId ?? card.actor;
          if (
            seenSlugs.has(slug) ||
            seenIds.has(canonicalId) ||
            seenIds.has(card.actor)
          ) {
            cards.push(card);
          }
        }
        if (
          !cards.some(
            (card) => (card.actorId ?? card.actor) === identity.actorId,
          )
        ) {
          cards.push(identity.card);
        }
      }
      const byId = new Map<
        string,
        Protocol["actors"]["output"]["actors"][number]
      >();
      for (const card of cards) {
        const id = card.actorId ?? card.actor;
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          kind: card.kind as Protocol["actors"]["output"]["actors"][number]["kind"],
          handle: card.handle,
          name: card.name,
          avatar: card.avatar,
          ...(card.via !== undefined && { via: { ...card.via } }),
          ...(card.platform !== undefined && { platform: card.platform }),
          ...(card.person !== undefined && { person: card.person }),
        });
      }
      let bySlug: Map<string, string> | undefined;
      if (query.id !== undefined) {
        bySlug = new Map<string, string>();
        for (const card of cards) {
          if (!bySlug.has(card.actor)) {
            bySlug.set(card.actor, card.actorId ?? card.actor);
          }
        }
      }
      const normalizedIds =
        query.id === undefined
          ? undefined
          : query.id.map((wanted) => {
              if (byId.has(wanted)) return wanted;
              return bySlug?.get(wanted) ?? wanted;
            });
      const limit = clampLimit(
        query.limit,
        ACTORS_LIMIT_DEFAULT,
        ACTORS_LIMIT_MAX,
      );
      const paged = pageActors([...byId.values()], {
        id: normalizedIds,
        handle: query.handle,
        bare: query.bare,
        prefix: query.prefix,
        after: query.after,
        limit,
      });
      if (!paged.ok) {
        throw badRequest(
          `after: ${query.after ?? ""} isn't where a page of actors ended: pass a page's next`,
          "invalid_cursor",
        );
      }
      return { actors: paged.actors, cursor: "0", next: paged.next };
    },
  };
}
