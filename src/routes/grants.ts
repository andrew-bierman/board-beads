/**
 * The grants routes: `grants`, `createGrant`, `createGrants`, `updateGrant`,
 * `explain`, `revokeGrant` — who the board lets in, and what they may do
 * where — plus the `trust` board() checks every request against, and the
 * grants' half of a channel rename.
 */
export type {
  GrantRouteDeps,
  GrantRoutes,
  GrantRouteTable,
  RenameGrants,
  StoredGrant,
} from "./grants/types.ts";
export { createGrantRoutes } from "./grants/routes.ts";
