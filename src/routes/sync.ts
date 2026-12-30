/**
 * The sync-record routes: `syncImport`, `syncReceipt`, `syncThread`,
 * `syncFind`, `syncCopies`, `inboxPush`, `inboxNext`, `inboxAck`, `inbox`,
 * `typing`, `readSource`, `joinSource`, `synced`, `linked` — the records a
 * board's sync keeps through its backend, platform-less.
 */
export { INBOX_EVENT_ID_MAX } from "./sync/types.ts";
export type {
  SyncRouteDeps,
  SyncRoutes,
  SyncRouteTable,
} from "./sync/types.ts";
export { createSyncRoutes } from "./sync/routes.ts";
