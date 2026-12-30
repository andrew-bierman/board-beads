/**
 * Ephemeral typing presence: `typing` and `listTyping`.
 *
 * Kept strictly in memory of this process — never written to the tracker or
 * the events journal — matching Board's local() and postgres() backends:
 *   - one entry per (thread, actor), ordered by whoever started first;
 *   - refreshing replaces `status` (omitting `status` when undefined) and
 *     restarts the lease (1..120s, default 120s);
 *   - posting in the thread ends typing immediately;
 *   - `listTyping` filters to channels the caller reads (and optional
 *     `channel` / `channel/` subtree) and long-polls until the list changes
 *     or the next lease expires.
 */
import { createHash } from "node:crypto";
import {
  HttpError,
  type Caller,
  type Protocol,
  type ProtocolMethods,
  type TypingPage,
  type TypingView,
} from "@vercel/board";
import { routeCallerOf } from "../state/persisted.ts";
import type { BoardStore } from "./threads.ts";
import { guardBdRoutes } from "./unavailable.ts";

const TYPING_LEASE_DEFAULT_S = 120;
const TYPING_LEASE_MIN_S = 1;
const TYPING_LEASE_MAX_S = 120;

export type TypingRouteTable = Pick<ProtocolMethods, "typing" | "listTyping">;

export interface TypingRouteDeps {
  store: BoardStore;
}

export interface TypingRoutes {
  routes: TypingRouteTable;
  /** Stop internal listeners when closing. */
  stop: () => void;
}

interface TypingEntry extends TypingView {
  until: number;
  since: number;
}

function typingCursor(typing: readonly TypingView[]): string {
  if (typing.length === 0) return EMPTY_TYPING_CURSOR;
  return createHash("sha256")
    .update(JSON.stringify(typing))
    .digest("hex")
    .slice(0, 32);
}

const EMPTY_TYPING_CURSOR: string = createHash("sha256")
  .update("[]")
  .digest("hex")
  .slice(0, 32);

const EMPTY_TYPING_VIEWS: readonly TypingView[] = [];

function channelMatches(asked: string | undefined, channel: string): boolean {
  if (asked === undefined) return true;
  if (asked.endsWith("/")) {
    return channel === asked.slice(0, -1) || channel.startsWith(asked);
  }
  return channel === asked;
}

export function createTypingRoutes(deps: TypingRouteDeps): TypingRoutes {
  const { store } = deps;
  const kept = new Map<string, TypingEntry>();
  const waiting = new Set<() => void>();
  let version = 0;
  let started = 0;
  let cachedViews: { version: number; views: readonly TypingView[] } | null =
    null;

  const keyOf = (thread: string, actorId: string): string =>
    `${thread}\u001f${actorId}`;

  const wake = (): void => {
    for (const done of [...waiting]) done();
  };

  const changed = (): void => {
    version += 1;
    cachedViews = null;
    wake();
  };

  const expire = (now: number): void => {
    let removed = false;
    for (const [key, entry] of kept) {
      if (entry.until <= now) {
        kept.delete(key);
        removed = true;
      }
    }
    if (removed) cachedViews = null;
  };

  const startTyping = (view: TypingView, leaseSeconds: number): void => {
    const now = Date.now();
    expire(now);
    const key = keyOf(view.thread, view.actor.id);
    const before = kept.get(key);
    const until = now + leaseSeconds * 1000;
    const entry: TypingEntry = {
      ...view,
      until,
      since: before?.since ?? ++started,
    };
    kept.set(key, entry);
    if (
      before === undefined ||
      before.status !== view.status ||
      before.channel !== view.channel
    ) {
      changed();
    } else if (until < before.until) {
      wake();
    }
  };

  const stopOnPost = store.onMessagePosted(({ message, actorId }) => {
    if (kept.delete(keyOf(message.thread, actorId))) {
      changed();
    }
  });

  const stopOnRename = store.onChannelRenamed(({ from, to }) => {
    let moved = false;
    for (const entry of kept.values()) {
      if (entry.channel === from) {
        entry.channel = to;
        moved = true;
      }
    }
    if (moved) changed();
  });

  const snapshot = (): {
    typing: readonly TypingView[];
    changed: (ms: number, signal: AbortSignal) => Promise<void>;
  } => {
    expire(Date.now());
    const readVersion = version;
    let typing: readonly TypingView[];
    if (kept.size === 0) {
      typing = EMPTY_TYPING_VIEWS;
    } else if (cachedViews !== null && cachedViews.version === readVersion) {
      typing = cachedViews.views;
    } else {
      typing = [...kept.values()]
        .sort((a, b) => a.since - b.since)
        .map(({ until: _until, since: _since, ...view }) => view);
      cachedViews = { version: readVersion, views: typing };
    }
    return {
      typing,
      changed: (ms: number, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          if (version !== readVersion || ms <= 0 || signal.aborted) {
            resolve();
            return;
          }
          const now = Date.now();
          let next = ms;
          for (const entry of kept.values()) {
            const left = entry.until - now;
            if (left < next) next = left;
          }
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            waiting.delete(done);
            resolve();
          };
          // A caller waits on this, bounded: it holds the process open.
          const timer = setTimeout(done, Math.max(0, next));
          signal.addEventListener("abort", done, { once: true });
          waiting.add(done);
        }),
    };
  };

  const routes: TypingRouteTable = {
    async typing(
      caller: Caller,
      input: Protocol["typing"]["input"],
    ): Promise<Protocol["typing"]["output"]> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await store.entryById(input.id);
      if (
        entry === null ||
        entry.meta.deleted ||
        !who.access.readable(entry.meta.channel)
      ) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${input.id}`,
        );
      }
      if (!who.access.can("post", entry.meta.channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this token can't post in ${entry.meta.channel}`,
        );
      }
      const lease = Math.min(
        Math.max(input.lease ?? TYPING_LEASE_DEFAULT_S, TYPING_LEASE_MIN_S),
        TYPING_LEASE_MAX_S,
      );
      const via =
        "identity" in caller && caller.identity.actor.via !== undefined
          ? { ...caller.identity.actor.via }
          : undefined;
      const view: TypingView = {
        thread: entry.meta.thread,
        channel: entry.meta.channel,
        actor: {
          id: who.actorId,
          kind: who.card.kind as TypingView["actor"]["kind"],
          handle: who.card.handle,
          name: who.card.name,
          avatar: who.card.avatar,
          ...(via !== undefined && { via }),
        },
        ...(input.status !== undefined && { status: input.status }),
      };
      startTyping(view, lease);
      return { targets: [] };
    },

    async listTyping(
      caller: Caller,
      query: Protocol["listTyping"]["input"],
      signal: AbortSignal,
    ): Promise<TypingPage> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const deadline = Date.now() + (query.wait ?? 0) * 1000;
      for (;;) {
        const now = snapshot();
        const typing =
          now.typing.length === 0
            ? []
            : now.typing.filter(
                (one) =>
                  who.access.readable(one.channel) &&
                  channelMatches(query.channel, one.channel),
              );
        const cursor = typingCursor(typing);
        const left = deadline - Date.now();
        if (cursor !== query.after || left <= 0 || signal.aborted) {
          return { typing, cursor };
        }
        await now.changed(left, signal);
      }
    },
  };

  return {
    routes: guardBdRoutes(routes),
    stop: () => {
      stopOnPost();
      stopOnRename();
      kept.clear();
      wake();
    },
  };
}
