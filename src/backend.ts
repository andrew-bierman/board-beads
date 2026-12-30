/**
 * The backend registry: wires the landed route groups onto one `Backend`,
 * and answers every group that hasn't landed with its family's 501 code
 * from the declared table below — the single place "not kept here" is
 * written down. Route groups land by assignment: when a group's unit
 * completes, its factory spreads into the registry and its family leaves
 * the table.
 *
 * Access: the board's grants live in bd (`src/routes/grants.ts`), starting
 * with the three every Board board starts with — every person, everything;
 * every project on the team and every app, the everyday permissions — and
 * board() checks each request against them. Per-channel narrowing still
 * applies: the routes honor each caller's access, and `as(profile, { can })`
 * narrows agents on top of it.
 */
import {
  HttpError,
  type Backend,
  type BoardBinding,
  type Method,
  type ProtocolMethods,
} from "@vercel/board";
import { createReconciler } from "./events/reconciler.ts";
import { createEventRoutes } from "./routes/events.ts";
import { createGrantRoutes } from "./routes/grants.ts";
import {
  createFileRoutes,
  defaultAttachmentsDir,
  fsBlobStore,
  memoryBlobStore,
  type BlobStore,
} from "./routes/files.ts";
import { createInboxRoutes } from "./routes/inbox.ts";
import { createScheduleRoutes } from "./routes/schedules.ts";
import { createSchemaRoutes } from "./routes/schemas.ts";
import { createSyncRoutes } from "./routes/sync.ts";
import { createTaskRoutes } from "./routes/tasks.ts";
import { createTypingRoutes } from "./routes/typing.ts";
import { createWatcherRoutes } from "./routes/watchers.ts";
import type { WakeByUrlOptions } from "./routes/watchers/wake-url.ts";
import {
  createBoardStore,
  threadsRoutes,
  type BoardStoreOptions,
} from "./routes/threads.ts";

export interface BeadsBackendOptions extends BoardStoreOptions {
  /** Label and metadata namespace override, for several boards over one tracker. */
  labels?: { namespace?: string };
  /**
   * Who writes the tracker while the board runs. `"single"` (the default):
   * this backend alone, so the event feed is the events journal. `"reconcile"`:
   * others may too — direct `bd`/`br` commands, other tools, `git pull` — and
   * the backend looks for their changes every `reconcileMs` (default 5s) and
   * carries them into the feed (see src/events/reconciler.ts).
   */
  writers?: "single" | "reconcile";
  /** How often reconcile mode looks for changes made around the backend, in ms. */
  reconcileMs?: number;
  /**
   * Where attachments' bytes live: Board's blob-store shape. Defaults to the
   * filesystem under `<dir>/.board-beads/attachments`, which ignores itself
   * for git.
   */
  blob?: BlobStore;
  /**
   * Opt-in webhook wake-up delivery (`POST <url>/wake`) for watcher
   * registrations that supply a `url`. Omitted (or `false`) preserves the
   * default 501 `no_wake_by_url` response; `wake_by_path` always stays 501.
   */
  wakeByUrl?: boolean | WakeByUrlOptions;
}

/**
 * The protocol families this build keeps none of, per the plan's declared
 * 501 set. Route groups leave this table inert as their units land: a landed
 * method is skipped here (the `except` set), so an entry only answers for
 * methods its family hasn't landed — today that is every family but tasks
 * and schemas, which are wired whole. Conformance counts a 501 there as a
 * failure, not a skip, for `events`, `watchers`, and `sync`.
 */
const REFUSED: readonly {
  code: string;
  message: string;
  methods: readonly Method[];
}[] = [
  {
    code: "no_tasks",
    message: "this board keeps no tasks",
    methods: [
      "tasks",
      "createTask",
      "createTasks",
      "createdTasks",
      "claimReadyTask",
      "claimTask",
      "renewTask",
      "releaseTask",
      "completeTask",
      "failTask",
      "blockTask",
      "unblockTask",
      "reopenTask",
      "assignTask",
      "setTaskNeeds",
      "cancelTask",
    ],
  },
  {
    code: "no_managed_sync",
    message:
      "this board runs no syncs of its own: Vercel's board does, and a board kept here syncs what board({ sync }) names",
    methods: ["createSync", "syncs", "removeSync"],
  },
];

/** 501 refusers for every method in the declared families, minus landed ones. */
function notKept(except: ReadonlySet<string>): ProtocolMethods {
  const out: Record<string, (...args: never[]) => Promise<unknown>> = {};
  for (const family of REFUSED) {
    for (const name of family.methods) {
      if (except.has(name)) continue;
      out[name] = async () => {
        throw new HttpError(501, family.code, family.message);
      };
    }
  }
  // The table is written against Board's own routing list; conformance is the
  // completeness check, so a single construction point with a cast is honest here.
  return out as ProtocolMethods;
}

export interface BeadsBackend extends Backend {
  /**
   * Stop everything the backend does on its own: the schedule sender, matcher,
   * reconciler, lease timers and heartbeats, and the poller. It also writes the
   * inbox news still held in memory to the tracker, so await it before the
   * process exits. Safe to call twice.
   */
  close(): Promise<void>;
}

export function beads(options: BeadsBackendOptions): BeadsBackend {
  const store = createBoardStore({
    dir: options.dir,
    bdPath: options.bdPath,
    brPath: options.brPath,
    engine: options.engine,
    server: options.server,
    systemActor: options.systemActor,
    namespace: options.labels?.namespace,
    timeoutMs: options.timeoutMs,
  });
  // The event feed: the long-poll over the journal, with the consumer that
  // keeps the backend's own seq checkpoint (its `head` is what a read with
  // no `after` continues from). `holdMs` is how long a bare create may wait
  // for its metadata write to land before the feed settles it as
  // not-a-message: this deployment's bd invocations run seconds apiece
  // under load, well past the 2s default, so a post's metadata write would
  // otherwise land after its create row was given up on and the posted
  // event would never fire.
  const events = createEventRoutes({
    transport: store.transport,
    codec: store.codec,
    labels: store.labels,
    authorFor: (slug) => store.authorForSlug(slug),
    actorCards: () => store.actorCards(),
    holdMs: 10_000,
  });
  // Files: bytes in the blob store, which message carries which in bd.
  const defaultBlob =
    options.dir !== undefined && options.dir !== ""
      ? fsBlobStore(defaultAttachmentsDir(options.dir))
      : memoryBlobStore();
  const files = createFileRoutes({
    store,
    blob: options.blob ?? defaultBlob,
  });
  // Schedules: one bd issue each, sent by an in-process timer as their creator.
  const schedules = createScheduleRoutes({
    store,
    attachments: files.attachments,
  });
  const watchers = createWatcherRoutes({
    store,
    wakeByUrl: options.wakeByUrl,
  });
  const sync = createSyncRoutes({ store, attachments: files.attachments });
  // The schema registry: the definitions board() holds blocks against.
  const schemas = createSchemaRoutes({ store });
  // Actor inboxes and follows: persisted in beads, fed by posts and task news.
  const inbox = createInboxRoutes({ store });
  // The task surface: claims, leases, and the batch, with the feed's poller
  // as the waiting claim scans' wake source (any journaled write moves its
  // head; the scans' own safety re-poll bounds out-of-band writers).
  let stopTasks = (): void => undefined;
  const tasks = createTaskRoutes({
    store,
    poller: events.poller,
    onTaskNews: inbox.onTaskNews,
    attachments: files.attachments,
    registerStop: (stop) => {
      stopTasks = stop;
    },
  });
  const typing = createTypingRoutes({ store });
  // Reconcile mode: changes made around the backend, carried into the feed.
  const reconciler =
    options.writers === "reconcile"
      ? createReconciler({
          run: (args, actor) => store.run(args, actor),
          read: (args) =>
            store.transport.run(args, { omitEnv: ["BD_EVENTS_JOURNAL"] }),
          codec: store.codec,
          poller: events.poller,
          systemActor: store.systemActor,
          intervalMs: options.reconcileMs,
        })
      : null;
  // The grants: board()'s trust, the grant routes, and a rename's grant lines.
  const grants = createGrantRoutes({ store });
  const routes = {
    ...threadsRoutes(store, {
      renameGrants: grants.renameGrants,
      attachments: files.attachments,
    }),
    events: events.events,
    ...watchers.routes,
    ...sync.routes,
    ...tasks,
    ...schemas.routes,
    ...typing.routes,
    ...inbox.routes,
    ...grants.routes,
    ...files.routes,
    ...schedules.routes,
  };
  const landed = new Set(Object.keys(routes));
  const backend: BeadsBackend = {
    keeps: true,
    routes: [],
    ...notKept(landed),
    ...routes,
    // The grants as stored: board() checks every request against them.
    trust: grants.trust,
    bind(binding: BoardBinding) {
      // No I/O here per the Backend contract — the first route call initializes.
      store.bind(binding);
      // The backend's lifecycle begins at bind: start the journal consumer.
      // Its timer is unref'd, so it never holds the process open; the
      // long-poll answers `poller.status === "stopped"` as an empty feed.
      events.poller.start();
      reconciler?.start();
      // The schedule sender: an unref'd timer whose first pass reloads the
      // pending schedules from the tracker and sends whatever fell due.
      schedules.start();
    },
    async close() {
      // The timers first: the flush below takes tracker calls, and nothing
      // may fire while it runs.
      schedules.stop();
      watchers.stop();
      reconciler?.stop();
      stopTasks();
      typing.stop();
      // A tracker that refuses the write must not keep the rest running.
      await inbox.flush().catch(() => undefined);
      inbox.stop();
      await events.poller.stop();
    },
  };
  return backend;
}
