import {
  HttpError,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import type { MessageMeta } from "../../model/types.ts";
import {
  encodeTaskRecord,
  mvKeyOf,
  newMoveNonce,
  type TaskMove,
  type TaskMoveEntry,
  type TaskState,
} from "../../tasks/record.ts";
import type { TaskContext } from "./context.ts";
import {
  authorRecordOf,
  badRequest,
  conflict,
  ensureLease,
  fenced,
  hashToken,
  identityOf,
  lapsed,
  leaseMs,
  newToken,
  notATask,
  ownActor,
  stateMoves,
  stateNow,
  taskClaimed,
  taskFinished,
  trackerFrozen,
} from "./helpers.ts";
import {
  ACTOR_ID_PATTERN,
  FROM_MAX,
  SAFETY_REPOLL_MS,
  TASK_KIND_MAX,
  TASK_NOTE_MAX,
  WAIT_CAP_SECONDS,
  type TaskEntry,
} from "./types.ts";

export function createTaskLifecycleRoutes(
  ctx: TaskContext,
): Pick<
  ProtocolMethods,
  | "claimReadyTask"
  | "claimTask"
  | "renewTask"
  | "releaseTask"
  | "completeTask"
  | "failTask"
  | "blockTask"
  | "unblockTask"
  | "reopenTask"
  | "assignTask"
  | "setTaskNeeds"
  | "cancelTask"
> {
  const { store, wake, onTaskNews, ns, taskKey } = ctx;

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
      const from: string[] = [];
      for (const value of input.from ?? []) {
        if (!ACTOR_ID_PATTERN.test(value)) {
          throw badRequest(
            `from: ${JSON.stringify(value)} is a handle, which several can share: name the owner by ID`,
            "invalid_from",
          );
        }
        from.push(value);
      }
      if (from.length > FROM_MAX) {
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
        let safetyTimer: ReturnType<typeof setTimeout> | undefined;
        const safety = new Promise<false>((resolve) => {
          safetyTimer = setTimeout(
            () => resolve(false),
            Math.min(SAFETY_REPOLL_MS, remaining),
          );
        });
        const woken =
          wake !== null
            ? wake.waitBeyond(
                cursor,
                Math.min(SAFETY_REPOLL_MS, remaining),
                signal,
              )
            : Promise.resolve(false);
        await Promise.race([woken, safety]);
        clearTimeout(safetyTimer);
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
      if (row === null) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${input.id}`,
        );
      }
      let entry = ctx.entryOfRow(row);
      if (entry === null) throw notATask(input.id);
      const channel = ctx.channelOf(entry.row);
      if (!identity.access.readable(channel)) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${input.id}`,
        );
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
      const { until, stamped } = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<{ until: string; stamped: TaskEntry | null }> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          const until = new Date(
            Date.now() + leaseMs(input.lease),
          ).toISOString();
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
            [`${ns}.claim`]: claim,
            [mvKeyOf(ns)]: move.n,
          });
          const untilMs = Date.parse(until);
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
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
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
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [{ type: "task.released", state, from: "claimed" }],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [`${ns}.claim`]: null,
              [taskKey]: encodeTaskRecord({ ...entry.task, state }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, state),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the released task doesn't read back",
          );
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Completes a task by its claim, readying what waited only for it. */
    async completeTask(
      caller,
      input,
    ): Promise<Protocol["completeTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      if ((input.result?.length ?? 0) > TASK_NOTE_MAX) {
        throw badRequest(
          `result: a task's result is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`,
        );
      }
      let recorded = false;
      const finishing = store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          await ctx.closeIssue(entry, slug, input.result);
          ctx.stopKeepAlive(input.id, input.epoch);
          ctx.timers.cancel(input.id, input.epoch);
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              { type: "task.completed", state: "completed", from: "claimed" },
            ],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [`${ns}.claim`]: null,
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "completed",
                result: input.result ?? null,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, "completed"),
          );
          recorded = true;
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the completed task doesn't read back",
          );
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
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      if (input.reason.length > TASK_NOTE_MAX) {
        throw badRequest(
          `reason: a task's reason is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`,
        );
      }
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.ensureReadable(identity, entry);
          fenced(entry, input, Date.now());
          await ctx.closeIssue(entry, slug, input.reason);
          ctx.stopKeepAlive(input.id, input.epoch);
          ctx.timers.cancel(input.id, input.epoch);
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [{ type: "task.failed", state: "failed", from: "claimed" }],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [`${ns}.claim`]: null,
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "failed",
                reason: input.reason,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, "failed"),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the failed task doesn't read back",
          );
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Holds a task for a person: by its claim, or as its owner. */
    async blockTask(caller, input): Promise<Protocol["blockTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      if (input.reason.length > TASK_NOTE_MAX) {
        throw badRequest(
          `reason: a task's reason is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`,
        );
      }
      if (
        input.kind !== undefined &&
        (input.kind === "edited" || input.kind.length > TASK_KIND_MAX)
      ) {
        throw badRequest(
          "kind: edited is the board's own kind, for a task whose root someone else edited",
        );
      }
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          let entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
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
            if (entry.task.state === "claimed" && lapsed(entry, now)) {
              entry = await ctx.expireClaim(entry, entry.row.assignee);
            }
            if (stateNow(entry, Date.now()) === "claimed") {
              throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
            }
            if (entry.task.state === "blocked") {
              throw conflict(
                "task_blocked",
                `${input.id} is held already: ${entry.task.blocked?.reason ?? "no reason given"}`,
              );
            }
            if (
              entry.task.state === "completed" ||
              entry.task.state === "failed" ||
              entry.task.state === "canceled"
            ) {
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
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              {
                type: "task.blocked",
                state: "blocked",
                from: entry.task.state,
              },
            ],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [`${ns}.claim`]: null,
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "blocked",
                blocked: { kind: input.kind ?? null, reason: input.reason },
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, "blocked"),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the blocked task doesn't read back",
          );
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
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.owns(identity, entry);
          if (
            entry.task.state === "completed" ||
            entry.task.state === "failed" ||
            entry.task.state === "canceled"
          ) {
            throw taskFinished(input.id, entry.task.state);
          }
          if (entry.task.state !== "blocked") return ctx.viewOf(entry);
          const state = await ctx.settleState(entry.task.needs, false);
          const unblockEvents: TaskMoveEntry[] = [
            {
              type: "task.unblocked",
              state: entry.task.needs.length > 0 ? "waiting" : state,
              from: "blocked",
            },
          ];
          if (state === "ready" && entry.task.needs.length > 0) {
            unblockEvents.push({
              type: "task.ready",
              state: "ready",
              for: entry.task.for,
            });
          }
          const move: TaskMove = {
            n: newMoveNonce(),
            events: unblockEvents,
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state,
                blocked: null,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, state),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the unblocked task doesn't read back",
          );
          if (state === "ready" && entry.task.needs.length > 0) {
            onTaskNews?.({
              kind: "ready",
              thread: input.id,
              channel: ctx.channelOf(fresh.row),
              for: fresh.task.for,
              by: identity.actorId,
              at: new Date().toISOString(),
              seq: await store.nextSeq(),
            });
          }
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Makes a failed task ready again, in place. */
    async reopenTask(caller, input): Promise<Protocol["reopenTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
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
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [{ type: "task.reopened", state: "ready", from: "failed" }],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "ready",
                reason: null,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, "ready"),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          await ctx.clearDeps(input.id, entry.task.needs, slug);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the reopened task doesn't read back",
          );
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },

    /** Assigns a task to one of its owner's actors, or back to the pool. */
    async assignTask(caller, input): Promise<Protocol["assignTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.owns(identity, entry);
          if (
            entry.task.state === "completed" ||
            entry.task.state === "failed" ||
            entry.task.state === "canceled"
          ) {
            throw taskFinished(input.id, entry.task.state);
          }
          const assigned = ownActor(entry.task.owner, input.for);
          if (entry.task.for === assigned) return ctx.viewOf(entry);
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              {
                type: "task.assigned",
                state: entry.task.state,
                from: entry.task.state,
              },
            ],
          };
          await ctx.updateTask(input.id, slug, {
            [taskKey]: encodeTaskRecord({
              ...entry.task,
              for: assigned,
              assignedBy: authorRecordOf(identity),
            }),
            [mvKeyOf(ns)]: move.n,
          });
          const stamped = await ctx.stampMove(input.id, slug, move);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the assigned task doesn't read back",
          );
          if (assigned !== null && assigned !== identity.actorId) {
            onTaskNews?.({
              kind: "assigned",
              thread: input.id,
              channel: ctx.channelOf(fresh.row),
              for: assigned,
              by: identity.actorId,
              at: new Date().toISOString(),
              seq: await store.nextSeq(),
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
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          let entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
          ctx.owns(identity, entry);
          if (
            entry.task.state === "completed" ||
            entry.task.state === "failed" ||
            entry.task.state === "canceled"
          ) {
            throw taskFinished(input.id, entry.task.state);
          }
          if (entry.task.state === "claimed" && lapsed(entry, Date.now())) {
            entry = await ctx.expireClaim(entry, entry.row.assignee);
          }
          if (entry.task.state === "claimed") {
            throw taskClaimed(input.id, entry.meta.claim?.until ?? null);
          }
          const needs = await ctx.resolveNeeds(identity, input.needs, input.id);
          const same =
            needs.ids.length === entry.task.needs.length &&
            needs.ids.every((need) => entry.task.needs.includes(need));
          if (same) return ctx.viewOf(entry);
          await ctx.ensureAcyclic(
            identity,
            input.id,
            needs.ids.filter((need) => !entry.task.needs.includes(need)),
          );
          const blocked = entry.task.state === "blocked";
          const state = await ctx.settleState(needs.ids, blocked);
          const mid: TaskState =
            needs.ids.length === 0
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
          if (state === "ready" && needs.ids.length > 0 && !blocked) {
            needsEvents.push({
              type: "task.ready",
              state: "ready",
              for: entry.task.for,
            });
          }
          const move: TaskMove = {
            n: newMoveNonce(),
            events: needsEvents,
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                needs: needs.ids,
                needsBy: needs.ids.length > 0 ? authorRecordOf(identity) : null,
                state,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, state),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          const was = entry.task.needs;
          await ctx.clearDeps(
            input.id,
            was.filter((need) => !needs.ids.includes(need)),
            slug,
          );
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the task whose needs changed doesn't read back",
          );
          if (state === "ready" && needs.ids.length > 0 && !blocked) {
            onTaskNews?.({
              kind: "ready",
              thread: input.id,
              channel: ctx.channelOf(fresh.row),
              for: fresh.task.for,
              by: identity.actorId,
              at: new Date().toISOString(),
              seq: await store.nextSeq(),
            });
          }
          return ctx.viewOf(fresh);
        },
      );
      return { task: await ctx.settledView(task) };
    },

    /** Cancels a task that hasn't completed, ending any claim. */
    async cancelTask(caller, input): Promise<Protocol["cancelTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      if (input.reason.length > TASK_NOTE_MAX) {
        throw badRequest(
          `reason: a task's reason is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`,
        );
      }
      const task = await store.gate.run(
        `issue:${input.id}`,
        async (): Promise<MessageView> => {
          const entry = await ctx.taskEntryById(input.id);
          if (entry === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${input.id}`,
            );
          }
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
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              {
                type: "task.canceled",
                state: "canceled",
                from: entry.task.state,
              },
            ],
          };
          await ctx.updateTask(
            input.id,
            slug,
            {
              [`${ns}.claim`]: null,
              [taskKey]: encodeTaskRecord({
                ...entry.task,
                state: "canceled",
                reason: input.reason,
              }),
              [mvKeyOf(ns)]: move.n,
            },
            stateMoves(entry.row, "canceled"),
          );
          const stamped = await ctx.stampMove(input.id, slug, move);
          await ctx.clearDeps(input.id, entry.task.needs, slug);
          const fresh = await ctx.freshOrFallback(
            input.id,
            stamped,
            "the canceled task doesn't read back",
          );
          return ctx.viewOf(fresh);
        },
      );
      return { task };
    },
  };
}
