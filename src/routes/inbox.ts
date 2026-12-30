/**
 * Actor inboxes and follows: `inboxItems`, `inboxEvents`, `addInboxItem`,
 * `removeInboxItem`, `markInboxItem`, `snoozeInboxItem`, `follow`, `unfollow`,
 * `follows`.
 *
 * State persists in beads via `PersistedStore` (`reader_inbox` and
 * `reader_follows` state documents, keyed by reader actor ID) with an
 * in-memory cache and per-reader wakeups so long-polling `inboxEvents` wakes
 * immediately on arrivals, mutations, and snooze expiries without polling bd.
 */
export type {
  InboxRouteDeps,
  InboxRoutes,
  InboxRouteTable,
} from "./inbox/types.ts";
export { createInboxRoutes } from "./inbox/routes.ts";
