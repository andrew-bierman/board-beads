import {
  HttpError,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import type { MessageMeta } from "../../../model/types.ts";
import {
  encodeTaskRecord,
  newMoveNonce,
  type TaskMove,
} from "../../../tasks/record.ts";
import type { TaskContext } from "../context.ts";
import {
  badRequest,
  ensureLease,
  fenced,
  hashToken,
  identityOf,
  lapsed,
  leaseMs,
  newToken,
  notATask,
  stateMoves,
  taskClaimed,
} from "../helpers.ts";
import {
  ACTOR_ID_PATTERN,
  FROM_MAX,
  SAFETY_REPOLL_MS,
  WAIT_CAP_SECONDS,
  type TaskEntry,
} from "../types.ts";
import {
  commitMoveAndRead,
  messageNotFound,
  prepareCaller,
  withGatedTask,
  type LifecycleKeys,
} from "./shared.ts";

/** Sleeps `ms` unless `signal` aborts first, always detaching the listener. */
function waitForDelay(ms: number, signal?: AbortSignal): Promise<false> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<false>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createTaskClaimRoutes(
  ctx: TaskContext,
  keys: LifecycleKeys,
): Pick<
  ProtocolMethods,
  "claimReadyTask" | "claimTask" | "renewTask" | "releaseTask"
> {
  const { store, wake } = ctx;

  return {
    /** Claims the oldest ready task in a channel or subtree, waiting for one. */
    async claimReadyTask(
      caller,
      input,
      signal,
    ): Promise<Protocol["claimReadyTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ensureLease(input.lease);
      const slug = await store.mapIdentity(identity);
      ctx.ensureTtlProbed();
      const subtree = input.channel.endsWith("/");
      const path = subtree ? input.channel.slice(0, -1) : input.channel;
      if (subtree) {
        if (!identity.access.anywhere("label")) {
          throw new HttpError(
            403,
            "forbidden",
            "this caller can't label anywhere, so it can't claim a task",
          );
        }
      } else if (!identity.access.can("label", path)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${path}`,
        );
      }
      const rawFrom = input.from ?? [];
      const from: string[] = [];
      const seenFrom = new Set<string>();
      for (const value of rawFrom) {
        if (!ACTOR_ID_PATTERN.test(value)) {
          throw badRequest(
            `from: ${JSON.stringify(value)} is a handle, which several can share: name the owner by ID`,
            "invalid_from",
          );
        }
        if (!seenFrom.has(value)) {
          seenFrom.add(value);
          from.push(value);
        }
      }
      if (rawFrom.length > FROM_MAX) {
        throw badRequest(
          `from: a claim takes tasks from at most ${FROM_MAX} owners`,
        );
      }
      const token = input.token ?? newToken();
      const waitMs =
        Math.min(Math.max(Math.floor(input.wait ?? 0), 0), WAIT_CAP_SECONDS) *
        1000;
      const deadline = Date.now() + waitMs;

      for (;;) {
        if (signal?.aborted) return { task: null };
        const cursor = wake?.head() ?? "0";
        const got = await ctx.claimNext({
          identity,
          slug,
          channel: input.channel,
          label: input.label,
          from,
          leaseSeconds: input.lease,
          token,
        });
        if (got !== null) return got;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { task: null };
        const waitSlice = Math.min(SAFETY_REPOLL_MS, remaining);
        if (wake !== null) {
          let safetyTimer: ReturnType<typeof setTimeout> | undefined;
          const safety = new Promise<false>((resolve) => {
            safetyTimer = setTimeout(() => resolve(false), waitSlice);
          });
          await Promise.race([
            wake.waitBeyond(cursor, waitSlice, signal),
            safety,
          ]);
          clearTimeout(safetyTimer);
        } else {
          await waitForDelay(waitSlice, signal);
        }
        // A stopped poller answers every wait at once: this would spin.
        if (ctx.isStopped()) return { task: null };
      }
    },

    /** Claims one task by id, fenced: of claims that race, one lands. */
    async claimTask(caller, input): Promise<Protocol["claimTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ensureLease(input.lease);
      const slug = await store.mapIdentity(identity);
      ctx.ensureTtlProbed();
      // Single lookup distinguishes absent issue (message_not_found) from non-task (not_a_task).
      const row = await ctx.taskRowById(input.id);
      if (row === null) throw messageNotFound(input.id);
      let entry = ctx.entryOfRow(row);
      if (entry === null) throw notATask(input.id);
      const channel = ctx.channelOf(entry.row);
      if (!identity.access.readable(channel)) {
        throw messageNotFound(input.id);
      }
      if (!identity.access.can("label", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${channel}`,
        );
      }
      if (entry.task.state === "waiting" && (await ctx.readyWaiter(input.id))) {
        entry = (await ctx.taskEntryById(input.id)) ?? entry;
      }
      if (
        input.token !== undefined &&
        entry.meta.claim !== null &&
        !lapsed(entry, Date.now())
      ) {
        const hash = hashToken(input.token);
        if (entry.meta.claim.token === hash && entry.task.state === "claimed") {
          return {
            task: ctx.viewOf(entry),
            claim: {
              epoch: entry.meta.claim.epoch,
              token: input.token,
              until: entry.meta.claim.until,
            },
          };
        }
      }
      const outcome = await ctx.claimOne({
        identity,
        slug,
        entry,
        leaseSeconds: input.lease,
        token: input.token ?? newToken(),
      });
      if (!outcome.ok) throw taskClaimed(input.id, null);
      return { task: ctx.viewOf(outcome.entry), claim: outcome.claim };
    },

    /** Extends a claim's lease from now. */
    async renewTask(caller, input): Promise<Protocol["renewTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ctx.ensureTtlProbed();
      ensureLease(input.lease);
      const slug = await store.mapIdentity(identity);
      const { until, stamped } = await withGatedTask(
        ctx,
        input.id,
        async (
          entry,
        ): Promise<{ until: string; stamped: TaskEntry | null }> => {
          ctx.ensureReadable(identity, entry);
          const now = Date.now();
          fenced(entry, input, now);
          const untilMs = now + leaseMs(input.lease);
          const until = new Date(untilMs).toISOString();
          const claim: MessageMeta["claim"] = {
            epoch: input.epoch,
            token: hashToken(input.token),
            until,
          };
          try {
            await store.run(["heartbeat", input.id, "--json"], slug);
          } catch (error) {
            throw await ctx.claimWriteFailed(input.id, slug, error);
          }
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              { type: "task.renewed", state: "claimed", from: "claimed" },
            ],
          };
          await ctx.updateTask(input.id, slug, {
            [keys.claimKey]: claim,
            [keys.mvKey]: move.n,
          });
          const ttlMs =
            ctx.keepAliveTtl(input.id, input.epoch) ?? ctx.measuredTtlMs();
          if (ttlMs !== null && untilMs > Date.now() + ttlMs) {
            ctx.startKeepAlive(input.id, input.epoch, slug, ttlMs, untilMs);
          } else {
            ctx.stopKeepAlive(input.id, input.epoch);
          }
          ctx.timers.arm(input.id, input.epoch, untilMs);
          const stamped = await ctx.stampMove(input.id, slug, move);
          return { until, stamped };
        },
      );
      const entry = await ctx.freshOrFallback(
        input.id,
        stamped,
        "the renewed task doesn't read back",
      );
      return { task: ctx.viewOf(entry), until };
    },

    /** Ends a claim by handing the task back: ready again, holder cleared. */
    async releaseTask(
      caller,
      input,
    ): Promise<Protocol["releaseTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          if (entry.row.assignee !== null) {
            await store
              .run(["unclaim", input.id, "--if-assignee", slug, "--json"], slug)
              .catch(async (error: unknown) => {
                throw await ctx.claimWriteFailed(input.id, slug, error);
              });
          }
          ctx.stopKeepAlive(input.id, input.epoch);
          ctx.timers.cancel(input.id, input.epoch);
          const state = await ctx.settleState(entry.task.needs, false);
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [{ type: "task.released", state, from: "claimed" }],
            patch: {
              [keys.claimKey]: null,
              [keys.taskKey]: encodeTaskRecord({ ...entry.task, state }),
            },
            moves: stateMoves(entry.row, state),
            fallbackError: "the released task doesn't read back",
          });
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },
  };
}
