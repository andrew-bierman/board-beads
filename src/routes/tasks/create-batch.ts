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
import type { JsonValue } from "../../model/types.ts";
import {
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
  authorRecordOf,
  badRequest,
  callerLabelArgs,
  canonical,
  conflict,
  identityOf,
  internalAt,
  invalidNeed,
  ownActor,
} from "./helpers.ts";
import {
  TASK_BATCH_MAX,
  TASK_KEY_MAX,
  TASK_NEEDS_MAX,
  TASK_TEXT_MAX,
  type TaskEntry,
} from "./types.ts";

/**
 * O(V + E) 3-color DFS cycle check over intra-batch task dependencies.
 * Rejects any cycle with the same `invalid_need` error shape the protocol
 * expects without allocating a `Set` per recursion frame.
 */
export function assertBatchAcyclic(
  tasks: readonly { key?: string }[],
  waitsFor: readonly (readonly number[])[],
): void {
  // 0 = unvisited, 1 = on current DFS stack, 2 = settled acyclic
  const state = new Uint8Array(tasks.length);
  const visit = (at: number): void => {
    const current = state[at];
    if (current === 1) {
      throw invalidNeed(
        tasks[at]?.key ?? `task ${at + 1}`,
        "waits for itself, through the batch's others",
      );
    }
    if (current === 2) return;
    state[at] = 1;
    const deps = waitsFor[at];
    if (deps !== undefined) {
      for (let i = 0; i < deps.length; i += 1) {
        visit(deps[i]!);
      }
    }
    state[at] = 2;
  };
  for (let at = 0; at < tasks.length; at += 1) {
    if (state[at] === 0) visit(at);
  }
}

export function createBatchTasksRoute(
  ctx: TaskContext,
): Pick<ProtocolMethods, "createTasks"> {
  const { store, onTaskNews, ns, taskKey } = ctx;
  const codec = store.codec;

  return {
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
        const refs: number[] = [];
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
              refs.push(named);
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
            refs.push(named);
          }
        }
        return { refs, outside };
      });
      assertBatchAcyclic(
        input.tasks,
        inside.map((plan) => plan.refs),
      );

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

      // Reuse the batched `begunEntries` lookup from `prior.ids` (no per-item
      // `taskEntryById` spawns on partial-batch retries) and allocate all
      // required sequence numbers in a single `nextSeqBatch` spawn.
      const existingByIndex = new Map<number, TaskEntry>();
      let seqsNeeded = 0;
      for (let at = 0; at < input.tasks.length; at += 1) {
        const id = createdIds[at] ?? "";
        if (begun !== null) {
          const whole = begunEntries.get(id);
          if (whole !== undefined) {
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
            (refIndex) => createdIds[refIndex] ?? "",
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
  };
}
