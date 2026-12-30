import type { MessageView, Protocol, ProtocolMethods } from "@vercel/board";
import {
  encodeTaskRecord,
  type TaskMoveEntry,
  type TaskState,
} from "../../../tasks/record.ts";
import type { TaskContext } from "../context.ts";
import {
  authorRecordOf,
  lapsed,
  ownActor,
  stateMoves,
  taskClaimed,
  taskFinished,
} from "../helpers.ts";
import {
  commitMoveAndRead,
  emitTaskNews,
  isTerminalState,
  prepareCaller,
  withGatedTask,
  type LifecycleKeys,
} from "./shared.ts";

export function createTaskMutationRoutes(
  ctx: TaskContext,
  keys: LifecycleKeys,
): Pick<ProtocolMethods, "assignTask" | "setTaskNeeds"> {
  return {
    /** Assigns a task to one of its owner's actors, or back to the pool. */
    async assignTask(caller, input): Promise<Protocol["assignTask"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (entry): Promise<MessageView> => {
          ctx.owns(identity, entry);
          if (isTerminalState(entry.task.state)) {
            throw taskFinished(input.id, entry.task.state);
          }
          const assigned = ownActor(entry.task.owner, input.for);
          if (entry.task.for === assigned) return ctx.viewOf(entry);
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: [
              {
                type: "task.assigned",
                state: entry.task.state,
                from: entry.task.state,
              },
            ],
            patch: {
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                for: assigned,
                assignedBy: authorRecordOf(identity),
              }),
            },
            fallbackError: "the assigned task doesn't read back",
          });
          if (assigned !== null && assigned !== identity.actorId) {
            await emitTaskNews(ctx, {
              kind: "assigned",
              thread: input.id,
              channel: ctx.channelOf(fresh.row),
              for: assigned,
              by: identity.actorId,
            });
          }
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Replaces what a task waits for, while no one holds it and it isn't finished. */
    async setTaskNeeds(
      caller,
      input,
    ): Promise<Protocol["setTaskNeeds"]["output"]> {
      const { identity, slug } = await prepareCaller(ctx, caller);
      const task = await withGatedTask(
        ctx,
        input.id,
        async (initialEntry): Promise<MessageView> => {
          let entry = initialEntry;
          ctx.owns(identity, entry);
          if (isTerminalState(entry.task.state)) {
            throw taskFinished(input.id, entry.task.state);
          }
          if (entry.task.state === "claimed") {
            if (lapsed(entry, Date.now())) {
              entry = await ctx.expireClaim(entry, entry.row.assignee);
            } else {
              throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
            }
          }
          if (entry.task.state === "claimed") {
            throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
          }
          const needs = await ctx.resolveNeeds(identity, input.needs, input.id);
          const existingSet = new Set(entry.task.needs);
          const same =
            needs.ids.length === entry.task.needs.length &&
            needs.ids.every((need) => existingSet.has(need));
          if (same) return ctx.viewOf(entry);

          const added = needs.ids.filter((need) => !existingSet.has(need));
          if (added.length > 0) {
            await ctx.ensureAcyclic(identity, input.id, added);
          }
          const blocked = entry.task.state === "blocked";
          const state = await ctx.settleState(needs.ids, blocked);
          const hasNeeds = needs.ids.length > 0;
          const mid: TaskState = !hasNeeds
            ? "ready"
            : blocked || state === "blocked"
              ? "blocked"
              : "waiting";
          const needsEvents: TaskMoveEntry[] = [
            {
              type: "task.needs_changed",
              state: mid,
              from: entry.task.state,
            },
          ];
          if (state === "ready" && hasNeeds && !blocked) {
            needsEvents.push({
              type: "task.ready",
              state: "ready",
              for: entry.task.for,
            });
          }
          const nextSet = new Set(needs.ids);
          const removed = entry.task.needs.filter((need) => !nextSet.has(need));
          const fresh = await commitMoveAndRead(ctx, keys, {
            id: input.id,
            slug,
            events: needsEvents,
            patch: {
              [keys.taskKey]: encodeTaskRecord({
                ...entry.task,
                needs: needs.ids,
                needsBy: hasNeeds ? authorRecordOf(identity) : null,
                state,
              }),
            },
            moves: stateMoves(entry.row, state),
            fallbackError: "the task whose needs changed doesn't read back",
            afterStamp:
              removed.length > 0
                ? () => ctx.clearDeps(input.id, removed, slug)
                : undefined,
          });
          if (state === "ready" && hasNeeds && !blocked) {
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
      return { task: await ctx.settledView(task) };
    },
  };
}
