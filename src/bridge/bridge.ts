import { BoardError, type Board, type RegisterInput } from "@vercel/board";
import {
  createBoundedLru,
  describe,
  emptyTally,
  localPeerMapCheck,
  lostCursor,
  permanent,
} from "./cache.ts";
import {
  classifyPreLock,
  createBridgeDelivery,
  type Lane,
  type Side,
} from "./delivery.ts";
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

  const { carry } = createBridgeDelivery({
    key,
    peerChannel,
    threadRoots,
    counterparts,
    receiptedThreads,
  });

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
        const pre = classifyPreLock(event, key);
        if (pre === "echo") {
          tally.echoes += 1;
          lastCompletedCursor = event.cursor;
          continue;
        }
        if (pre === "skip") {
          lastCompletedCursor = event.cursor;
          continue;
        }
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
