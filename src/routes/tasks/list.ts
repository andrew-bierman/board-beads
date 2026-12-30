import type { Protocol, ProtocolMethods } from "@vercel/board";
import { leads, nameOrUnder, underPrefix } from "../../model/profiles.ts";
import type { MessageEntry } from "../threads.ts";
import type { TaskContext } from "./context.ts";
import { badRequest, identityOf, labelsMatch, stateNow } from "./helpers.ts";
import {
  ACTOR_ID_PATTERN,
  OPEN_STATES,
  type RouteIdentity,
  type TaskEntry,
} from "./types.ts";

/**
 * Load channel entries for a set of channels once. Parallelizes across channels
 * on br (SQLite) while staying sequential on bd (Dolt single-lock).
 */
async function loadChannelMap(
  ctx: TaskContext,
  channels: readonly string[],
  existing?: Map<string, MessageEntry[]>,
): Promise<Map<string, MessageEntry[]>> {
  const map = existing ?? new Map<string, MessageEntry[]>();
  const missing = channels.filter((ch) => !map.has(ch));
  if (missing.length === 0) return map;
  if (missing.length > 1 && ctx.store.transport.engine === "br") {
    const loaded = await Promise.all(
      missing.map(async (channel) => ({
        channel,
        entries: await ctx.store.channelEntries(channel),
      })),
    );
    for (const { channel, entries } of loaded) map.set(channel, entries);
  } else {
    for (const channel of missing) {
      map.set(channel, await ctx.store.channelEntries(channel));
    }
  }
  return map;
}

/**
 * Thread summaries for a page of task roots: replies and last reply.
 * Keeps the full `MessageEntry` returned by `channelEntries` so computing each
 * task's `last` view requires zero per-task `entryById` subprocess spawns.
 */
async function summarize(
  ctx: TaskContext,
  identity: RouteIdentity,
  page: readonly TaskEntry[],
  prefetchedChannels?: Map<string, MessageEntry[]>,
): Promise<Protocol["tasks"]["output"]["tasks"]> {
  if (page.length === 0) return [];
  const channels = [...new Set(page.map((entry) => ctx.channelOf(entry.row)))];
  const channelMap = await loadChannelMap(ctx, channels, prefetchedChannels);
  const membersByThread = new Map<string, MessageEntry[]>();
  for (const channel of channels) {
    const members = channelMap.get(channel) ?? [];
    for (const member of members) {
      if (!identity.access.readable(member.meta.channel)) continue;
      const list = membersByThread.get(member.meta.thread);
      if (list === undefined) membersByThread.set(member.meta.thread, [member]);
      else list.push(member);
    }
  }
  const summaries: Protocol["tasks"]["output"]["tasks"] = [];
  for (const entry of page) {
    const members = membersByThread.get(entry.row.id) ?? [];
    let replyCount = 0;
    let lastEntry: MessageEntry | null = null;
    for (const member of members) {
      if (member.row.issue.id === entry.row.id || member.meta.deleted) continue;
      replyCount += 1;
      if (
        lastEntry === null ||
        member.row.seq > lastEntry.row.seq ||
        (member.row.seq === lastEntry.row.seq &&
          member.row.issue.id > lastEntry.row.issue.id)
      ) {
        lastEntry = member;
      }
    }
    const view = ctx.viewOf(entry);
    const last = lastEntry === null ? null : ctx.store.view(lastEntry);
    summaries.push({
      message: view,
      replies: replyCount,
      last: last !== null && last.ok ? last.value : null,
    });
  }
  return summaries;
}

export function createTaskListRoutes(
  ctx: TaskContext,
): Pick<ProtocolMethods, "tasks"> {
  return {
    /** Tasks the caller reads, oldest first, a page at a time. */
    async tasks(caller, query): Promise<Protocol["tasks"]["output"]> {
      await ctx.store.ensureReady();
      const identity = identityOf(caller);
      const wanted = query.state ?? "open";
      if (query.latest && query.after !== undefined) {
        throw badRequest(
          "latest reads every task to find the last active: it takes no after",
        );
      }
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
      const conditions: (readonly [string, string[] | null])[] = (
        query.label ?? []
      ).map((entry) => [entry[0], entry[1] === null ? null : [...entry[1]]]);

      const subtree = (query.channel ?? "").endsWith("/");
      const path = subtree
        ? (query.channel ?? "").slice(0, -1)
        : (query.channel ?? "");
      const inChannel = (channel: string): boolean => {
        if (query.channel === undefined) return true;
        return subtree
          ? channel === path || channel.startsWith(`${path}/`)
          : channel === path;
      };

      const entries = await ctx.scanTaskEntries();
      const now = Date.now();
      const cards = identity.access.readsAll ? ctx.store.actorCards() : [];
      const namedMatcher = (value: string): ((id: string) => boolean) => {
        const { name, under } = nameOrUnder(value);
        const ids = new Set<string>([name]);
        const lower = name.toLowerCase();
        for (const card of cards) {
          const canonical = card.actorId ?? card.actor;
          if (
            canonical === name ||
            card.actor === name ||
            card.handle.toLowerCase() === lower
          ) {
            ids.add(canonical);
            ids.add(card.actor);
          }
        }
        const prefixes = under
          ? [...ids].flatMap((id) => {
              if (!ACTOR_ID_PATTERN.test(id)) return [];
              const pref = underPrefix(id);
              return pref !== null ? [pref] : [];
            })
          : [];
        return (id: string) =>
          ids.has(id) || prefixes.some((prefix) => leads(prefix, id));
      };
      const matchOwner =
        query.owner === undefined ? null : namedMatcher(query.owner);
      const matchFor = query.for === undefined ? null : namedMatcher(query.for);
      const matchBy =
        query.by === undefined
          ? null
          : query.by === "me"
            ? (id: string) => id === identity.actorId
            : namedMatcher(query.by);

      const matched = entries
        .filter((entry) => {
          const channel = ctx.channelOf(entry.row);
          if (!inChannel(channel)) return false;
          if (!identity.access.readable(channel)) return false;
          const state = stateNow(entry, now);
          if (wanted === "all") {
            /* every state */
          } else if (wanted === "open") {
            if (!OPEN_STATES.includes(state)) return false;
          } else if (wanted === "ready") {
            if (state !== "ready") return false;
          } else if (state !== wanted) {
            return false;
          }
          if (!labelsMatch(entry.row, conditions)) return false;
          if (matchBy !== null && !matchBy(entry.task.by)) return false;
          if (matchOwner !== null && !matchOwner(entry.task.owner)) {
            return false;
          }
          if (
            matchFor !== null &&
            (entry.task.for === null || !matchFor(entry.task.for))
          ) {
            return false;
          }
          if (
            query.needs !== undefined &&
            !entry.task.needs.includes(query.needs)
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          if (a.task.seq !== b.task.seq) return a.task.seq - b.task.seq;
          return a.row.id < b.row.id ? -1 : 1;
        });

      let windowed = matched;
      if (query.after !== undefined) {
        // Check already-scanned entries before spawning a dedicated lookup.
        const cursor =
          entries.find((entry) => entry.row.id === query.after) ??
          (await ctx.taskEntryById(query.after));
        const since = cursor?.task.seq;
        if (since === undefined) {
          throw badRequest(
            `${JSON.stringify(query.after)} isn't a cursor or a task on this board`,
            "invalid_cursor",
          );
        }
        windowed = matched.filter((entry) => entry.task.seq > since);
      }

      let page: TaskEntry[];
      let cursor: string;
      let prefetchedChannels: Map<string, MessageEntry[]> | undefined;
      if (query.latest) {
        // Reuse the channel entries fetched for activity sorting in `summarize`
        // so `latest` never scans the same channels twice.
        const channels = [
          ...new Set(windowed.map((entry) => ctx.channelOf(entry.row))),
        ];
        prefetchedChannels = await loadChannelMap(ctx, channels);
        const activity = new Map<string, string>();
        for (const channel of channels) {
          for (const member of prefetchedChannels.get(channel) ?? []) {
            const at =
              member.row.issue.updated_at ?? member.row.issue.created_at ?? "";
            const known = activity.get(member.meta.thread);
            if (known === undefined || at > known) {
              activity.set(member.meta.thread, at);
            }
          }
        }
        const activeAt = (entry: TaskEntry): string =>
          activity.get(entry.row.id) ?? entry.row.createdAt;
        page = [...windowed]
          .sort((a, b) =>
            activeAt(a) < activeAt(b) ? -1 : activeAt(a) > activeAt(b) ? 1 : 0,
          )
          .slice(-limit);
        cursor = page.at(-1)?.row.id ?? "";
      } else {
        page = windowed.slice(0, limit);
        cursor = page.at(-1)?.row.id ?? "";
      }

      const summaries = await summarize(
        ctx,
        identity,
        page,
        prefetchedChannels,
      );
      return { tasks: summaries, cursor };
    },
  };
}
