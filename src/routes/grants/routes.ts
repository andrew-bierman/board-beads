import {
  HttpError,
  type BoardBinding,
  type Explanation,
  type GrantView,
} from "@vercel/board";
import {
  checkGrantChange,
  renamedGrants,
  type Known,
} from "@vercel/board/access";
import { canonical } from "@vercel/board/schemas";
import type { JsonValue } from "../../model/types.ts";
import { createPersistedStore } from "../../state/persisted.ts";
import { guardBdRoutes } from "../unavailable.ts";
import {
  changerAccess,
  grantCallerOf,
  grantId,
  grantView,
  indexOf,
  ISSUER,
  judge,
  lists,
  mayGrant,
  mayList,
  namesIssuer,
  standingOf,
  storedGrant,
  storedOf,
  THIS_GRANT,
  unreachable,
} from "./policy.ts";
import { applyRowsToState, encodeRow, readState } from "./store.ts";
import {
  GRANT_PRINCIPALS_MAX,
  type AccessIn,
  type CanInput,
  type GrantCaller,
  type GrantRouteDeps,
  type GrantRoutes,
  type GrantRouteTable,
  type GrantRow,
  type GrantState,
  type PrincipalInput,
  type RenameGrants,
  type StoredGrant,
  type Trust,
  type WrittenCan,
} from "./types.ts";
import {
  badRequest,
  checkCan,
  checkGrant,
  checkPrincipal,
  forbidden,
  grantIssuers,
  invalidGrant,
  joined,
  principalNamed,
  removes,
  renameRefused,
} from "./validation.ts";

export function createGrantRoutes(deps: GrantRouteDeps): GrantRoutes {
  const store = deps.store;
  const persisted = createPersistedStore(store);
  let cached: GrantState | null = null;
  let cachedStored: StoredGrant[] | null = null;
  /** Counts grant writes: a read that began before one may answer without it. */
  let writes = 0;

  const setCached = (state: GrantState | null): void => {
    cached = state;
    cachedStored = null;
  };

  const binding = (): BoardBinding => {
    const bound = store.binding();
    if (bound === null)
      throw new HttpError(
        500,
        "internal",
        "the grants were asked for before board() bound the backend",
      );
    return bound;
  };
  const accessIn: AccessIn = (principal, grants) =>
    binding().accessNow(principal, grants);
  const team = async (): Promise<string | null> =>
    (await binding().project()).teamId;
  const logins = (): boolean => binding().logins;

  /** The grants as they are: the in-memory copy, read from bd once. */
  const current = async (): Promise<GrantState> => {
    while (cached === null) {
      await store.ensureReady();
      const began = writes;
      const read = await readState(persisted);
      if (began === writes && cached === null) setCached(read);
    }
    return cached;
  };

  /** Cached `StoredGrant[]` projection for `trust.grants()` (avoids per-request clones). */
  const currentStored = async (): Promise<StoredGrant[]> => {
    const state = await current();
    if (cached === state && cachedStored !== null) return cachedStored;
    const projected = storedOf(state);
    if (cached === state) cachedStored = projected;
    return projected;
  };

  /**
   * One grant write: under the grants' gate, the grants re-read from bd, `decide` judges and
   * answers the rows to write (and what to return); they land in one document write.
   */
  const write = async <T>(
    decide: (state: GrantState) => Promise<{
      rows: { key: string; data: Record<string, JsonValue> }[];
      out: T;
    }>,
  ): Promise<T> => {
    await store.ensureReady();
    return store.gate.run("grants", async () => {
      const state = await readState(persisted);
      setCached(state);
      const { rows, out } = await decide(state);
      if (rows.length > 0) {
        try {
          await persisted.putAll("grant", rows);
        } finally {
          // Whatever became of the write, the copy from before it is stale.
          writes += 1;
          setCached(null);
        }
        // Apply the committed rows onto `state` in memory rather than spawning
        // a redundant post-write `readState` scan.
        applyRowsToState(state, rows);
        setCached(state);
      }
      return out;
    });
  };

  const tombstone = (id: number): Record<string, JsonValue> => ({
    id,
    revoked: true,
  });

  /** Makes `bodies`' grants in one write, all or none, judged together. */
  const create = async (
    who: GrantCaller,
    bodies: readonly { principals: readonly PrincipalInput[]; can: CanInput }[],
    lockMeOut: boolean,
  ): Promise<GrantView[]> => {
    const boardTeam = await team();
    const at = new Date().toISOString();
    return write(async (state) => {
      const before = storedOf(state);
      const trustedIssuers = grantIssuers(before);
      const seenIssuers = new Set(trustedIssuers);
      const made: GrantRow[] = [];
      for (const body of bodies) {
        const checked = checkGrant(body, trustedIssuers, boardTeam, logins());
        for (const principal of checked.principals) {
          if (principal.kind === "oidc" && !seenIssuers.has(principal.issuer)) {
            seenIssuers.add(principal.issuer);
            trustedIssuers.push(principal.issuer);
          }
        }
        made.push({
          id: state.next + made.length,
          ...checked,
          by: who.actor,
          at,
        });
      }
      const after = [...before, ...made.map(storedGrant)];
      const standing = await standingOf(
        who,
        before,
        accessIn,
        lockMeOut ? undefined : after,
      );
      made.forEach((grant, index) => {
        const named =
          made.length === 1
            ? THIS_GRANT
            : {
                what: `grant ${index + 1} of ${made.length}`,
                doing: `grant ${index + 1} of ${made.length}`,
              };
        judge(who, standing, { changed: { can: grant.can } }, after, named);
        if (namesIssuer(grant.principals))
          judge(
            who,
            standing && { caller: standing.caller, own: standing.own },
            { changed: { can: { "*": "all" } } },
            after,
            ISSUER,
          );
      });
      return {
        rows: made.map((row) => ({
          key: grantId(row.id),
          data: encodeRow(row),
        })),
        out: made.map(grantView),
      };
    });
  };

  const routes: GrantRouteTable = {
    /** The board's grants: needs `manage` at `*`, or the owner. */
    async grants(caller) {
      const who = grantCallerOf(caller);
      mayList(who, "list grants");
      const state = await current();
      return {
        grants: [...state.grants.values()]
          .sort((a, b) => a.id - b.id)
          .map(grantView),
      };
    },

    async createGrant(caller, { lockMeOut, ...body }) {
      const [grant] = await create(
        grantCallerOf(caller),
        [body],
        lockMeOut === true,
      );
      if (grant === undefined)
        throw new HttpError(500, "internal", "a grant was judged and not made");
      return { grant };
    },

    async createGrants(caller, { grants, lockMeOut }) {
      return {
        grants: await create(grantCallerOf(caller), grants, lockMeOut === true),
      };
    },

    /** Adds and removes principals, or replaces `can`; 404 `grant_not_found` for one that isn't there. */
    async updateGrant(caller, { id, add, remove, can, lockMeOut }) {
      const who = grantCallerOf(caller);
      const boardTeam = await team();
      const at = new Date().toISOString();
      return write(async (state) => {
        const index = indexOf(id);
        const row = index === null ? undefined : state.grants.get(index);
        if (row === undefined) {
          if (!lists(who)) throw unreachable(`update ${id}`);
          throw new HttpError(404, "grant_not_found", `grant not found: ${id}`);
        }
        const before = storedOf(state);
        const named = { what: `update ${id}`, doing: `updating ${id}` };
        const without = before.filter((other) => other.id !== grantId(row.id));
        await mayGrant(
          who,
          { revoked: { can: row.can } },
          before,
          without,
          accessIn,
          named,
          undefined,
        );
        const others = grantIssuers(without);
        let principals = [...row.principals];
        for (const input of remove ?? []) {
          const removal = checkPrincipal(input, others, true, null, logins());
          const kept = principals.filter(
            (principal) => !removes(removal, principal),
          );
          if (kept.length === principals.length)
            throw badRequest(
              `${id} doesn't name that ${removal.kind} principal`,
              "not_in_grant",
            );
          principals = kept;
        }
        for (const input of add ?? []) {
          const added = checkPrincipal(
            input,
            [...others, ...grantIssuers([{ principals }])],
            false,
            boardTeam,
            logins(),
          );
          const slot = principals.findIndex(
            (principal) => joined(added, principal) !== null,
          );
          const existing = slot === -1 ? undefined : principals[slot];
          const merged =
            existing === undefined ? null : joined(added, existing);
          if (merged === null) principals.push(added);
          else principals[slot] = merged;
        }
        if (principals.length === 0)
          throw badRequest(
            `that leaves ${id} naming no one: revoke it instead`,
            "grant_empty",
          );
        if (principals.length > GRANT_PRINCIPALS_MAX)
          throw invalidGrant(
            `a grant names at most ${GRANT_PRINCIPALS_MAX} principals`,
          );
        const next = can === undefined ? row.can : checkCan(can);
        const updated: GrantRow = {
          id: row.id,
          principals,
          can: next,
          by: who.actor,
          at,
        };
        const after = [...without, storedGrant(updated)];
        await mayGrant(
          who,
          {
            revoked: { can: row.can },
            ...((add !== undefined || can !== undefined) && {
              changed: { can: next },
            }),
          },
          before,
          after,
          accessIn,
          named,
          lockMeOut === true ? undefined : after,
        );
        const fresh = principals.filter(
          (principal) => !row.principals.includes(principal),
        );
        if (namesIssuer(fresh))
          await mayGrant(
            who,
            { changed: { can: { "*": "all" } } },
            before,
            after,
            accessIn,
            ISSUER,
            undefined,
          );
        return {
          rows: [{ key: grantId(row.id), data: encodeRow(updated) }],
          out: { grant: grantView(updated) },
        };
      });
    },

    /** What decides a channel for the caller, or with `manage` at `*`, for a principal it names. */
    async explain(caller, query): Promise<Explanation> {
      const who = grantCallerOf(caller);
      const named =
        query.user !== undefined ||
        query.project !== undefined ||
        query.github !== undefined ||
        query.oidc !== undefined ||
        query.app !== undefined;
      if (named) mayList(who, "explain what another principal may do");
      if (query.app !== undefined) {
        return {
          channel: query.channel,
          pattern: null,
          over: [],
          level: null,
          grants: [],
          capped: null,
          can: [],
        };
      }
      const { id, kind, handle, facts, scope } = who.principal;
      const principal: Known = named
        ? principalNamed(query, await team(), logins())
        : {
            id,
            kind,
            handle,
            ...(facts !== undefined && { facts }),
            ...(scope !== undefined && { scope }),
          };
      const state = await current();
      const decided = await binding().explain(principal, query.channel);
      const shown = lists(who) ? decided.grants : [];
      return {
        channel: query.channel,
        pattern: decided.pattern,
        over: decided.over,
        level: decided.level,
        grants: shown.flatMap((grant) => {
          const row = state.grants.get(indexOf(grant.id) ?? 0);
          return row === undefined ? [] : [grantView(row)];
        }),
        capped: null,
        can: decided.permissions,
      };
    },

    /** `revoked: false` when it was already gone. */
    async revokeGrant(caller, { id, lockMeOut }) {
      const who = grantCallerOf(caller);
      return write<{ revoked: boolean }>(async (state) => {
        const index = indexOf(id);
        const row = index === null ? undefined : state.grants.get(index);
        if (row === undefined) {
          if (!lists(who)) throw unreachable(`revoke ${id}`);
          return { rows: [], out: { revoked: false } };
        }
        const before = storedOf(state);
        const after = before.filter((other) => other.id !== grantId(row.id));
        await mayGrant(
          who,
          { revoked: { can: row.can } },
          before,
          after,
          accessIn,
          { what: `revoke ${id}`, doing: `revoking ${id}` },
          lockMeOut === true ? undefined : after,
        );
        return {
          rows: [{ key: grantId(row.id), data: tombstone(row.id) }],
          out: { revoked: true },
        };
      });
    },
  };

  /** Every channel path on the board, from the channel labels bd counts. */
  const channelPaths = async (): Promise<string[]> => {
    const answer = await store.run(["label", "list-all", "--json"]);
    const raws = Array.isArray(answer.data) ? answer.data : [];
    const prefix = `${store.codec.namespace}.channel=`;
    const paths: string[] = [];
    for (const raw of raws) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw))
        continue;
      const { label, count } = raw as Record<string, unknown>;
      if (typeof count === "number" && count <= 0) continue;
      if (typeof label === "string" && label.startsWith(prefix))
        paths.push(label.slice(prefix.length));
    }
    return paths;
  };

  /**
   * A rename's grants: `renamedGrants`' rule, judged as Board judges it (`manage` where the
   * channel is and where it goes, and reach at every line written or taken out). bd can't write
   * the grants and the channel's move at once, so the lines that change no channel's access
   * (`first`) land now, before the move, and the rest (`then`) once it's done. A grant someone
   * changed in between keeps their change: `then` only lands on a grant still as `first` left it.
   */
  const renameGrants: RenameGrants = async (caller, { from, to }) => {
    const who = grantCallerOf(caller);
    const paths = await channelPaths();
    const under = {
      from: paths.some((path) => path !== from && path.startsWith(`${from}/`)),
      to: paths.some((path) => path.startsWith(`${to}/`)),
    };
    const at = new Date().toISOString();
    const planned = await write(async (state) => {
      const before = storedOf(state);
      const result = renamedGrants({ grants: before, from, to, under });
      if ("refused" in result)
        throw renameRefused(result.refused, from, lists(who));
      const thenById = new Map(result.then.map((one) => [one.id, one.can]));
      const standing = await changerAccess(who, before, accessIn);
      if (standing !== null) {
        for (const channel of [from, to]) {
          if (!standing.caller.can("manage", channel))
            throw forbidden(`this token can't manage ${channel}`);
        }
        if (result.patterns.length > 0) {
          const after = before.map((grant) => {
            const nextCan = thenById.get(grant.id);
            return nextCan === undefined ? grant : { ...grant, can: nextCan };
          });
          const refused = checkGrantChange({
            ...standing,
            after,
            revoked: {
              can: Object.fromEntries(
                result.patterns.map((pattern) => [pattern, []]),
              ),
            },
          });
          if (refused !== null)
            throw forbidden(
              lists(who)
                ? `this token can't rename ${from}: its grants would change at ${refused.pattern}, where you can't manage grants`
                : `this token can't rename ${from}: it needs manage wherever the channel's grants would change`,
            );
        }
      }
      const rowsOf = (
        changes: readonly { id: string; can: WrittenCan }[],
      ): GrantRow[] =>
        changes.flatMap((change) => {
          const row = state.grants.get(indexOf(change.id) ?? 0);
          return row === undefined
            ? []
            : [{ ...row, can: change.can, by: who.actor, at }];
        });
      const first = rowsOf(result.first);
      const firstById = new Map<number, WrittenCan>(
        first.map((one) => [one.id, one.can]),
      );
      const thenRows = rowsOf(result.then);
      // What each grant `then` changes should still say when `then` lands: as `first` left it,
      // or as it was here when `first` didn't touch it.
      const expected = new Map<number, string>();
      for (const row of thenRows) {
        const was = firstById.get(row.id) ?? state.grants.get(row.id)?.can;
        if (was !== undefined) expected.set(row.id, canonical(was));
      }
      return {
        rows: first.map((row) => ({
          key: grantId(row.id),
          data: encodeRow(row),
        })),
        out: { then: thenRows, expected },
      };
    });
    return async () => {
      if (planned.then.length === 0) return;
      await write(async (state) => {
        const rows = planned.then.flatMap((row) => {
          const now = state.grants.get(row.id);
          if (now === undefined) return [];
          if (canonical(now.can) !== planned.expected.get(row.id)) return [];
          return [{ key: grantId(row.id), data: encodeRow(row) }];
        });
        return { rows, out: undefined };
      });
    };
  };

  const trust: Trust = {
    grants: currentStored,
  };

  return { routes: guardBdRoutes(routes), trust, renameGrants };
}
