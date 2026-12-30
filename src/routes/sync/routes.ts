import { guardBdRoutes } from "../unavailable.ts";
import { createSyncContext } from "./helpers.ts";
import { createSyncImportHandler } from "./import.ts";
import { createSyncInboxHandlers } from "./inbox.ts";
import { createSyncReceiptHandlers } from "./receipts.ts";
import type { SyncRouteDeps, SyncRoutes, SyncRouteTable } from "./types.ts";

export function createSyncRoutes(deps: SyncRouteDeps): SyncRoutes {
  const ctx = createSyncContext(deps);
  const routes: SyncRouteTable = {
    ...createSyncImportHandler(ctx),
    ...createSyncReceiptHandlers(ctx),
    ...createSyncInboxHandlers(ctx),
  };
  return { routes: guardBdRoutes(routes) };
}
