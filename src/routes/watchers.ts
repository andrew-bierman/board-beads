/**
 * The watchers routes: `watchers`, `register`, `matches`, `ack` — the pull
 * side of Board's watchers, matched backend-side over the journal consumer.
 *
 * How it works:
 *   - `register` replaces the principal's registration with compiled tails
 *     (each tail's filter flags are parsed here, backend-side, at register
 *     time, so a hostile tail is refused with its watcher named). At most 32
 *     watchers one registration holds. Wake-by-path always answers 501
 *     `no_wake_by_path` (discovery omits `wake_by_path`). Wake-by-url also
 *     answers 501 `no_wake_by_url` by default, or validates & dispatches
 *     bounded HTTPS webhook wake-ups when `beads({ wakeByUrl })` is enabled.
 *   - a consumer loop over the same journal the event feed reads (the
 *     transport's typed read, classified through the model's translator and
 *     loader) matches every live registration's compiled tails — and, for a
 *     registration with sync entries, the `@sync` watcher. Each match is
 *     leased at pull time for five minutes in persisted state (bd issues —
 *     a restart mid-lease keeps both the registration and the lease). One
 *     match per event per watcher. A restart starts at the head — what the
 *     previous process hadn't matched is dropped, as the watchers doc says —
 *     which is why this bundle runs its own loop instead of replaying the
 *     feed consumer's checkpoint from zero.
 *   - `matches` answers the caller's own runnable matches, one thread at a
 *     time and in order, long-polled up to `wait` seconds; 404
 *     `no_registration` without one.
 *   - `ack` clears a leased match by its lease token: done, `error` to retry
 *     later (given up after 5 tries), `skip` to drop. A spent or wrong lease
 *     is 409 `stale_lease`; an unknown or already-settled match is 404
 *     `no_match`.
 *   - a caller narrowed with `x-board-can` is refused all three writes and
 *     pulls with 403 `forbidden`: its principal's watchers are one
 *     registration, which its project runs.
 *
 * Export shape: `createWatcherRoutes({ store })` builds the route table
 * plus its lifecycle — the orchestrator spreads `routes` into the backend's
 * method table and calls `stop()` when the backend closes. The registration
 * and its matches persist through `src/state/persisted.ts`; nothing here is
 * memory-only.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  HttpError,
  type Caller,
  type MatchView,
  type ProtocolMethods,
} from "@vercel/board";
import {
  createPersistedStore,
  routeCallerOf,
  type PersistedStore,
  type RouteCaller,
} from "../state/persisted.ts";
import type { BoardStore } from "./threads.ts";
import { guardBdRoutes } from "./unavailable.ts";
import {
  asRegistration,
  badRequest,
  clampLimit,
  forbidden,
  MATCH_LEASE_MS,
  MATCH_TRIES_MAX,
  MATCHES_LIMIT_DEFAULT,
  MATCHES_LIMIT_MAX,
  MATCHES_WAIT_CAP_SECONDS,
  matchView,
  noMatch,
  parseRegisterInput,
  REGISTERED_WATCHERS_MAX,
  selectMatchesForPull,
  toPersistedRegistration,
  viewOf,
  type RegistrationData,
} from "./watchers/codec.ts";
import { createWatcherMatcher } from "./watchers/matcher.ts";
import {
  createWakeDispatcher,
  normalizeWakeByUrlOptions,
  type WakeByUrlOptions,
} from "./watchers/wake-url.ts";

export { MATCH_LEASE_MS, REGISTERED_WATCHERS_MAX };

/** The route table this group answers. */
export type WatcherRouteTable = Pick<
  ProtocolMethods,
  "watchers" | "register" | "matches" | "ack"
>;

export interface WatcherRouteDeps {
  store: BoardStore;
  /** Journal re-read cadence for the matcher (ms); tests may tighten it. */
  cadenceMs?: number;
  /** Opt-in webhook wake-up delivery for registrations with a `url`. */
  wakeByUrl?: boolean | WakeByUrlOptions;
}

export interface WatcherRoutes {
  /** Spread into the backend's method table. */
  routes: WatcherRouteTable;
  /** Resolves once the matcher's startup head probe has finished. */
  ready: () => Promise<void>;
  /** Detach from the poller; call when the backend closes. */
  stop: () => void;
}

export function createWatcherRoutes(deps: WatcherRouteDeps): WatcherRoutes {
  const store = deps.store;
  const state: PersistedStore = createPersistedStore(store);
  const resolvedWake = normalizeWakeByUrlOptions(deps.wakeByUrl);
  const wakeDispatcher =
    resolvedWake === null ? null : createWakeDispatcher(resolvedWake);
  const principalKeyOf = (who: RouteCaller): string => who.principalId;

  /**
   * Every live registration. Cached in memory between reads: this process
   * is the tracker's only writer (the README's single-writer contract) and
   * registrations change only through this bundle's own register, which
   * keeps the list current. The matcher reads this once per classified event — a
   * fresh bd read per event would put the match behind a serial backlog
   * exactly when the box is busiest.
   */
  let registrationCache: { data: RegistrationData }[] | null = null;
  let registrationOwners: Set<string> | null = null;
  /** Registrations written so far: a list read across one may lack it. */
  let registrationWrites = 0;

  const registrations = async (): Promise<{ data: RegistrationData }[]> => {
    for (;;) {
      if (registrationCache !== null) return registrationCache;
      const writes = registrationWrites;
      const out: { data: RegistrationData }[] = [];
      const owners = new Set<string>();
      for (const record of await state.list("registration")) {
        const data = asRegistration(record.data);
        if (data !== null) {
          out.push({ data });
          owners.add(data.owner);
        }
      }
      if (writes === registrationWrites) {
        registrationCache = out;
        registrationOwners = owners;
      }
    }
  };

  const hasOwnerRegistration = async (owner: string): Promise<boolean> => {
    if (registrationOwners !== null) return registrationOwners.has(owner);
    return (await registrations()).some((one) => one.data.owner === owner);
  };

  /** Put a registration that was just written in the list, in its owner's place. */
  const noteRegistration = (data: RegistrationData): void => {
    registrationWrites += 1;
    if (registrationCache === null) return;
    const at = registrationCache.findIndex(
      (one) => one.data.owner === data.owner,
    );
    registrationCache =
      at < 0
        ? [...registrationCache, { data }]
        : registrationCache.with(at, { data });
    registrationOwners?.add(data.owner);
  };

  const matcher = createWatcherMatcher({
    store,
    state,
    wakeDispatcher,
    cadenceMs: deps.cadenceMs,
    getRegistrations: registrations,
    peekRegistrations: () => registrationCache,
  });

  const routes: WatcherRouteTable = {
    /** Registrations: every one to a caller that manages everywhere, its own otherwise. */
    async watchers(caller: Caller) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const all = await registrations();
      const visible = who.access.everywhere("manage")
        ? all
        : all.filter((one) => one.data.owner === who.principalId);
      return { watchers: visible.map((one) => viewOf(one.data)) };
    },

    /**
     * Register: replaces the principal's registration. Wake-by-path always
     * answers 501 `no_wake_by_path` (discovery omits `wake_by_path`).
     * Wake-by-url answers 501 `no_wake_by_url` unless `wakeByUrl` is opted in.
     */
    async register(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      const body = input as {
        path?: unknown;
        url?: unknown;
        branch?: unknown;
        watch?: unknown;
        sync?: unknown;
      };
      if (typeof body.path === "string" && body.path.length > 0) {
        throw new HttpError(
          501,
          "no_wake_by_path",
          "this board wakes nothing by path: pull your matches instead",
        );
      }
      let wakeUrl: string | null = null;
      if (body.url !== undefined && body.url !== null) {
        if (typeof body.url !== "string") {
          throw badRequest("url must be a string", "invalid_wake_url");
        }
        if (body.url.length > 0) {
          if (wakeDispatcher === null) {
            throw new HttpError(
              501,
              "no_wake_by_url",
              "this board wakes nothing by url: pull your matches instead",
            );
          }
          wakeUrl = await wakeDispatcher.validateUrl(body.url);
        }
      }
      const { watch, compiled, compiledEntries, sync } = parseRegisterInput(
        who,
        body,
      );
      // The registration matches events from now on: make sure the matcher
      // is live, then take the journal's true head as the start — not this
      // process's chewed checkpoint, which may sit behind a backlog and
      // would otherwise re-match history the registration never asked for.
      await matcher.ensureStarted();
      const since = await matcher.trueHead();
      const hash = createHash("sha256")
        .update(JSON.stringify({ watch, sync }))
        .digest("hex")
        .slice(0, 32);
      const data: RegistrationData = {
        owner: who.principalId,
        watch,
        compiled,
        compiledEntries,
        sync,
        hash,
        since,
        sinceNum: Number(since),
        url: wakeUrl,
      };
      await state.put(
        "registration",
        principalKeyOf(who),
        toPersistedRegistration(data),
      );
      noteRegistration(data);
      return viewOf(data);
    },

    /**
     * Pull: the caller's runnable matches, one thread at a time and in
     * order, each leased five minutes; long-polled up to `wait` seconds.
     */
    async matches(caller, input, signal) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      if (!(await hasOwnerRegistration(who.principalId))) {
        throw new HttpError(
          404,
          "no_registration",
          "this token has no registration here",
        );
      }
      const limit = clampLimit(
        input.limit,
        MATCHES_LIMIT_DEFAULT,
        MATCHES_LIMIT_MAX,
      );
      const waitMs =
        Math.min(
          Math.max(Math.floor(input.wait ?? 0), 0),
          MATCHES_WAIT_CAP_SECONDS,
        ) * 1000;
      const deadline = Date.now() + waitMs;

      /**
       * The runnable matches: each watcher's oldest in each thread, unless a
       * pull still holds it. Chosen and leased in one gated section, so two
       * pulls never hand out the same one.
       */
      const pull = async (): Promise<MatchView[]> => {
        const token = randomUUID().replace(/-/g, "").slice(0, 32);
        const leased = await state.rewrite("match", (records) =>
          selectMatchesForPull(records, who, limit, token, Date.now()),
        );
        const picked: MatchView[] = [];
        for (let i = 0; i < leased.length; i += 1) {
          const record = leased[i]!;
          if (record.data.done === true) continue;
          const view = matchView(record.data);
          if (view !== null) picked.push(view);
        }
        return picked;
      };

      for (;;) {
        if (signal?.aborted) return { matches: [] };
        // Drive a matcher cycle before pulling so a post that just landed
        // matches immediately without waiting for a cadence sleep.
        await matcher.runCycle().catch(() => undefined);
        const picked = await pull();
        if (picked.length > 0) return { matches: picked };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { matches: [] };
        // A fresh match releases early; the cadence sleep is the fallback.
        await matcher.waitForWake(
          Math.min(matcher.cadenceMs, remaining),
          signal,
        );
      }
    },

    /** Settle one leased match: done, an error to retry, or a skip to drop. */
    async ack(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      if (who.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      await state
        .patch("match", input.id, (data) => {
          if (data.owner !== who.principalId) throw noMatch(input.id);
          if (data.done === true) throw noMatch(input.id);
          const until = typeof data.until === "number" ? data.until : 0;
          if (data.lease !== input.lease || until <= Date.now()) {
            throw new HttpError(
              409,
              "stale_lease",
              "that lease ran out, and the match was pulled again",
            );
          }
          if (input.skip === true)
            return { ...data, done: true, dropped: true, lease: "" };
          if (input.error !== undefined) {
            const attempt = typeof data.attempt === "number" ? data.attempt : 0;
            // Five tries and the match is given up on, as watch.failed is.
            if (attempt + 1 >= MATCH_TRIES_MAX)
              return { ...data, done: true, failed: true, lease: "" };
            return { ...data, lease: "", until: null, attempt: attempt + 1 };
          }
          return { ...data, done: true, lease: "" };
        })
        .catch((error: unknown) => {
          // Settled matches aren't kept, so one acked twice isn't there.
          if (error instanceof HttpError && error.code === "not_found") {
            throw noMatch(input.id);
          }
          throw error;
        });
      return { ok: true as const };
    },
  };

  // The matcher runs from bundle construction: a backend that never
  // registers still serves matches for registrations that persist from a
  // previous process, and its head is caught up by the time register reads it.
  void matcher.ensureStarted();

  return {
    routes: guardBdRoutes(routes),
    ready: matcher.ensureStarted,
    stop: () => {
      wakeDispatcher?.stop();
      matcher.stop();
    },
  };
}
