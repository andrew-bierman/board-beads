import type {
  Caller,
  FollowView,
  InboxEventsPage,
  InboxItemView,
  InboxPage,
  Protocol,
} from "@vercel/board";
import { routeCallerOf } from "../../state/persisted.ts";
import type { MessageEntry } from "../threads.ts";
import { guardBdRoutes } from "../unavailable.ts";
import {
  badRequest,
  forbidden,
  isUnread,
  keyOf,
  namedChannel,
  notFound,
  parseDecimalCursor,
  withReasons,
} from "./codec.ts";
import { createInboxStateManager } from "./store.ts";
import {
  INBOX_LIMIT_DEFAULT,
  INBOX_LIMIT_MAX,
  INBOX_LOOK_MAX,
  UNREAD_CAP,
  WAIT_CAP_S,
  type InboxRouteDeps,
  type InboxRoutes,
  type InboxRouteTable,
  type StoredInboxItem,
  type UnreadRef,
} from "./types.ts";

export function createInboxRoutes(deps: InboxRouteDeps): InboxRoutes {
  const { store } = deps;
  const mgr = createInboxStateManager(store);

  const routes: InboxRouteTable = {
    async inboxItems(
      caller: Caller,
      query: Protocol["inboxItems"]["input"],
    ): Promise<InboxPage> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      if (query.unread === true && query.read === true) {
        throw badRequest("unread and read can't both be true");
      }
      const before =
        query.before === undefined
          ? undefined
          : parseDecimalCursor(query.before, "a page of this inbox");
      const limit = Math.min(
        Math.max(query.limit ?? INBOX_LIMIT_DEFAULT, 1),
        INBOX_LIMIT_MAX,
      );
      await mgr.wakeSnoozed(who.actorId, who.access);
      const state = mgr.inboxOf(who.actorId);
      const readable = Object.values(state.items)
        .filter((item) => who.access.readable(item.channel))
        .sort((a, b) => b.order - a.order);

      const wantSnoozed = query.snoozed === true;
      const filtered = readable.filter(
        (item) =>
          (item.snoozed !== null) === wantSnoozed &&
          (query.unread !== true || isUnread(item)) &&
          (query.read !== true || !isUnread(item)) &&
          (before === undefined || item.order < before),
      );

      const labels = query.label ?? [];
      const items: InboxItemView[] = [];
      let reached: StoredInboxItem | undefined;
      let older: string | null = null;
      let looked = 0;
      const chunkSize = Math.max(limit, 32);
      const sharedChannels = new Map<string, MessageEntry[]>();
      outer: for (
        let offset = 0;
        offset < filtered.length;
        offset += chunkSize
      ) {
        const remainingLook = INBOX_LOOK_MAX - looked;
        const batch = filtered.slice(
          offset,
          Math.min(
            filtered.length,
            offset + Math.max(1, Math.min(chunkSize, remainingLook + 1)),
          ),
        );
        const projected = await mgr.projectItemsBatch(
          who,
          batch,
          undefined,
          sharedChannels,
        );
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i]!;
          if (items.length === limit || looked === INBOX_LOOK_MAX) {
            if (reached !== undefined) older = String(reached.order);
            break outer;
          }
          looked += 1;
          reached = item;
          const shown = projected[i];
          if (shown === null || shown === undefined) continue;
          const matchesLabels = labels.every(([key, values]) => {
            if (!Object.hasOwn(shown.root.labels, key)) return false;
            const have = shown.root.labels[key];
            if (have === undefined) return false;
            return values === null ? true : values.includes(have);
          });
          if (!matchesLabels) continue;
          items.push(shown.view);
        }
      }

      let unread = 0;
      for (let i = 0; i < readable.length; i += 1) {
        const item = readable[i]!;
        if (item.snoozed === null && isUnread(item)) unread += 1;
      }
      return {
        items,
        cursor: String(state.version),
        older,
        unread,
      };
    },

    async inboxEvents(
      caller: Caller,
      query: Protocol["inboxEvents"]["input"],
      signal: AbortSignal,
    ): Promise<InboxEventsPage> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      await mgr.wakeSnoozed(who.actorId, who.access);
      const end = mgr.inboxOf(who.actorId).version;
      const asked =
        query.after === undefined
          ? undefined
          : parseDecimalCursor(query.after, "a cursor of this inbox");
      let cursor = asked === undefined || asked > end ? end : asked;
      const waitMs =
        Math.min(Math.max(Math.floor(query.wait ?? 0), 0), WAIT_CAP_S) * 1000;
      const deadline = Date.now() + waitMs;

      for (;;) {
        if (mgr.hasPendingWork()) await mgr.flushPending();
        await mgr.wakeSnoozed(who.actorId, who.access);
        const read = await mgr.readChanges(who, cursor);
        cursor = read.cursor;
        const left = deadline - Date.now();
        if (read.events.length > 0 || left <= 0 || signal.aborted) {
          return { events: read.events, cursor: String(cursor) };
        }
        const state = mgr.inboxOf(who.actorId);
        let nextWake = left;
        const now = Date.now();
        for (const item of Object.values(state.items)) {
          if (item.snoozed !== null && who.access.readable(item.channel)) {
            const untilSnooze = item.snoozed - now;
            if (untilSnooze < nextWake) nextWake = untilSnooze;
          }
        }
        if (mgr.hasPendingWork() || state.version > cursor) continue;
        await mgr.waitForWake(who.actorId, Math.max(0, nextWake), signal);
      }
    },

    async addInboxItem(
      caller: Caller,
      body: Protocol["addInboxItem"]["input"],
    ): Promise<Protocol["addInboxItem"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      const found = await mgr.readableEntry(who, body.id);
      const root = found.meta.thread;
      const message = found.row.issue.id === root ? null : found.row.issue.id;
      if (message !== null && found.meta.deleted) {
        throw notFound(`message not found: #${body.id}`, "message_not_found");
      }

      let lastId = found.row.issue.id;
      let lastSeq = found.row.seq;
      const prefetchedEntries = new Map<string, MessageEntry>([
        [found.row.issue.id, found],
      ]);
      const prefetchedChannels = new Map<string, MessageEntry[]>();
      if (message === null) {
        const chEntries = await store.channelEntries(found.meta.channel);
        prefetchedChannels.set(found.meta.channel, chEntries);
        let newest: MessageEntry | undefined;
        for (const e of chEntries) {
          if (
            e.meta.thread !== root ||
            e.row.issue.id === root ||
            e.meta.deleted
          ) {
            continue;
          }
          if (newest === undefined || e.row.seq >= newest.row.seq) {
            newest = e;
          }
        }
        if (newest !== undefined) {
          lastId = newest.row.issue.id;
          lastSeq = newest.row.seq;
        }
      }

      const item = await store.gate.run("inbox:state", async () => {
        const state = mgr.inboxOf(who.actorId);
        const key = keyOf(root, message);
        const existing = state.items[key];
        state.version += 1;
        const version = state.version;
        const now = Date.now();
        if (existing !== undefined) {
          existing.reasons = withReasons(existing.reasons, ["added"]);
          existing.version = version;
          existing.change = "added";
          mgr.pushLog(state, {
            version,
            type: "item",
            thread: root,
            message,
            channel: existing.channel,
            change: "added",
          });
          mgr.wakeReader(who.actorId);
          await mgr.saveInbox(who.actorId);
          return existing;
        }
        const created: StoredInboxItem = {
          reader: who.actorId,
          thread: root,
          message,
          channel: found.meta.channel,
          reasons: ["added"],
          readSeq: lastSeq - 1,
          unread: [{ id: lastId, seq: lastSeq }],
          task: null,
          snoozed: null,
          at: now,
          order: version,
          version,
          change: "added",
          came: null,
        };
        state.items[key] = created;
        mgr.pushLog(state, {
          version,
          type: "item",
          thread: root,
          message,
          channel: found.meta.channel,
          change: "added",
        });
        mgr.wakeReader(who.actorId);
        await mgr.saveInbox(who.actorId);
        return created;
      });

      const shown = await mgr.projectItem(
        who,
        item,
        prefetchedEntries,
        prefetchedChannels,
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async removeInboxItem(
      caller: Caller,
      body: Protocol["removeInboxItem"]["input"],
    ): Promise<Protocol["removeInboxItem"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      const found = await mgr.readableEntry(who, body.id);
      const removed = await store.gate.run("inbox:state", async () => {
        const state = mgr.inboxOf(who.actorId);
        const existing = mgr.itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (existing === null) return false;
        delete state.items[keyOf(existing.thread, existing.message)];
        state.version += 1;
        const version = state.version;
        mgr.pushLog(state, {
          version,
          type: "removed",
          thread: existing.thread,
          message: existing.message,
          channel: existing.channel,
        });
        mgr.wakeReader(who.actorId);
        await mgr.saveInbox(who.actorId);
        return true;
      });
      return { removed };
    },

    async markInboxItem(
      caller: Caller,
      body: Protocol["markInboxItem"]["input"],
    ): Promise<Protocol["markInboxItem"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      const found = await mgr.readableEntry(who, body.id);
      const unreadMembers =
        body.unread === true
          ? await store.channelEntries(found.meta.channel)
          : null;
      const updated = await store.gate.run("inbox:state", async () => {
        const state = mgr.inboxOf(who.actorId);
        const item = mgr.itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (item === null) {
          throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
        }
        if (body.unread !== true) {
          const through =
            item.message === null && found.row.issue.id === item.thread
              ? Math.max(store.state().seq, mgr.latestEventSeq(), found.row.seq)
              : found.row.seq;
          if (through > item.readSeq) {
            state.version += 1;
            const version = state.version;
            item.readSeq = Math.max(item.readSeq, through);
            item.unread = item.unread.filter((u) => u.seq > item.readSeq);
            if (item.task !== null && item.task.atSeq <= item.readSeq) {
              item.task = null;
            }
            item.version = version;
            item.change = "read";
            mgr.pushLog(state, {
              version,
              type: "item",
              thread: item.thread,
              message: item.message,
              channel: item.channel,
              change: "read",
            });
            mgr.wakeReader(who.actorId);
            await mgr.saveInbox(who.actorId);
          }
          return item;
        }

        // Mark unread from `found` onward.
        let since: UnreadRef[];
        if (item.message !== null) {
          since = [{ id: found.row.issue.id, seq: found.row.seq }];
        } else {
          const members = (unreadMembers ?? [])
            .filter(
              (e) =>
                e.meta.thread === item.thread &&
                e.row.seq >= found.row.seq &&
                !e.meta.deleted,
            )
            .sort((a, b) => a.row.seq - b.row.seq);
          const others = members.filter((e) => {
            const author = store.authorForSlug(e.row.issue.created_by ?? null);
            if (author === null) return true;
            const canonical =
              author.by.profile !== null
                ? `${author.by.principal}+${author.by.profile}`
                : author.by.principal;
            return author.by.actor !== who.actorId && canonical !== who.actorId;
          });
          since = (
            others.length > 0
              ? others.map((e) => ({ id: e.row.issue.id, seq: e.row.seq }))
              : [{ id: found.row.issue.id, seq: found.row.seq }]
          ).slice(-UNREAD_CAP);
        }
        state.version += 1;
        const version = state.version;
        item.readSeq = found.row.seq - 1;
        item.unread = since;
        item.version = version;
        item.change = "unread";
        mgr.pushLog(state, {
          version,
          type: "item",
          thread: item.thread,
          message: item.message,
          channel: item.channel,
          change: "unread",
        });
        mgr.wakeReader(who.actorId);
        await mgr.saveInbox(who.actorId);
        return item;
      });

      const shown = await mgr.projectItem(
        who,
        updated,
        new Map([[found.row.issue.id, found]]),
        unreadMembers !== null
          ? new Map([[found.meta.channel, unreadMembers]])
          : undefined,
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async snoozeInboxItem(
      caller: Caller,
      body: Protocol["snoozeInboxItem"]["input"],
    ): Promise<Protocol["snoozeInboxItem"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      const found = await mgr.readableEntry(who, body.id);
      const untilMs = body.until === null ? null : Date.parse(body.until);
      if (
        untilMs !== null &&
        (!Number.isFinite(untilMs) || untilMs <= Date.now())
      ) {
        throw badRequest("until: a snooze ends later than now");
      }
      const updated = await store.gate.run("inbox:state", async () => {
        const state = mgr.inboxOf(who.actorId);
        const item = mgr.itemForMessage(
          who.actorId,
          found.meta.thread,
          found.row.issue.id,
        );
        if (item === null) {
          throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
        }
        state.version += 1;
        const version = state.version;
        item.snoozed = untilMs;
        item.version = version;
        item.change = untilMs === null ? "woke" : "snoozed";
        mgr.pushLog(state, {
          version,
          type: "item",
          thread: item.thread,
          message: item.message,
          channel: item.channel,
          change: item.change,
        });
        mgr.wakeReader(who.actorId);
        await mgr.saveInbox(who.actorId);
        return item;
      });

      const shown = await mgr.projectItem(
        who,
        updated,
        new Map([[found.row.issue.id, found]]),
      );
      if (shown === null) {
        throw notFound(`#${body.id} isn't in your inbox`, "not_in_inbox");
      }
      return { item: shown.view };
    },

    async follow(
      caller: Caller,
      body: Protocol["follow"]["input"],
    ): Promise<Protocol["follow"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      if ("channel" in body) {
        const target = namedChannel(body.channel);
        if (!who.access.can("read", target)) {
          throw forbidden(`this caller can't read ${target}`);
        }
        const follow: FollowView = await store.gate.run(
          "inbox:state",
          async () => {
            const follows = mgr.followsOf(who.actorId);
            const existing = Object.hasOwn(follows.channels, body.channel)
              ? follows.channels[body.channel]
              : undefined;
            if (existing !== undefined) {
              return {
                channel: body.channel,
                by: "asked" as const,
                at: new Date(existing.at).toISOString(),
              };
            }
            const now = Date.now();
            follows.orderSeq += 1;
            follows.channels[body.channel] = {
              at: now,
              order: follows.orderSeq,
            };
            await mgr.saveFollows(who.actorId);
            return {
              channel: body.channel,
              by: "asked" as const,
              at: new Date(now).toISOString(),
            };
          },
        );
        return { follow };
      }

      const found = await mgr.readableEntry(who, body.thread);
      const root = found.meta.thread;
      const follow: FollowView = await store.gate.run(
        "inbox:state",
        async () => {
          const follows = mgr.followsOf(who.actorId);
          const existing = Object.hasOwn(follows.threads, root)
            ? follows.threads[root]
            : undefined;
          if (existing !== undefined) {
            return {
              thread: root,
              by: existing.by,
              at: new Date(existing.at).toISOString(),
            };
          }
          const now = Date.now();
          follows.orderSeq += 1;
          follows.threads[root] = {
            by: "asked",
            at: now,
            order: follows.orderSeq,
          };
          delete follows.left[root];
          await mgr.saveFollows(who.actorId);
          return {
            thread: root,
            by: "asked" as const,
            at: new Date(now).toISOString(),
          };
        },
      );
      return { follow };
    },

    async unfollow(
      caller: Caller,
      body: Protocol["unfollow"]["input"],
    ): Promise<Protocol["unfollow"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      if ("channel" in body) {
        const target = namedChannel(body.channel);
        if (!who.access.can("read", target)) {
          throw forbidden(`this caller can't read ${target}`);
        }
        const unfollowed = await store.gate.run("inbox:state", async () => {
          const follows = mgr.followsOf(who.actorId);
          if (!Object.hasOwn(follows.channels, body.channel)) return false;
          delete follows.channels[body.channel];
          await mgr.saveFollows(who.actorId);
          return true;
        });
        return { unfollowed };
      }

      const found = await mgr.readableEntry(who, body.thread);
      const root = found.meta.thread;
      const unfollowed = await store.gate.run("inbox:state", async () => {
        const follows = mgr.followsOf(who.actorId);
        if (Object.hasOwn(follows.left, root)) return false;
        delete follows.threads[root];
        follows.left[root] = true;
        await mgr.saveFollows(who.actorId);
        return true;
      });
      return { unfollowed };
    },

    async follows(
      caller: Caller,
      query: Protocol["follows"]["input"],
    ): Promise<Protocol["follows"]["output"]> {
      await mgr.syncReady();
      const who = routeCallerOf(caller);
      const before =
        query.before === undefined
          ? undefined
          : parseDecimalCursor(query.before, "a page of follows");
      const limit = Math.min(
        Math.max(query.limit ?? INBOX_LIMIT_DEFAULT, 1),
        INBOX_LIMIT_MAX,
      );
      const follows = mgr.followsOf(who.actorId);
      const listed: FollowView[] = [];
      if (before === undefined) {
        for (const channel of Object.keys(follows.channels).sort()) {
          if (!who.access.readable(namedChannel(channel))) continue;
          const entry = follows.channels[channel];
          if (entry === undefined) continue;
          listed.push({
            channel,
            by: "asked",
            at: new Date(entry.at).toISOString(),
          });
        }
      }
      const threadEntries = Object.entries(follows.threads)
        .map(([thread, entry]) => ({ thread, ...entry }))
        .filter((entry) => before === undefined || entry.order < before)
        .sort((a, b) => b.order - a.order);

      let older: string | null = null;
      let reached: number | undefined;
      let looked = 0;
      let count = 0;
      const chunkSize = Math.max(limit, 32);
      outer: for (
        let offset = 0;
        offset < threadEntries.length;
        offset += chunkSize
      ) {
        const remainingLook = INBOX_LOOK_MAX - looked;
        const batch = threadEntries.slice(
          offset,
          Math.min(
            threadEntries.length,
            offset + Math.max(1, Math.min(chunkSize, remainingLook + 1)),
          ),
        );
        const rootsById = await store.entriesByIds(
          batch.map((entry) => entry.thread),
        );
        for (const entry of batch) {
          if (count === limit || looked === INBOX_LOOK_MAX) {
            if (reached !== undefined) older = String(reached);
            break outer;
          }
          looked += 1;
          reached = entry.order;
          const root = rootsById.get(entry.thread) ?? null;
          if (root === null || !who.access.readable(root.meta.channel)) {
            continue;
          }
          listed.push({
            thread: entry.thread,
            by: entry.by,
            at: new Date(entry.at).toISOString(),
          });
          count += 1;
        }
      }
      return { follows: listed, older };
    },
  };

  return {
    routes: guardBdRoutes(routes),
    onTaskNews: mgr.onTaskNews,
    flush: mgr.flush,
    stop: mgr.stop,
  };
}
