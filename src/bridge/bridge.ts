import {
  BoardError,
  type Board,
  type ActorView,
  type BoardEventView,
  type MessageView,
  type RegisterInput,
} from "@vercel/board";
import { RESERVED_LABEL_PREFIX } from "../model/labels.ts";
import { ATTACHMENTS_PER_MESSAGE_MAX } from "../routes/files.ts";
import { memoryState, type BridgeState } from "./state.ts";

/**
 * A two-way bridge between two boards: the local one (usually a `beads()`
 * board over a `.beads/` tracker) and a remote one (any board at a URL).
 *
 * It speaks the same sync records a platform sync does, with each board
 * playing the other's platform under one sync key. A post is imported as a
 * platform message with its origin and an idempotency ID; the board that took
 * it says where it came from (`from`), and the bridge never carries a message
 * back to the board it came from. Receipts on the sending side record the
 * copy. Boards stay unaware of beads: the bridge only calls the protocol.
 */

export type BridgeSide = "local" | "remote";

export interface BridgeOptions {
  /** A handle on the local board. */
  local: Board;
  /** A handle on the remote board. */
  remote: Board;
  /**
   * The channels to sync, as a list (each keeps its path on both boards) or a
   * map from the local path to the remote one.
   */
  channels: readonly string[] | Readonly<Record<string, string>>;
  /** The sync key both boards know the bridge by. Default `bridge`. */
  key?: string;
  /** Where cursors live between passes. Default: in memory. */
  state?: BridgeState;
  /**
   * Where a first pass starts: `start` carries each channel's whole history,
   * `now` only what happens from here. Default `start`.
   */
  since?: "start" | "now";
  /** How long `run` holds each feed open for news, in seconds. Default 20. */
  waitSeconds?: number;
  /** Told what the bridge does, one line each. */
  log?: (line: string) => void;
}

/** What one direction did in a pass. */
export interface Tally {
  /** Messages and changes carried across. */
  delivered: number;
  /** Events the other board's bridge wrote, left alone. */
  echoes: number;
  /** Changes the other board already had. */
  duplicates: number;
  /** Edits the other board's later edit won over. */
  superseded: number;
  /** Events the bridge couldn't carry, and why. */
  failures: BridgeFailure[];
}

export interface BridgeFailure {
  channel: string;
  event: string;
  type: string;
  error: string;
}

export interface BridgeReport {
  toRemote: Tally;
  toLocal: Tally;
}

export interface Bridge {
  /** Registers the sync key on both boards. `once` and `run` do it first. */
  ready(): Promise<void>;
  /** Carries everything each board has written since the last pass, then stops. */
  once(): Promise<BridgeReport>;
  /** Keeps both boards in step until the signal aborts. */
  run(signal: AbortSignal): Promise<void>;
}

const PLATFORM = "board";
const SYNC_CACHE_MAX = 4_096;

type Delivery = "delivered" | "duplicate" | "superseded";

interface Side {
  name: BridgeSide;
  board: Board;
}

interface Lane {
  from: Side;
  to: Side;
  /** The channel on the sending board. */
  channel: string;
  cursorKey: string;
}

interface BoundedLru<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  delete(key: string): void;
}

function createBoundedLru<V>(maxSize = SYNC_CACHE_MAX): BoundedLru<V> {
  const map = new Map<string, V>();
  return {
    get(key) {
      const val = map.get(key);
      if (val !== undefined) {
        map.delete(key);
        map.set(key, val);
      }
      return val;
    },
    set(key, value) {
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= maxSize) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, value);
    },
    delete(key) {
      map.delete(key);
    },
  };
}

/** A problem with one event that retrying can't fix. */
class Unbridgeable extends Error {}

const emptyTally = (): Tally => ({
  delivered: 0,
  echoes: 0,
  duplicates: 0,
  superseded: 0,
  failures: [],
});

/** Whether retrying can't help: the event is skipped and the cursor moves past it. */
function permanent(error: unknown): boolean {
  if (error instanceof Unbridgeable) return true;
  if (!(error instanceof BoardError)) return false;
  // A board that keeps no such thing won't start to.
  if (error.status === 501) return true;
  return (
    error.status >= 400 &&
    error.status < 500 &&
    // An expired token says nothing about the event: skipping would lose it.
    error.status !== 401 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/** Whether a board refused a feed cursor: from another tracker, or pruned away. */
function lostCursor(error: unknown): boolean {
  return (
    error instanceof BoardError &&
    (error.code === "invalid_cursor" || error.code === "cursor_expired")
  );
}

function describe(error: unknown): string {
  if (error instanceof BoardError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function bridge(options: BridgeOptions): Bridge {
  const key = options.key ?? "bridge";
  const state = options.state ?? memoryState();
  const since = options.since ?? "start";
  const waitSeconds = options.waitSeconds ?? 20;
  const say = options.log ?? (() => {});
  const local: Side = { name: "local", board: options.local };
  const remote: Side = { name: "remote", board: options.remote };

  // Bounded session caches for immutable cross-board thread roots, message
  // counterparts, and already-attached thread receipt targets.
  const threadRoots = createBoundedLru<string>();
  const counterparts = createBoundedLru<{ message: string; thread: string }>();
  const receiptedThreads = createBoundedLru<true>();
  const laneCursors = new Map<string, string>();
  const persistedCursors = new Map<string, string>();

  const pairs: { local: string; remote: string }[] = Array.isArray(
    options.channels,
  )
    ? (options.channels as readonly string[]).map((path) => ({
        local: path,
        remote: path,
      }))
    : Object.entries(options.channels as Readonly<Record<string, string>>).map(
        ([from, to]) => ({ local: from, remote: to }),
      );
  if (pairs.length === 0) throw new Error("bridge: no channels to sync");
  // A path named twice on one side would share a cursor and a peer between
  // two pairs: events would be carried to the wrong channel, or twice.
  localPeerMapCheck(pairs);

  const localToRemote = new Map<string, string>();
  const remoteToLocal = new Map<string, string>();
  for (const pair of pairs) {
    localToRemote.set(pair.local, pair.remote);
    remoteToLocal.set(pair.remote, pair.local);
  }

  const lanes: Lane[] = pairs.flatMap((pair) => [
    {
      from: local,
      to: remote,
      channel: pair.local,
      cursorKey: `${key}|local>remote|${pair.local}`,
    },
    {
      from: remote,
      to: local,
      channel: pair.remote,
      cursorKey: `${key}|remote>local|${pair.remote}`,
    },
  ]);

  const peerChannel = (from: Side, channel: string): string | null =>
    (from.name === "local" ? localToRemote : remoteToLocal).get(channel) ??
    null;

  // ---- ids ----------------------------------------------------------------

  /** A thread as the other board names it: by its root, under the sender's name. */
  const threadId = (from: Side, root: string): string =>
    `${key}:${from.name}:${root}`;

  /** A platform user of the bridge's key, standing for whoever wrote on the other board. */
  const authorOf = (
    id: string | undefined,
    actor: ActorView | null | undefined,
  ) => ({
    id: `${key}:user:${id ?? "unknown"}`,
    handle: actor?.handle ?? "unknown",
    name: actor?.name ?? actor?.handle ?? "unknown",
    avatar: actor?.avatar ?? null,
    isBot:
      actor === null || actor === undefined ? true : actor.kind !== "person",
  });

  // ---- reads --------------------------------------------------------------

  /** One message by its ID, from the thread around it. */
  async function readMessage(
    board: Board,
    id: string,
  ): Promise<MessageView | null> {
    try {
      const view = await board.thread(id);
      if (view.message.id === id) return view.message;
      return view.replies.find((reply) => reply.id === id) ?? null;
    } catch (error) {
      if (error instanceof BoardError && error.status === 404) return null;
      throw error;
    }
  }

  /** The message on `to` that stands for `message` on `from`, if there is one. */
  async function counterpart(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<{ message: string; thread: string } | null> {
    const cacheKey = `${from.name}:${message.id}`;
    const cached = counterparts.get(cacheKey);
    if (cached !== undefined) return cached;
    const found = await to.board.syncFind({
      thread: threadId(from, message.re ?? message.id),
      message: message.id,
    });
    if (found.message === null || found.thread === null) return null;
    const resolved = { message: found.message, thread: found.thread };
    counterparts.set(cacheKey, resolved);
    return resolved;
  }

  async function resolveCopyRoot(
    to: Side,
    from: Side,
    root: string,
    knownBoardThread?: string,
  ): Promise<string | null> {
    const rootCacheKey = `${from.name}:${root}`;
    const cachedRoot = threadRoots.get(rootCacheKey);
    if (cachedRoot !== undefined) return cachedRoot;

    let boardThread = knownBoardThread ?? null;
    if (boardThread === null) {
      const found = await to.board.syncFind({ thread: threadId(from, root) });
      boardThread = found.thread;
    }
    if (boardThread === null) return null;

    const copyRoot = (await to.board.syncThread(boardThread)).root;
    threadRoots.set(rootCacheKey, copyRoot);
    return copyRoot;
  }

  // ---- registration -------------------------------------------------------

  async function register(side: Side): Promise<void> {
    const [me, watchers] = await Promise.all([
      side.board.me(),
      side.board.watchers(),
    ]);
    const mine = watchers.find((one) => one.owner === me.principal);
    if (
      mine?.sync.some((one) => one.key === key && one.platform === PLATFORM)
    ) {
      return;
    }
    // A registration replaces the caller's whole one, so what it already has stays.
    const watch = mine?.watch ?? {};
    const sync = [
      ...(mine?.sync.filter((one) => one.key !== key) ?? []),
      { key, platform: PLATFORM },
    ];
    let input: RegisterInput;
    if (mine?.path !== undefined) {
      input = {
        watch,
        sync,
        path: mine.path,
        ...(mine.branch !== undefined ? { branch: mine.branch } : {}),
      };
    } else if (mine !== undefined && mine.url !== null) {
      input = { watch, sync, url: mine.url };
    } else {
      input = { watch, sync };
    }
    try {
      await side.board.register(input);
    } catch (error) {
      if (error instanceof BoardError && error.status === 403) {
        throw new Error(
          `The ${side.name} board refused to register the sync key "${key}" (${describe(error)}). ` +
            "The bridge needs `sync` on its channels and a board that lets its caller register: " +
            "use a token for a board you run, not a deployment-only one.",
        );
      }
      throw error;
    }
    say(`registered sync key "${key}" on the ${side.name} board`);
  }

  let readying: Promise<void> | null = null;
  const ready = (): Promise<void> =>
    (readying ??= Promise.all([register(local), register(remote)]).then(
      () => undefined,
      (error: unknown) => {
        readying = null;
        throw error;
      },
    ));

  // ---- one event ----------------------------------------------------------

  /** Files a message carries, copied in parallel; what can't go becomes a note. */
  async function carryFiles(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<{ ids: string[]; notes: string[] }> {
    const slice = message.attachments.slice(0, ATTACHMENTS_PER_MESSAGE_MAX);
    const results =
      slice.length === 0
        ? []
        : await Promise.all(
            slice.map(async (file): Promise<{ id?: string; note?: string }> => {
              try {
                const response = await from.board.download(file.id);
                const data = new Uint8Array(await response.arrayBuffer());
                const stored = await to.board.upload({
                  data,
                  name: file.name,
                  type: file.type,
                });
                return { id: stored.id };
              } catch (error) {
                // A board that's briefly away gets the whole message again, file and all.
                if (!permanent(error)) throw error;
                return { note: `[file: ${file.name}]` };
              }
            }),
          );

    const ids: string[] = [];
    const notes: string[] = [];
    for (const res of results) {
      if (res.id !== undefined) ids.push(res.id);
      if (res.note !== undefined) notes.push(res.note);
    }
    for (const file of message.attachments.slice(ATTACHMENTS_PER_MESSAGE_MAX)) {
      notes.push(`[file: ${file.name}]`);
    }
    return { ids, notes };
  }

  /** Records the copy on the sending board, where `vb sync` shows it. Safe to repeat. */
  async function receipt(
    from: Side,
    to: Side,
    message: MessageView,
    copy: string,
    copyRoot: string,
    isFreshImport = false,
  ): Promise<void> {
    const root = message.re ?? message.id;
    const target = threadId(to, copyRoot);
    const threadTargetKey = `${from.name}:${root}|${target}`;
    if (!receiptedThreads.get(threadTargetKey)) {
      await from.board.syncReceipt({
        kind: "thread",
        message: message.id,
        target,
        targetKind: "thread",
        cause: "request",
      });
      receiptedThreads.set(threadTargetKey, true);
    }
    let needMessageReceipt = isFreshImport;
    if (!needMessageReceipt) {
      const copies = await from.board.syncCopies([message.id]);
      needMessageReceipt = copies[message.id]?.[target] === undefined;
    }
    if (needMessageReceipt) {
      await from.board.syncReceipt({
        kind: "message",
        message: message.id,
        target,
        external: { thread: target, message: copy },
      });
    }
    threadRoots.set(`${from.name}:${root}`, copyRoot);
    threadRoots.set(`${to.name}:${copyRoot}`, root);
    counterparts.set(`${from.name}:${message.id}`, {
      message: copy,
      thread: copyRoot,
    });
    counterparts.set(`${to.name}:${copy}`, {
      message: message.id,
      thread: root,
    });
  }

  async function deliverPost(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<Delivery> {
    const root = message.re ?? message.id;
    const thread = threadId(from, root);

    const known = await counterpart(from, to, message);
    if (known !== null) {
      const copyRoot =
        (await resolveCopyRoot(to, from, root, known.thread)) ?? known.thread;
      await receipt(from, to, message, known.message, copyRoot, false);
      return "duplicate";
    }

    const channel = peerChannel(from, message.channel);
    if (channel === null) {
      throw new Unbridgeable(`${message.channel} isn't a bridged channel`);
    }

    let re: string | undefined;
    if (message.re !== null) {
      let resolvedRoot = await resolveCopyRoot(to, from, root);
      if (resolvedRoot === null) {
        // A reply whose root never crossed (the bridge began after it): carry the root first.
        const rootMessage = await readMessage(from.board, message.re);
        if (rootMessage === null || rootMessage.deleted) {
          throw new Unbridgeable(`the thread's root ${message.re} is gone`);
        }
        await deliverPost(from, to, rootMessage);
        resolvedRoot = await resolveCopyRoot(to, from, root);
        if (resolvedRoot === null) {
          throw new Unbridgeable(`the thread's root ${message.re} didn't land`);
        }
      }
      re = resolvedRoot;
    }

    const { ids, notes } = await carryFiles(from, to, message);
    const text = [message.text, ...notes].filter(Boolean).join("\n");
    const labels = Object.fromEntries(
      Object.entries(message.labels).filter(
        ([name]) => !name.startsWith(RESERVED_LABEL_PREFIX),
      ),
    );
    const imported = await to.board.syncImport({
      op: "post",
      from: key,
      author: authorOf(message.by.actor, message.author),
      ...(re === undefined ? { channel } : { re }),
      text: text === "" && ids.length === 0 ? "(empty)" : text,
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
      ...(ids.length > 0 ? { attachments: ids } : {}),
      origin: {
        channel: `${key}:${from.name}`,
        thread,
        subthread: null,
        message: message.id,
        context: null,
      },
      id: `${key}:${from.name}:${message.id}`,
    });
    if (imported.message === null) {
      throw new Unbridgeable(
        `the ${to.name} board kept the post off: ${(imported.dropped ?? []).join("; ") || "no reason given"}`,
      );
    }
    const copyRoot = re ?? imported.message;
    threadRoots.set(`${from.name}:${root}`, copyRoot);
    counterparts.set(`${from.name}:${message.id}`, {
      message: imported.message,
      thread: copyRoot,
    });
    await receipt(from, to, message, imported.message, copyRoot, true);
    return "delivered";
  }

  function carried(
    from: Side,
    message: MessageView,
    actor: BoardEventView["actor"],
  ) {
    return {
      from: key,
      author: authorOf(actor?.id, actor),
      origin: {
        thread: threadId(from, message.re ?? message.id),
        message: message.id,
      },
    };
  }

  async function deliverEdit(
    from: Side,
    to: Side,
    message: MessageView,
    editedAt: string,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    const current = await readMessage(to.board, twin.message);
    if (current === null || current.deleted) return "duplicate";
    if (current.text === message.text) return "duplicate";
    // Concurrent edits settle on the later one; a tie goes to the remote board.
    if (current.editedAt !== null) {
      const theirs = Date.parse(current.editedAt);
      const ours = Date.parse(editedAt);
      if (from.name === "local" ? theirs >= ours : theirs > ours) {
        return "superseded";
      }
    }
    await to.board.syncImport({
      op: "edit",
      ...carried(from, message, actor),
      text: message.text,
    });
    return "delivered";
  }

  async function deliverDelete(
    from: Side,
    to: Side,
    message: MessageView,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    const current = await readMessage(to.board, twin.message);
    if (current === null || current.deleted) {
      counterparts.delete(`${from.name}:${message.id}`);
      counterparts.delete(`${to.name}:${twin.message}`);
      return "duplicate";
    }
    await to.board.syncImport({
      op: "delete",
      ...carried(from, message, actor),
    });
    counterparts.delete(`${from.name}:${message.id}`);
    counterparts.delete(`${to.name}:${twin.message}`);
    return "delivered";
  }

  async function deliverReaction(
    from: Side,
    to: Side,
    message: MessageView,
    emoji: string,
    removed: boolean,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    await to.board.syncImport({
      op: "react",
      ...carried(from, message, actor),
      emoji,
      ...(removed ? { remove: true } : {}),
    });
    return "delivered";
  }

  /** What an event does on the other board, or null when it isn't the bridge's to carry. */
  async function carry(
    lane: Lane,
    event: BoardEventView,
  ): Promise<Delivery | "echo" | null> {
    const { from, to } = lane;
    switch (event.type) {
      case "message.posted": {
        // What the bridge imported comes back as an event of its own key: leave it.
        if (event.payload.from === key) return "echo";
        if (event.payload.noSync || event.message === undefined) return null;
        if (event.message.deleted) return null;
        return deliverPost(from, to, event.message);
      }
      case "message.edited": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverEdit(
          from,
          to,
          event.message,
          event.createdAt,
          event.actor,
        );
      }
      case "message.deleted": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverDelete(from, to, event.message, event.actor);
      }
      case "reaction.added":
      case "reaction.removed": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverReaction(
          from,
          to,
          event.message,
          event.payload.emoji,
          event.type === "reaction.removed",
          event.actor,
        );
      }
      default:
        return null;
    }
  }

  // ---- passes -------------------------------------------------------------

  // One event at a time across every lane, so two feeds never race on a message.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = turn.then(work, work);
    turn = next.catch(() => undefined);
    return next;
  };

  async function persistCursor(
    cursorKey: string,
    cursor: string,
  ): Promise<void> {
    if (persistedCursors.get(cursorKey) === cursor) {
      laneCursors.set(cursorKey, cursor);
      return;
    }
    await state.set(cursorKey, cursor);
    persistedCursors.set(cursorKey, cursor);
    laneCursors.set(cursorKey, cursor);
  }

  async function startOf(lane: Lane): Promise<string> {
    const cached = laneCursors.get(lane.cursorKey);
    if (cached !== undefined) return cached;
    const saved = await state.get(lane.cursorKey);
    if (saved !== null) {
      persistedCursors.set(lane.cursorKey, saved);
      laneCursors.set(lane.cursorKey, saved);
      return saved;
    }
    if (since === "start") {
      laneCursors.set(lane.cursorKey, "0");
      return "0";
    }
    const now = (await lane.from.board.poll({ channel: lane.channel, wait: 0 }))
      .cursor;
    // Kept at once: if the read after it fails, the retry must start from this
    // moment, not from a later "now" that skips what was written in between.
    await persistCursor(lane.cursorKey, now);
    return now;
  }

  /**
   * One read of a lane's feed after `after`. A cursor the board refuses would
   * be refused forever, so the lane starts over as a first pass would; where
   * even the start is gone (a pruned journal), it goes on from the feed's end.
   */
  async function readFeed(
    lane: Lane,
    after: string,
    wait: number,
    signal?: AbortSignal,
  ) {
    const { channel, from, to } = lane;
    try {
      return await from.board.poll({ channel, after, wait }, signal);
    } catch (error) {
      if (!lostCursor(error)) throw error;
      const replay = since === "start" && after !== "0";
      say(
        `${from.name}>${to.name} ${channel}: the board refused cursor ${after} (${describe(error)}); ` +
          (replay
            ? "reading its feed again from the start"
            : "events before now are skipped"),
      );
      if (replay) return readFeed(lane, "0", wait, signal);
      return from.board.poll({ channel, wait: 0 }, signal);
    }
  }

  /** One read of a lane's feed, applied in order. Answers how many events it held. */
  async function pump(
    lane: Lane,
    tally: Tally,
    wait: number,
    signal?: AbortSignal,
  ): Promise<number> {
    const after = await startOf(lane);
    const page = await readFeed(lane, after, wait, signal);
    let lastCompletedCursor: string | null = null;
    try {
      for (const event of page.events) {
        await inTurn(async () => {
          try {
            const done = await carry(lane, event);
            if (done === "echo") tally.echoes += 1;
            else if (done === "delivered") tally.delivered += 1;
            else if (done === "duplicate") tally.duplicates += 1;
            else if (done === "superseded") tally.superseded += 1;
            if (done === "delivered") {
              say(
                `${lane.from.name}>${lane.to.name} ${lane.channel} ${event.type} ${event.message?.id ?? ""}`.trim(),
              );
            }
          } catch (error) {
            if (!permanent(error)) throw error;
            tally.failures.push({
              channel: lane.channel,
              event: event.cursor,
              type: event.type,
              error: describe(error),
            });
            say(
              `${lane.from.name}>${lane.to.name} ${lane.channel} ${event.type} skipped: ${describe(error)}`,
            );
          }
        });
        lastCompletedCursor = event.cursor;
      }
    } catch (error) {
      if (lastCompletedCursor !== null) {
        await persistCursor(lane.cursorKey, lastCompletedCursor).catch(
          () => undefined,
        );
      }
      throw error;
    }
    await persistCursor(lane.cursorKey, page.cursor);
    return page.events.length;
  }

  async function once(): Promise<BridgeReport> {
    await ready();
    const report: BridgeReport = {
      toRemote: emptyTally(),
      toLocal: emptyTally(),
    };
    for (const lane of lanes) {
      const tally = lane.from === local ? report.toRemote : report.toLocal;
      while ((await pump(lane, tally, 0)) > 0) {
        // The feed holds more until a read comes back empty.
      }
    }
    return report;
  }

  async function run(signal: AbortSignal): Promise<void> {
    await ready();
    /** Sleeps `ms`, or until the run is stopped. */
    const pause = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    const loop = async (lane: Lane): Promise<void> => {
      let backoff = 1_000;
      while (!signal.aborted) {
        try {
          const held = await pump(lane, emptyTally(), waitSeconds, signal);
          backoff = 1_000;
          // With no wait a read answers at once: an empty one must not be
          // repeated flat out.
          if (held === 0 && waitSeconds === 0) await pause(1_000);
        } catch (error) {
          if (signal.aborted) return;
          say(
            `${lane.from.name}>${lane.to.name} ${lane.channel}: ${describe(error)}; retrying in ${backoff / 1000}s`,
          );
          await pause(backoff);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    };
    await Promise.all(lanes.map(loop));
  }

  return { ready, once, run };
}

function localPeerMapCheck(
  pairs: readonly { local: string; remote: string }[],
) {
  for (const side of ["local", "remote"] as const) {
    const seen = new Set<string>();
    for (const pair of pairs) {
      const path = pair[side];
      if (seen.has(path)) {
        throw new Error(
          `bridge: the ${side} channel "${path}" is mapped more than once`,
        );
      }
      seen.add(path);
    }
  }
}
