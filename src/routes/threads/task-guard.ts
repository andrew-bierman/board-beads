import type { WriteGate } from "../../model/metadata.ts";
import { actorParts, wroteAsAuthor } from "../../model/profiles.ts";
import type { MetadataCodec } from "../../model/types.ts";
import {
  encodeTaskRecord,
  holdableByEdit,
  movePatch,
  mvKeyOf,
  newMoveNonce,
  TASK_LABEL,
  taskRecordOf,
  type TaskMove,
  type TaskMoveEntry,
  type TaskRecord,
} from "../../tasks/record.ts";
import type { ActorCard, BoardStore } from "./types.ts";

/** Why a task is held once its root was edited by someone who doesn't own it. */
const EDITED_REASON =
  "its text was edited by someone who does not own the task";

/** The text a text-write (`update <id> --description=…`) carries, or null. */
export function textUpdateOf(args: readonly string[]): string | null {
  if (args[0] !== "update") return null;
  for (const arg of args) {
    if (arg === "--description") return "";
    if (arg.startsWith("--description=")) {
      return arg.slice("--description=".length);
    }
  }
  return null;
}

/** The task's current `board.task` bd label, if it wears one. */
function taskLabelOn(labels: readonly string[]): string | null {
  for (const label of labels) {
    if (label === TASK_LABEL || label.startsWith(`${TASK_LABEL}=`)) {
      return label;
    }
  }
  return null;
}

/** Whether `card` is who the task's record names as its maker (or above it). */
function madeTheTask(card: ActorCard | null, record: TaskRecord): boolean {
  if (card === null || card.kind === "external") return false;
  const taskParts = actorParts(record.by);
  return wroteAsAuthor(
    {
      actor: record.by,
      principal: record.owner,
      profile: taskParts.profile,
    },
    {
      actorId: card.actorId ?? card.actor,
      principalId: card.principal,
      profile: card.profile,
    },
  );
}

/**
 * The task write guard: an edit of a task's root by anyone but its owner
 * holds the task (which ends its claim), and a delete of one cancels it —
 * whichever surface wrote the change. The threads edit route and the sync
 * import both land their text writes through `store.run` as an `update`
 * carrying `--description`, so this one seam covers both.
 */
export function createTaskWriteGuard(deps: {
  store: () => BoardStore;
  codec: MetadataCodec;
  systemActor: string;
  gate0: WriteGate;
  gating: ReadonlySet<string>;
  cardForSlug: (slug: string) => ActorCard | null;
}): (id: string, actor: string, description: string) => Promise<void> {
  const { codec, systemActor, gate0, gating, cardForSlug } = deps;

  const dropBdClaim = async (
    id: string,
    holder: string | null,
  ): Promise<void> => {
    const store = deps.store();
    if (holder !== null) {
      const guarded = await store
        .run(["unclaim", id, "--if-assignee", holder, "--json"], holder)
        .catch(() => null);
      if (guarded !== null) return;
    }
    await store
      .run(["unclaim", id, "--force", "--json"], systemActor)
      .catch(() => undefined);
  };

  const stampMove = async (
    id: string,
    events: TaskMoveEntry[],
  ): Promise<void> => {
    const store = deps.store();
    const move: TaskMove = { n: newMoveNonce(), events };
    const args = [
      "update",
      id,
      "--metadata",
      JSON.stringify({
        ...movePatch(codec, move),
        [mvKeyOf(codec.namespace)]: move.n,
      }),
      "--json",
    ];
    await store
      .run(args, systemActor)
      .catch(() => store.run(args, systemActor));
  };

  const flipTaskRecord = async (
    id: string,
    record: TaskRecord,
    moves: { add: string[]; remove: string[] },
    move: TaskMoveEntry[],
  ): Promise<void> => {
    const store = deps.store();
    await store.run(
      [
        "update",
        id,
        "--metadata",
        JSON.stringify({
          [`${codec.namespace}.task`]: encodeTaskRecord(record),
          [`${codec.namespace}.claim`]: null,
        }),
        ...moves.add.flatMap((label) => ["--add-label", label]),
        ...moves.remove.flatMap((label) => ["--remove-label", label]),
        "--json",
      ],
      systemActor,
    );
    await stampMove(id, move);
  };

  return async (
    id: string,
    actor: string,
    description: string,
  ): Promise<void> => {
    const apply = async (): Promise<void> => {
      const store = deps.store();
      const entry = await store.entryById(id);
      if (entry === null || entry.meta.thread !== id) return;
      const record = taskRecordOf(codec, entry.row.issue.metadata);
      if (record === null) return;
      const card = cardForSlug(actor);
      if (description === "") {
        if (record.state === "completed" || record.state === "canceled") {
          return;
        }
        await dropBdClaim(id, entry.row.assignee);
        const current = taskLabelOn(entry.row.labels);
        await flipTaskRecord(
          id,
          { ...record, state: "canceled", reason: "deleted" },
          {
            add:
              current === `${TASK_LABEL}=canceled`
                ? []
                : [`${TASK_LABEL}=canceled`],
            remove: current === null ? [] : [current],
          },
          [{ type: "task.canceled", state: "canceled", from: record.state }],
        );
        return;
      }
      if (!holdableByEdit(record.state)) return;
      if (madeTheTask(card, record)) return;
      await dropBdClaim(id, entry.row.assignee);
      const current = taskLabelOn(entry.row.labels);
      await flipTaskRecord(
        id,
        {
          ...record,
          state: "blocked",
          blocked: { kind: "edited", reason: EDITED_REASON },
        },
        {
          add:
            current === `${TASK_LABEL}=blocked`
              ? []
              : [`${TASK_LABEL}=blocked`],
          remove: current === null ? [] : [current],
        },
        [{ type: "task.blocked", state: "blocked", from: record.state }],
      );
    };
    const key = `issue:${id}`;
    if (gating.has(key)) {
      await apply().catch(() => undefined);
      return;
    }
    await gate0.run(key, () => apply().catch(() => undefined));
  };
}
