import { HttpError, type Caller } from "@vercel/board";
import type { JsonValue } from "../../../model/types.ts";
import {
  mvKeyOf,
  newMoveNonce,
  type TaskMove,
  type TaskMoveEntry,
  type TaskState,
} from "../../../tasks/record.ts";
import type { TaskContext } from "../context.ts";
import { badRequest, identityOf } from "../helpers.ts";
import {
  TASK_NOTE_MAX,
  type RouteIdentity,
  type TaskEntry,
  type TaskNewsEvent,
} from "../types.ts";

/** Precomputed per-store metadata keys shared across task lifecycle modules. */
export interface LifecycleKeys {
  readonly claimKey: string;
  readonly taskKey: string;
  readonly mvKey: string;
}

export function createLifecycleKeys(ctx: TaskContext): LifecycleKeys {
  return {
    claimKey: `${ctx.ns}.claim`,
    taskKey: ctx.taskKey,
    mvKey: mvKeyOf(ctx.ns),
  };
}

export function messageNotFound(id: string): HttpError {
  return new HttpError(404, "message_not_found", `message not found: ${id}`);
}

export function assertNoteLimit(
  field: "result" | "reason",
  value: string | undefined,
): void {
  if ((value?.length ?? 0) > TASK_NOTE_MAX) {
    throw badRequest(
      `${field}: a task's ${field} is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`,
    );
  }
}

export function isTerminalState(state: TaskState): boolean {
  return state === "completed" || state === "failed" || state === "canceled";
}

export async function prepareCaller(
  ctx: TaskContext,
  caller: Caller,
): Promise<{ identity: RouteIdentity; slug: string }> {
  await ctx.store.ensureReady();
  const identity = identityOf(caller);
  const slug = await ctx.store.mapIdentity(identity);
  return { identity, slug };
}

export function withGatedTask<T>(
  ctx: TaskContext,
  id: string,
  run: (entry: TaskEntry) => Promise<T>,
): Promise<T> {
  return ctx.store.gate.run(`issue:${id}`, async () => {
    const entry = await ctx.taskEntryById(id);
    if (entry === null) throw messageNotFound(id);
    return run(entry);
  });
}

export async function commitMoveAndRead(
  ctx: TaskContext,
  keys: LifecycleKeys,
  input: {
    id: string;
    slug: string;
    events: TaskMoveEntry[];
    patch: Record<string, JsonValue>;
    moves?: { add?: string[]; remove?: string[] };
    fallbackError: string;
    afterUpdate?: () => void;
    afterStamp?: () => Promise<void>;
  },
): Promise<TaskEntry> {
  const move: TaskMove = { n: newMoveNonce(), events: input.events };
  await ctx.updateTask(
    input.id,
    input.slug,
    { ...input.patch, [keys.mvKey]: move.n },
    input.moves,
  );
  input.afterUpdate?.();
  const stamped = await ctx.stampMove(input.id, input.slug, move);
  if (input.afterStamp !== undefined) {
    await input.afterStamp();
  }
  return ctx.freshOrFallback(input.id, stamped, input.fallbackError);
}

export async function emitTaskNews(
  ctx: TaskContext,
  event: Omit<TaskNewsEvent, "at" | "seq">,
): Promise<void> {
  const notify = ctx.onTaskNews;
  if (notify === undefined) return;
  notify({
    ...event,
    at: new Date().toISOString(),
    seq: await ctx.store.nextSeq(),
  });
}
