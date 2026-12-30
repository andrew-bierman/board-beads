import { createHash } from "node:crypto";
import {
  HttpError,
  type Attachment,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import { deriveTitle } from "../../model/message.ts";
import { authorKeyOf, initialMessageMeta } from "../../model/metadata.ts";
import { isOrUnder } from "../../model/profiles.ts";
import type { JsonValue } from "../../model/types.ts";
import { ttlFromIssuePayload } from "../../tasks/leases.ts";
import {
  decodeTaskRecord,
  encodeTaskRecord,
  mvKeyOf,
  newMoveNonce,
  TASK_LABEL,
  type TaskMove,
  type TaskMoveEntry,
  type TaskRecord,
} from "../../tasks/record.ts";
import type { TaskContext } from "./context.ts";
import {
  asRecord,
  authorRecordOf,
  badRequest,
  callerLabelArgs,
  canonical,
  conflict,
  createdIdOf,
  ensureLease,
  hashToken,
  identityOf,
  internalAt,
  invalidNeed,
  leaseMs,
  newToken,
  ownActor,
  taskClaimed,
  trackerFrozen,
} from "./helpers.ts";
import {
  TASK_BATCH_MAX,
  TASK_KEY_MAX,
  TASK_NEEDS_MAX,
  TASK_TEXT_MAX,
  type TaskClaim,
  type TaskEntry,
} from "./types.ts";

export function createTaskCreateRoutes(
  ctx: TaskContext,
): Pick<ProtocolMethods, "createTask" | "createTasks" | "createdTasks"> {
  const { store, onTaskNews, ns, taskKey } = ctx;
  const codec = store.codec;

  return {
    /** Starts a thread as a task, or makes a task of a thread that's there. */
    async createTask(caller, input): Promise<Protocol["createTask"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      ensureLease(input.lease);
      ctx.guardLabels(input.labels);
      if ((input.text?.length ?? 0) > TASK_TEXT_MAX) {
        throw badRequest(
          "a task's text is at most 10,000 characters",
          "text_too_long",
        );
      }
      const assigned = ownActor(identity.principalId, input.for);
      const slug = await store.mapIdentity(identity);
      ctx.ensureTtlProbed();

      if (input.re !== undefined) {
        // Make a task of a thread that's there, as it is: `label` in its channel.
        const adoptId: string = input.re;
        const existing = await store.entryById(adoptId);
        if (existing === null) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${adoptId}`,
          );
        }
        const channel = existing.meta.channel;
        if (!identity.access.readable(channel)) {
          throw new HttpError(
            404,
            "message_not_found",
            `message not found: ${adoptId}`,
          );
        }
        if (!identity.access.can("label", channel)) {
          throw new HttpError(
            403,
            "forbidden",
            `this caller can't label in ${channel}`,
          );
        }
        if (existing.meta.parent !== null) {
          throw badRequest(
            `${adoptId} is a reply: a task is a thread, so name its root`,
          );
        }
        if (existing.meta.deleted) {
          throw badRequest("message was deleted", "message_deleted");
        }
        const needs = await ctx.resolveNeeds(identity, input.needs, adoptId);
        const claims = input.claim === true;
        if (claims && needs.ids.length > 0 && !needs.completed) {
          throw conflict(
            "task_waiting",
            `${adoptId} would wait for ${needs.ids.map((id) => JSON.stringify(id)).join(", ")}: it wasn't made a task`,
          );
        }
        if (
          claims &&
          assigned !== null &&
          !(
            identity.actorId !== identity.principalId &&
            isOrUnder(identity.actorId, assigned)
          )
        ) {
          throw conflict(
            "task_assigned",
            `${adoptId} would be assigned to ${assigned}: it wasn't made a task`,
          );
        }
        const seq = await store.nextSeq();
        const maker = authorRecordOf(identity);
        const record: TaskRecord = {
          state: "ready",
          owner: identity.principalId,
          by: identity.actorId,
          for: assigned,
          assignedBy: maker,
          needs: needs.ids,
          needsBy: needs.ids.length > 0 ? maker : null,
          blocked: null,
          result: null,
          reason: null,
          seq,
        };
        let claim: TaskClaim | undefined;
        let stamped: TaskEntry | null = null;
        await store.gate.run(`issue:${adoptId}`, async () => {
          const fresh = await store.entryById(adoptId);
          if (fresh === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${adoptId}`,
            );
          }
          // Read metadata directly off `fresh` instead of spawning a second list call.
          const freshBlob = asRecord(fresh.row.issue.metadata);
          if (freshBlob !== null && decodeTaskRecord(freshBlob[taskKey]).ok) {
            throw conflict("already_a_task", `${adoptId} is a task already`);
          }
          if (claims) {
            try {
              const claimed = await store.run(
                ["update", adoptId, "--claim", "--json"],
                slug,
              );
              const ttl = ttlFromIssuePayload(claimed.data);
              claim = {
                epoch: fresh.meta.epoch + 1,
                token: input.token ?? newToken(),
                until: new Date(
                  Date.now() + leaseMs(input.lease),
                ).toISOString(),
              };
              record.state = "claimed";
              const move: TaskMove = {
                n: newMoveNonce(),
                events: [
                  ...(needs.ids.length > 0
                    ? [
                        {
                          type: "task.created",
                          state: "waiting",
                        } as TaskMoveEntry,
                      ]
                    : [
                        {
                          type: "task.created",
                          state: "ready",
                        } as TaskMoveEntry,
                      ]),
                  ...(needs.ids.length > 0
                    ? [
                        {
                          type: "task.ready",
                          state: "ready",
                          for: assigned,
                        } as TaskMoveEntry,
                      ]
                    : []),
                  { type: "task.claimed", state: "claimed" },
                ],
              };
              await ctx.updateTask(
                adoptId,
                slug,
                {
                  [taskKey]: encodeTaskRecord(record),
                  [`${ns}.epoch`]: claim.epoch,
                  [`${ns}.claim`]: {
                    epoch: claim.epoch,
                    token: hashToken(claim.token),
                    until: claim.until,
                  },
                  [mvKeyOf(ns)]: move.n,
                },
                { add: [`${TASK_LABEL}=${record.state}`] },
              );
              ctx.timers.arm(adoptId, claim.epoch, Date.parse(claim.until));
              const measured = ttl.ok ? ttl.value.ttlMs : ctx.measuredTtlMs();
              if (
                measured !== null &&
                Date.parse(claim.until) > Date.now() + measured
              ) {
                ctx.startKeepAlive(
                  adoptId,
                  claim.epoch,
                  slug,
                  measured,
                  Date.parse(claim.until),
                );
              }
              stamped = await ctx.stampMove(adoptId, slug, move);
              return;
            } catch (error) {
              if (
                error instanceof Error &&
                (error.name === "BdClaimRaceError" ||
                  error.name === "BdLostGuardError")
              ) {
                throw taskClaimed(adoptId, null);
              }
              if (error instanceof Error && error.name === "BdFrozenError") {
                throw trackerFrozen(error);
              }
              throw error;
            }
          }
          record.state = await ctx.settleState(needs.ids, false);
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              {
                type: "task.created",
                state: needs.ids.length > 0 ? "waiting" : "ready",
              },
              ...(needs.ids.length > 0 && record.state === "ready"
                ? [
                    {
                      type: "task.ready",
                      state: "ready",
                      for: assigned,
                    } as TaskMoveEntry,
                  ]
                : []),
            ],
          };
          await ctx.updateTask(
            adoptId,
            slug,
            {
              [taskKey]: encodeTaskRecord(record),
              [mvKeyOf(ns)]: move.n,
            },
            { add: [`${TASK_LABEL}=${record.state}`] },
          );
          stamped = await ctx.stampMove(adoptId, slug, move);
        });
        const entry = await ctx.freshOrFallback(
          adoptId,
          stamped,
          "the task just made doesn't read back",
        );
        if (assigned !== null && assigned !== identity.actorId) {
          onTaskNews?.({
            kind: "assigned",
            thread: adoptId,
            channel: ctx.channelOf(entry.row),
            for: assigned,
            by: identity.actorId,
            at: new Date().toISOString(),
            seq: await store.nextSeq(),
          });
        }
        return {
          task: await ctx.settledView(ctx.viewOf(entry)),
          ...(claim !== undefined ? { claim } : {}),
        };
      }

      // A new thread, started as a task.
      if (input.channel === undefined) {
        throw badRequest(
          "a task needs a channel and text for a new thread, or re for a thread that's there",
        );
      }
      const text = input.text ?? "";
      let files: Attachment[] = [];
      if ((input.attachments?.length ?? 0) > 0) {
        if (ctx.attachments === undefined) {
          throw new HttpError(
            501,
            "no_files",
            "this board keeps no files: tasks carry none here",
          );
        }
        files = await ctx.attachments.resolve(caller, input.attachments);
      }
      if (text.trim().length === 0 && files.length === 0) {
        throw badRequest("message text is empty");
      }
      const channel = input.channel;
      if (!identity.access.can("post", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't post in ${channel}`,
        );
      }
      if (
        Object.keys(input.labels ?? {}).length > 0 &&
        !identity.access.can("label", channel)
      ) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${channel}`,
        );
      }
      const needs = await ctx.resolveNeeds(identity, input.needs, null);
      const claims = input.claim === true;
      if (claims && !identity.access.can("label", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${channel}`,
        );
      }
      if (claims && needs.ids.length > 0 && !needs.completed) {
        throw conflict(
          "task_waiting",
          `the task would wait for ${needs.ids.map((id) => JSON.stringify(id)).join(", ")}: nothing was made`,
        );
      }
      if (
        claims &&
        assigned !== null &&
        !(
          identity.actorId !== identity.principalId &&
          isOrUnder(identity.actorId, assigned)
        )
      ) {
        throw conflict(
          "task_assigned",
          `the task would be assigned to ${assigned}: nothing was made`,
        );
      }

      const startNewThread = async (): Promise<
        Protocol["createTask"]["output"]
      > => {
        const seq = await store.nextSeq();
        const created = await store.run(
          [
            "create",
            `--title=${deriveTitle(text)}`,
            `--description=${text}`,
            "--type=task",
            "--json",
          ],
          slug,
        );
        const id = createdIdOf(created);
        if (id === null) {
          throw internalAt("bd create returned no issue id for the task");
        }

        const meta = initialMessageMeta({
          channel,
          thread: id,
          client: input.id ?? null,
          noSync: input.noSync ?? false,
          attachments: files,
        });
        const encoded = codec.encodeMessage(meta);
        if (!encoded.ok) {
          throw badRequest(
            `the task's metadata is too large to store (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
            "metadata_too_large",
          );
        }
        const maker = authorRecordOf(identity);
        const record: TaskRecord = {
          state: needs.ids.length > 0 && !needs.completed ? "waiting" : "ready",
          owner: identity.principalId,
          by: identity.actorId,
          for: assigned,
          assignedBy: maker,
          needs: needs.ids,
          needsBy: needs.ids.length > 0 ? maker : null,
          blocked: null,
          result: null,
          reason: null,
          seq,
        };

        let claimPatch: Record<string, JsonValue> = {};
        let claim: TaskClaim | undefined;
        let bdTtlMs: number | null = null;
        if (claims) {
          const claimed = await store.run(
            ["update", id, "--claim", "--json"],
            slug,
          );
          const ttl = ttlFromIssuePayload(claimed.data);
          claim = {
            epoch: 1,
            token: input.token ?? newToken(),
            until: new Date(Date.now() + leaseMs(input.lease)).toISOString(),
          };
          bdTtlMs = ttl.ok ? ttl.value.ttlMs : ctx.measuredTtlMs();
          claimPatch = {
            [`${ns}.epoch`]: claim.epoch,
            [`${ns}.claim`]: {
              epoch: claim.epoch,
              token: hashToken(claim.token),
              until: claim.until,
            },
          };
          record.state = "claimed";
        }

        const addLabels = [
          `${ns}.channel=${channel}`,
          `${ns}.root`,
          `${TASK_LABEL}=${record.state}`,
          ...callerLabelArgs(input.labels),
        ];
        const startEvents: TaskMoveEntry[] = [
          {
            type: "task.created",
            state: needs.ids.length > 0 ? "waiting" : "ready",
          },
        ];
        if (needs.ids.length > 0 && record.state !== "waiting") {
          startEvents.push({
            type: "task.ready",
            state: "ready",
            for: assigned,
          });
        }
        if (record.state === "claimed") {
          startEvents.push({ type: "task.claimed", state: "claimed" });
        }
        const move: TaskMove = {
          n: newMoveNonce(),
          events: startEvents,
        };
        const blob: Record<string, JsonValue> = {
          ...encoded.value,
          [`${ns}.seq`]: seq,
          [taskKey]: encodeTaskRecord(record),
          ...claimPatch,
          [mvKeyOf(ns)]: move.n,
        };
        await store.run(
          [
            "update",
            id,
            "--metadata",
            JSON.stringify(blob),
            ...addLabels.flatMap((label) => ["--add-label", label]),
            "--json",
          ],
          slug,
        );
        if (claim !== undefined) {
          const untilMs = Date.parse(claim.until);
          ctx.timers.arm(id, claim.epoch, untilMs);
          if (bdTtlMs !== null && untilMs > Date.now() + bdTtlMs) {
            ctx.startKeepAlive(id, claim.epoch, slug, bdTtlMs, untilMs);
          }
        }
        const stamped = await ctx.stampMove(id, slug, move);
        const entry = await ctx.freshOrFallback(
          id,
          stamped,
          "the task just created doesn't read back",
        );
        const made = await ctx.settledView(ctx.viewOf(entry));
        store.notifyMessagePosted({
          message: made,
          actorId: identity.actorId,
          seq,
        });
        if (assigned !== null && assigned !== identity.actorId) {
          onTaskNews?.({
            kind: "assigned",
            thread: id,
            channel,
            for: assigned,
            by: identity.actorId,
            at: new Date().toISOString(),
            seq: await store.nextSeq(),
          });
        }
        return {
          task: made,
          ...(claim !== undefined ? { claim } : {}),
        };
      };

      const run = async (): Promise<Protocol["createTask"]["output"]> => {
        if (input.id !== undefined) {
          const found = await ctx.findOwnTaskWrite(identity, input.id);
          if (found !== null) {
            if ("conflict" in found) {
              throw conflict(
                "duplicate_id",
                "that id was already used for a different write",
              );
            }
            return { task: found.task };
          }
        }
        return startNewThread();
      };
      return input.id !== undefined
        ? store.gate.run(`client:${input.id}`, run)
        : run();
    },

    /** Several new threads in one channel, each a task, all or none. */
    async createTasks(
      caller,
      input,
    ): Promise<Protocol["createTasks"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const slug = await store.mapIdentity(identity);
      const channel = input.channel;
      if (!identity.access.can("post", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't post in ${channel}`,
        );
      }
      const hasLabels = input.tasks.some(
        (task) => Object.keys(task.labels ?? {}).length > 0,
      );
      if (hasLabels && !identity.access.can("label", channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this caller can't label in ${channel}`,
        );
      }
      for (const task of input.tasks) ctx.guardLabels(task.labels);

      const asked = canonical({ channel, tasks: input.tasks });
      const fingerprint = createHash("sha256").update(asked).digest("hex");
      let begun: string[] | null = null;
      const begunEntries = new Map<string, TaskEntry>();
      if (input.id !== undefined) {
        const prior = await ctx.readBatchRecord(input.id);
        if (prior !== null) {
          const same =
            prior.owner === identity.principalId &&
            prior.channel === channel &&
            (input.request !== undefined
              ? prior.request === input.request
              : prior.fingerprint === fingerprint ||
                prior.fingerprint === asked);
          if (!same) {
            throw conflict(
              "duplicate_id",
              `a batch was already made under ${JSON.stringify(input.id)}`,
            );
          }
          const found = await ctx.taskEntriesByIds(prior.ids);
          const views: MessageView[] = [];
          for (const entry of found) {
            if (entry === null) continue;
            begunEntries.set(entry.row.id, entry);
            views.push(ctx.viewOf(entry));
          }
          if (
            views.length === prior.ids.length ||
            prior.ids.length !== input.tasks.length
          ) {
            return { tasks: views };
          }
          begun = prior.ids;
        }
      }

      if (input.tasks.length < 1 || input.tasks.length > TASK_BATCH_MAX) {
        throw badRequest(
          `tasks: a batch makes 1 to ${TASK_BATCH_MAX} tasks, got ${input.tasks.length}`,
          "batch_too_large",
        );
      }
      const keys = new Map<string, number>();
      for (const [at, task] of input.tasks.entries()) {
        if (task.key !== undefined) {
          if (task.key.length > TASK_KEY_MAX) {
            throw invalidNeed(
              task.key,
              "is too long to name a task of the batch",
            );
          }
          const held = keys.get(task.key);
          if (held !== undefined) {
            throw invalidNeed(
              task.key,
              `is a key two of the batch's tasks have (tasks ${held + 1} and ${at + 1})`,
            );
          }
          keys.set(task.key, at);
        }
        if ((task.text ?? "").length > TASK_TEXT_MAX) {
          throw badRequest(
            "a task's text is at most 10,000 characters",
            "text_too_long",
          );
        }
        if (
          (task.text ?? "").trim().length === 0 &&
          (task.attachments?.length ?? 0) === 0
        ) {
          throw badRequest("message text is empty");
        }
        if ((task.needs?.length ?? 0) > TASK_NEEDS_MAX) {
          throw badRequest(
            `needs: a task waits for at most ${TASK_NEEDS_MAX} tasks`,
            "invalid_needs",
          );
        }
      }
      const assignees = input.tasks.map((task) =>
        ownActor(identity.principalId, task.for),
      );
      const carried: Attachment[][] = [];
      for (const task of input.tasks) {
        if ((task.attachments?.length ?? 0) === 0) {
          carried.push([]);
          continue;
        }
        if (ctx.attachments === undefined) {
          throw new HttpError(
            501,
            "no_files",
            "this board keeps no files: tasks carry none here",
          );
        }
        carried.push(await ctx.attachments.resolve(caller, task.attachments));
      }

      const inside = input.tasks.map((task, at) => {
        const refs: { at: number }[] = [];
        const outside: string[] = [];
        for (const need of task.needs ?? []) {
          if (typeof need === "string") {
            const named = keys.get(need);
            if (named !== undefined) {
              if (named === at) {
                throw invalidNeed(
                  need,
                  "is the task itself: it can't wait for itself",
                );
              }
              refs.push({ at: named });
            } else {
              outside.push(need);
            }
          } else {
            const named = keys.get(need.key);
            if (named === undefined) {
              throw invalidNeed(need.key, "is a key no task of the batch has");
            }
            if (named === at) {
              throw invalidNeed(
                need.key,
                "is the task itself: it can't wait for itself",
              );
            }
            refs.push({ at: named });
          }
        }
        return { refs, outside };
      });
      {
        const waitsFor = inside.map((plan) => plan.refs.map((one) => one.at));
        const settled = new Set<number>();
        const visit = (at: number, stack: Set<number>): void => {
          if (stack.has(at)) {
            throw invalidNeed(
              input.tasks[at]?.key ?? `task ${at + 1}`,
              "waits for itself, through the batch's others",
            );
          }
          if (settled.has(at)) return;
          settled.add(at);
          const next = new Set(stack);
          next.add(at);
          for (const dep of waitsFor[at] ?? []) visit(dep, next);
        };
        for (const at of input.tasks.keys()) visit(at, new Set());
      }

      // Fetch all external prerequisites once and reuse the map inside the loop.
      const outsideIds = [...new Set(inside.flatMap((plan) => plan.outside))];
      const outsideFound = await ctx.taskEntriesByIds(outsideIds);
      const outsideById = new Map<string, TaskEntry>();
      for (const entry of outsideFound) {
        if (entry !== null) outsideById.set(entry.row.id, entry);
      }
      for (const plan of inside) {
        for (const ref of plan.outside) {
          const entry = outsideById.get(ref) ?? null;
          if (
            entry === null ||
            !identity.access.readable(ctx.channelOf(entry.row))
          ) {
            throw invalidNeed(ref, "isn't a task");
          }
          if (entry.task.state === "canceled") {
            throw invalidNeed(ref, "was canceled: it can never complete");
          }
        }
      }

      async function createBare(): Promise<string[]> {
        const batch = await store.transport.batch(
          input.tasks.map((task) => ({
            op: "create" as const,
            type: "task",
            priority: 2,
            title: deriveTitle(task.text ?? ""),
          })),
          { extraEnv: { BEADS_ACTOR: slug } },
        );
        const created = batch.results
          .filter((one) => one.op === "create")
          .map((one) => one.target);
        if (created.length !== input.tasks.length) {
          throw internalAt(
            `bd batch made ${created.length} of ${input.tasks.length} tasks; refusing to continue half-made`,
          );
        }
        return created;
      }

      const createdIds = begun ?? (await createBare());
      if (begun === null && input.id !== undefined) {
        await ctx.saveBatchRecord(input.id, {
          owner: identity.principalId,
          request: input.request ?? null,
          channel,
          fingerprint,
          ids: createdIds,
        });
      }

      // Pre-check which indices already landed on a retry, and allocate all
      // required sequence numbers (task creation + assigned news) in a single
      // `nextSeqBatch` spawn instead of up to 2N sequential `nextSeq()` calls.
      const existingByIndex = new Map<number, TaskEntry>();
      let seqsNeeded = 0;
      for (const [at] of input.tasks.entries()) {
        const id = createdIds[at] ?? "";
        if (begun !== null) {
          const whole = begunEntries.get(id) ?? (await ctx.taskEntryById(id));
          if (whole !== null) {
            existingByIndex.set(at, whole);
            continue;
          }
        }
        seqsNeeded += 1;
        const recordFor = assignees[at] ?? null;
        if (
          onTaskNews !== undefined &&
          recordFor !== null &&
          recordFor !== identity.actorId
        ) {
          seqsNeeded += 1;
        }
      }
      let nextSeqCursor =
        seqsNeeded > 0 ? await store.nextSeqBatch(seqsNeeded) : 0;

      interface CreatedPlan {
        at: number;
        id: string;
        seq: number;
        newsSeq: number | null;
        recordFor: string | null;
        hasInsideNeeds: boolean;
        stamped: TaskEntry | null;
      }

      const createdPlans = new Map<number, CreatedPlan>();
      const allDeps: { op: "dep-add"; from: string; to: string }[] = [];

      const flushDeps = async (): Promise<void> => {
        if (allDeps.length === 0) return;
        const batch = allDeps.splice(0, allDeps.length);
        if (batch.length > 1 && store.transport.engine === "bd") {
          try {
            await store.transport.batch(batch, {
              extraEnv: { BEADS_ACTOR: slug },
            });
            return;
          } catch {
            // Fall back to best-effort per-edge addition.
          }
        }
        for (const dep of batch) {
          await store
            .run(["dep", "add", dep.from, dep.to], slug)
            .catch(() => undefined);
        }
      };

      try {
        for (const [at, task] of input.tasks.entries()) {
          if (existingByIndex.has(at)) continue;
          const id = createdIds[at] ?? "";
          const seq = nextSeqCursor++;
          const outsideNeeds = inside[at]?.outside ?? [];
          const insideNeeds = (inside[at]?.refs ?? []).map(
            (one) => createdIds[one.at] ?? "",
          );
          const satisfied =
            insideNeeds.length === 0 &&
            outsideNeeds.every(
              (need) => outsideById.get(need)?.task.state === "completed",
            );
          const maker = authorRecordOf(identity);
          const recordFor = assignees[at] ?? null;
          const newsSeq =
            onTaskNews !== undefined &&
            recordFor !== null &&
            recordFor !== identity.actorId
              ? nextSeqCursor++
              : null;
          const recordNeeds = [...insideNeeds, ...outsideNeeds];
          const record: TaskRecord = {
            state: recordNeeds.length > 0 && !satisfied ? "waiting" : "ready",
            owner: identity.principalId,
            by: identity.actorId,
            for: recordFor,
            assignedBy: maker,
            needs: recordNeeds,
            needsBy: recordNeeds.length > 0 ? maker : null,
            blocked: null,
            result: null,
            reason: null,
            seq,
          };
          const meta = initialMessageMeta({
            channel,
            thread: id,
            client: null,
            noSync: task.noSync ?? false,
            attachments: carried[at] ?? [],
          });
          const encoded = codec.encodeMessage(meta);
          if (!encoded.ok) {
            throw badRequest(
              `a batched task's metadata is too large to store (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
              "metadata_too_large",
            );
          }
          const move: TaskMove = {
            n: newMoveNonce(),
            events: [
              {
                type: "task.created",
                state: record.state === "waiting" ? "waiting" : "ready",
              },
              ...(record.state === "ready" && record.needs.length > 0
                ? [
                    {
                      type: "task.ready",
                      state: "ready",
                      for: recordFor,
                    } as TaskMoveEntry,
                  ]
                : []),
            ],
          };
          const blob: Record<string, JsonValue> = {
            ...encoded.value,
            [`${ns}.seq`]: seq,
            [taskKey]: encodeTaskRecord(record),
            [mvKeyOf(ns)]: move.n,
            [authorKeyOf(ns)]: slug,
          };
          const addLabels = [
            `${ns}.channel=${channel}`,
            `${ns}.root`,
            `${TASK_LABEL}=${record.state}`,
            ...callerLabelArgs(task.labels),
          ];
          await store.run(
            [
              "update",
              id,
              ...(task.text ? [`--description=${task.text}`] : []),
              "--metadata",
              JSON.stringify(blob),
              ...addLabels.flatMap((label) => ["--add-label", label]),
              "--json",
            ],
            slug,
          );
          const stamped = await ctx.stampMove(id, slug, move);
          for (const need of record.needs) {
            allDeps.push({ op: "dep-add", from: id, to: need });
          }
          createdPlans.set(at, {
            at,
            id,
            seq,
            newsSeq,
            recordFor,
            hasInsideNeeds: insideNeeds.length > 0,
            stamped,
          });
        }
      } catch (error) {
        await flushDeps().catch(() => undefined);
        throw error;
      }

      await flushDeps();

      // Batch any post-stamp reads that `stampMove` couldn't satisfy directly
      // (e.g., on `br` where `update --json` omits labels) into one list call.
      const missingIds: string[] = [];
      for (const plan of createdPlans.values()) {
        if (plan.stamped === null) missingIds.push(plan.id);
      }
      const fetchedById = new Map<string, TaskEntry>();
      if (missingIds.length > 0) {
        const fetched = await ctx.taskEntriesByIds(missingIds);
        for (const entry of fetched) {
          if (entry !== null) fetchedById.set(entry.row.id, entry);
        }
      }

      const views: MessageView[] = [];
      const createdAtIso = new Date().toISOString();
      for (const [at] of input.tasks.entries()) {
        const existing = existingByIndex.get(at);
        if (existing !== undefined) {
          views.push(ctx.viewOf(existing));
          continue;
        }
        const plan = createdPlans.get(at);
        if (plan === undefined) continue;
        const entry = plan.stamped ?? fetchedById.get(plan.id) ?? null;
        if (entry !== null) {
          const made = !plan.hasInsideNeeds
            ? await ctx.settledView(ctx.viewOf(entry))
            : ctx.viewOf(entry);
          views.push(made);
          store.notifyMessagePosted({
            message: made,
            actorId: identity.actorId,
            seq: plan.seq,
          });
          if (
            onTaskNews !== undefined &&
            plan.recordFor !== null &&
            plan.recordFor !== identity.actorId &&
            plan.newsSeq !== null
          ) {
            onTaskNews({
              kind: "assigned",
              thread: plan.id,
              channel,
              for: plan.recordFor,
              by: identity.actorId,
              at: createdAtIso,
              seq: plan.newsSeq,
            });
          }
        }
      }

      return { tasks: views };
    },

    /** The caller's own batch made under an id, its tasks as they are now. */
    async createdTasks(
      caller,
      input,
    ): Promise<Protocol["createdTasks"]["output"]> {
      await store.ensureReady();
      const identity = identityOf(caller);
      const record = await ctx.readBatchRecord(input.id);
      if (record === null || record.owner !== identity.principalId) {
        throw new HttpError(
          404,
          "batch_not_found",
          `no batch of yours was made under ${JSON.stringify(input.id)}`,
        );
      }
      if (input.request !== undefined && record.request !== input.request) {
        throw conflict(
          "duplicate_id",
          `the batch under ${JSON.stringify(input.id)} was made for another request`,
        );
      }
      const found = await ctx.taskEntriesByIds(record.ids);
      const views: MessageView[] = [];
      for (const entry of found) {
        if (entry === null) continue;
        views.push(ctx.viewOf(entry));
      }
      return { tasks: views };
    },
  };
}
