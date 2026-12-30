import type { MessageView, Protocol, ProtocolMethods } from "@vercel/board";
import { encodeTaskRecord, type TaskMoveEntry } from "../../../tasks/record.ts";
import type { TaskContext } from "../context.ts";
import {
  badRequest,
  conflict,
  fenced,
  lapsed,
  stateMoves,
  stateNow,
  taskClaimed,
  taskFinished,
  trackerFrozen,
} from "../helpers.ts";
import { TASK_KIND_MAX } from "../types.ts";
import {
  assertNoteLimit,
  commitMoveAndRead,
  emitTaskNews,
  isTerminalState,
  prepareCaller,
  withGatedTask,
  type LifecycleKeys,
} from "./shared.ts";

export function createTaskTransitionRoutes(
  ctx: TaskContext,
  keys: LifecycleKeys,
): Pick<
  ProtocolMethods,
  | "completeTask"
  | "failTask"
  | "blockTask"
  | "unblockTask"
  | "reopenTask"
  | "cancelTask"
> {
  const { store } = ctx;

  return {
    /** Completes a task by its claim, readying what waited only for it. */
    async completeTask(
      caller,
      input,
    ): Promise<Protocol["completeTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      assertNoteLimit("result", input.result);
      let recorded = false;
      const finishing = withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          await ctx.closeIssue(entry, slug, input.result);
          ctx.stopKeepAlive(input.id, input.epoch);
          ctx.timers.cancel(input.id, input.epoch);
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [
              { type: "task.completed", state: "completed", from: "claimed" },
            ],
            patch: {
              [keys.claimKey]: null,
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "completed",
                result: input.result ?? null,
              }),
            },
            moves: stateMoves(entry.row, "completed"),
            fallbackError: "the completed task doesn't read back",
            afterUpdate: () => {
              recorded = true;
            },
          });
          return ctx.viewOf(fresh);
        },
      );
      let task: MessageView;
      try {
        task = await finishing;
      } catch (error) {
        if (recorded) await ctx.readyWaiters(input.id).catch(() => undefined);
        throw error;
      }
      await ctx.readyWaiters(input.id);
      return { task };
    },

    /** Fails a task by its claim; what waits for it keeps waiting. */
    async failTask(caller, input): Promise<Protocol["failTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      assertNoteLimit("reason", input.reason);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          await ctx.closeIssue(entry, slug, input.reason);
          ctx.stopKeepAlive(input.id, input.epoch);
          ctx.timers.cancel(input.id, input.epoch);
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [{ type: "task.failed", state: "failed", from: "claimed" }],
            patch: {
              [keys.claimKey]: null,
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "failed",
                reason: input.reason,
              }),
            },
            moves: stateMoves(entry.row, "failed"),
            fallbackError: "the failed task doesn't read back",
          });
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Holds a task for a person: by its claim, or as its owner. */
    async blockTask(caller, input): Promise<Protocol["blockTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      assertNoteLimit("reason", input.reason);
      if (
        input.kind !== undefined &&
        (input.kind === "edited" || input.kind.length > TASK_KIND_MAX)
      ) {
        throw badRequest(
          "kind: edited is the board's own kind, for a task whose root someone else edited",
        );
      }
      const task = await withGatedTask(
        ctx,
        input.id,
        async (initialEntry): Promise<MessageView> => {
          let entry = initialEntry;
          const now = Date.now();
          if (input.epoch !== undefined && input.token !== undefined) {
            ctx.ensureReadable(identity, entry);
            fenced(entry, { epoch: input.epoch, token: input.token }, now);
            const holder = entry.row.assignee;
            if (holder !== null) {
              await store
                .run(
                  ["unclaim", input.id, "--if-assignee", holder, "--json"],
                  holder,
                )
                .catch(async (error: unknown) => {
                  throw await ctx.claimWriteFailed(input.id, holder, error);
                });
            }
            ctx.stopKeepAlive(input.id, input.epoch);
            ctx.timers.cancel(input.id, input.epoch);
          } else {
            ctx.owns(identity, entry);
            if (entry.task.state === "claimed") {
              if (lapsed(entry, now)) {
                entry = await ctx.expireClaim(entry, entry.row.assignee);
                if (stateNow(entry, Date.now()) === "claimed") {
                  throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
                }
              } else {
                throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
              }
            }
            if (entry.task.state === "blocked") {
              throw conflict(
                "task_blocked",
                `${input.id} is held already: ${entry.task.blocked?.reason ?? "no reason given"}`,
              );
            }
            if (isTerminalState(entry.task.state)) {
              throw taskFinished(input.id, entry.task.state);
            }
            const holder = entry.row.assignee;
            if (holder !== null) {
              await store
                .run(
                  ["unclaim", input.id, "--if-assignee", holder, "--json"],
                  store.systemActor,
                )
                .catch(() => undefined);
            }
          }
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [
              {
                type: "task.blocked",
                state: "blocked",
                from: entry.task.state,
              },
            ],
            patch: {
              [keys.claimKey]: null,
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "blocked",
                blocked: { kind: input.kind ?? null, reason: input.reason },
              }),
            },
            moves: stateMoves(entry.row, "blocked"),
            fallbackError: "the blocked task doesn't read back",
          });
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Lifts a hold: ready again, or waiting behind what it needs. */
    async unblockTask(
      caller,
      input,
    ): Promise<Protocol["unblockTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.owns(identity, entry);
          if (isTerminalState(entry.task.state)) {
            throw taskFinished(input.id, entry.task.state);
          }
          if (entry.task.state !== "blocked") return ctx.viewOf(entry);
          const hasNeeds = entry.task.needs.length > 0;
          const state = await ctx.settleState(entry.task.needs, false);
          const unblockEvents: TaskMoveEntry[] = [
            {
              type: "task.unblocked",
              state: hasNeeds ? "waiting" : state,
              from: "blocked",
            },
          ];
          if (state === "ready" && hasNeeds) {
            unblockEvents.push({
              type: "task.ready",
              state: "ready",
              for: entry.task.for,
            });
          }
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: unblockEvents,
            patch: {
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state,
                blocked: null,
              }),
            },
            moves: stateMoves(entry.row, state),
            fallbackError: "the unblocked task doesn't read back",
          });
          if (state === "ready" && hasNeeds) {
            await emitTaskNews(ctx, {
              kind: "ready",
              thread: input.id,
              channel: ctx.channelOf(fresh.row),
              for: fresh.task.for,
              by: identity.actorId,
            });
          }
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Makes a failed task ready again, in place. */
    async reopenTask(caller, input): Promise<Protocol["reopenTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.owns(identity, entry);
          if (
            entry.task.state === "completed" ||
            entry.task.state === "canceled"
          ) {
            throw taskFinished(input.id, entry.task.state);
          }
          if (entry.task.state !== "failed") return ctx.viewOf(entry);
          await store.run(
            ["update", input.id, "--status", "open", "--json"],
            slug,
          );
          if (entry.row.assignee !== null) {
            await store.run(
              ["unclaim", input.id, "--force", "--json"],
              store.systemActor,
            );
          }
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [{ type: "task.reopened", state: "ready", from: "failed" }],
            patch: {
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "ready",
                reason: null,
              }),
            },
            moves: stateMoves(entry.row, "ready"),
            fallbackError: "the reopened task doesn't read back",
            afterStamp:
              entry.task.needs.length > 0
                ? () => ctx.clearDeps(input.id, entry.task.needs, slug)
                : undefined,
          });
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Cancels a task that hasn't completed, ending any claim. */
    async cancelTask(caller, input): Promise<Protocol["cancelTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      assertNoteLimit("reason", input.reason);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.owns(identity, entry);
          if (
            entry.task.state === "completed" ||
            entry.task.state === "canceled"
          ) {
            throw taskFinished(input.id, entry.task.state);
          }
          const holder = entry.row.assignee;
          if (holder !== null && entry.row.status !== "closed") {
            await store
              .run(
                ["unclaim", input.id, "--if-assignee", holder, "--json"],
                store.systemActor,
              )
              .catch((error) => {
                if (error instanceof Error && error.name === "BdFrozenError") {
                  throw trackerFrozen(error);
                }
                return store.run(
                  ["unclaim", input.id, "--force", "--json"],
                  store.systemActor,
                );
              });
          }
          const epoch = entry.meta.claim?.epoch;
          if (epoch !== undefined) {
            ctx.stopKeepAlive(input.id, epoch);
            ctx.timers.cancel(input.id, epoch);
          }
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [
              {
                type: "task.canceled",
                state: "canceled",
                from: entry.task.state,
              },
            ],
            patch: {
              [keys.claimKey]: null,
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "canceled",
                reason: input.reason,
              }),
            },
            moves: stateMoves(entry.row, "canceled"),
            fallbackError: "the canceled task doesn't read back",
            afterStamp:
              entry.task.needs.length > 0
                ? () => ctx.clearDeps(input.id, entry.task.needs, slug)
                : undefined,
          });
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },
  };
}
