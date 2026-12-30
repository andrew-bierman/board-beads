import type { Backend, Caller, Protocol, ProtocolMethods } from "@vercel/board";
import type { Access, Known } from "@vercel/board/access";
import type { BoardStore } from "../threads.ts";

export type Trust = NonNullable<Backend["trust"]>;
/** A grant as board() reads it from `trust.grants()`. */
export type StoredGrant = Awaited<ReturnType<Trust["grants"]>>[number];
export type GrantPrincipal = StoredGrant["principals"][number];
export type WrittenCan = StoredGrant["can"];
export type PrincipalInput =
  Protocol["createGrant"]["input"]["principals"][number];
export type CanInput = Protocol["createGrant"]["input"]["can"];
export type ExplainInput = Protocol["explain"]["input"];

export type GrantRouteTable = Pick<
  ProtocolMethods,
  | "grants"
  | "createGrant"
  | "createGrants"
  | "updateGrant"
  | "explain"
  | "revokeGrant"
>;

/**
 * The grants' half of a channel rename, for the rename route to call once
 * it has checked the channel can move: judges the caller and writes the
 * lines that change no channel's access (Board's `first`), and answers the
 * step that finishes the grants once the channel has moved (`then`).
 */
export type RenameGrants = (
  caller: Caller,
  rename: { from: string; to: string },
) => Promise<() => Promise<void>>;

export interface GrantRouteDeps {
  store: BoardStore;
}

export interface GrantRoutes {
  routes: GrantRouteTable;
  /** What board() checks requests against: the grants as stored. */
  trust: Trust;
  /** Moves grant lines with a renamed channel. */
  renameGrants: RenameGrants;
}

/** A grant as this store keeps it: its number, whom it names, what it gives, and who changed it last. */
export interface GrantRow {
  id: number;
  principals: GrantPrincipal[];
  can: WrittenCan;
  by: string | null;
  at: string | null;
}

export interface GrantState {
  grants: Map<number, GrantRow>;
  /** The number the next grant gets: past every grant ever made, revoked ones included. */
  next: number;
}

/** The caller as the judge reads it: its principal (with what board() let it do), and its actor. */
export interface GrantCaller {
  principal: Known & { access: Access };
  actor: string;
}

export type AccessIn = (
  principal: Known,
  grants: readonly StoredGrant[],
) => Promise<Access | null>;

export interface Standing {
  caller: Access;
  own: Access;
  then?: { caller: Access; own: Access };
}

export interface Named {
  what: string;
  doing: string;
}

/** How many patterns a grant's `can` may name. */
export const CAN_PATTERNS_MAX = 64;
export const GRANT_PRINCIPALS_MAX = 32;
export const GRANT_CLAIMS_MAX = 32;
export const GRANT_VALUES_MAX = 32;
export const GRANT_VALUE_MAX = 1000;

/** The grants every board starts with, as Board's own boards do. */
export const STARTING_GRANTS: readonly GrantRow[] = [
  {
    id: 1,
    principals: [{ kind: "all-users" }],
    can: { "*": "all" },
    by: null,
    at: null,
  },
  {
    id: 2,
    principals: [
      {
        kind: "all-projects",
        environments: ["production", "preview", "development"],
      },
    ],
    can: { "*": ["read", "post", "react", "label", "sync"] },
    by: null,
    at: null,
  },
  {
    id: 3,
    principals: [{ kind: "all-apps" }],
    can: { "*": ["read", "post", "react", "label"] },
    by: null,
    at: null,
  },
];
export const FIRST_FREE_ID: number = STARTING_GRANTS.length + 1;
