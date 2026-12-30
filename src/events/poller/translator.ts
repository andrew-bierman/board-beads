import type { BoardEventView, MessageView } from "@vercel/board";
import type { BdJournalRecord } from "../../bd/transport.ts";
import type {
  MessageAuthorIdentity,
  MetadataCodec,
} from "../../model/types.ts";
import { readMove, readMv, type TaskMoveEntry } from "../../tasks/record.ts";
import { digestText, stateOf } from "./history.ts";
import {
  asRecord,
  bareCreateRow,
  labelsAtRow,
  metadataAtRow,
  readChannelRename,
} from "./snapshot.ts";
import type {
  AuthorLookup,
  EventTranslator,
  MoveLedger,
  PriorState,
  RowOutcome,
  TranslatedEvent,
  TranslatorDeps,
} from "./types.ts";

/**
 * The sync key a change came from, or null for one made on the board. A sync
 * elsewhere writes as a profile of its platform user (`slack-eu:user:U0456`),
 * and a profile written on the board never holds a colon, so the writer says
 * which it was. A message's own key says only where the message started.
 */
export function changeSource(by: MessageView["by"]): string | null {
  const profile = by.profile;
  if (profile === null || profile === undefined) return null;
  const colon = profile.indexOf(":");
  return colon > 0 ? profile.slice(0, colon) : null;
}

/** The event's writer fields: the payload `by`, and the `actor` card. */
function writerOf(
  row: BdJournalRecord,
  authorFor: AuthorLookup,
): {
  by: MessageView["by"];
  actor: (MessageAuthorIdentity["view"] & { id: string }) | undefined;
} {
  const identity = authorFor(row.actor);
  if (identity === null) {
    return {
      by: { actor: row.actor, principal: "", profile: null },
      actor: undefined,
    };
  }
  return {
    by: identity.by,
    actor: { ...identity.view, id: identity.by.actor },
  };
}

/** The `message.posted` event a create row carries once its message reads. */
export function postedEvent(
  row: BdJournalRecord,
  view: MessageView,
  authorFor: AuthorLookup,
): BoardEventView {
  const { by, actor } = writerOf(row, authorFor);
  return {
    cursor: String(row.seq),
    type: "message.posted",
    createdAt: row.ts,
    payload: {
      channel: view.channel,
      text: view.text,
      re: view.re,
      replyTo: view.replyTo,
      thread: view.thread,
      labels: { ...view.labels },
      noSync: view.noSync,
      by,
      origin: view.origin,
      from: view.from,
    },
    message: view,
    actor,
  };
}

function editedEvent(
  row: BdJournalRecord,
  view: MessageView,
  authorFor: AuthorLookup,
): BoardEventView {
  const { by, actor } = writerOf(row, authorFor);
  return {
    cursor: String(row.seq),
    type: "message.edited",
    createdAt: row.ts,
    payload: {
      id: view.id,
      thread: view.thread,
      text: view.text,
      by,
      from: changeSource(by),
    },
    message: view,
    actor,
  };
}

function deletedEvent(
  row: BdJournalRecord,
  id: string,
  thread: string,
  authorFor: AuthorLookup,
  view: MessageView | undefined,
): BoardEventView {
  const { by, actor } = writerOf(row, authorFor);
  return {
    cursor: String(row.seq),
    type: "message.deleted",
    createdAt: row.ts,
    payload: { id, thread, by, from: changeSource(by) },
    message: view,
    actor,
  };
}

function reactionEvent(
  row: BdJournalRecord,
  view: MessageView,
  emoji: string,
  added: boolean,
  authorFor: AuthorLookup,
): BoardEventView {
  const { by, actor } = writerOf(row, authorFor);
  return {
    cursor: String(row.seq),
    type: added ? "reaction.added" : "reaction.removed",
    createdAt: row.ts,
    payload: {
      id: view.id,
      thread: view.thread,
      emoji,
      by,
      from: changeSource(by),
    },
    message: view,
    actor,
  };
}

function labelsEvent(
  row: BdJournalRecord,
  view: MessageView,
  set: MessageView["labels"],
  unset: string[],
  authorFor: AuthorLookup,
): BoardEventView {
  const { by, actor } = writerOf(row, authorFor);
  return {
    cursor: String(row.seq),
    type: "labels.changed",
    createdAt: row.ts,
    payload: { id: view.id, thread: view.thread, set, unset, by },
    message: view,
    actor,
  };
}

/** The first board-visible delta between two label maps. */
function labelsDelta(
  prior: MessageView["labels"],
  current: MessageView["labels"],
): { set: MessageView["labels"]; unset: string[] } | null {
  if (prior === current) return null;
  let set: MessageView["labels"] | null = null;
  let unset: string[] | null = null;
  for (const key in current) {
    if (!Object.hasOwn(current, key)) continue;
    const value = current[key]!;
    if (prior[key] !== value) {
      if (set === null) set = {};
      set[key] = value;
    }
  }
  for (const key in prior) {
    if (!Object.hasOwn(prior, key)) continue;
    if (current[key] === undefined) {
      if (unset === null) unset = [];
      unset.push(key);
    }
  }
  if (set === null && unset === null) return null;
  return { set: set ?? {}, unset: unset ?? [] };
}

/** The first board-visible reaction delta between two reaction maps. */
function reactionDelta(
  prior: MessageView["reactions"],
  current: MessageView["reactions"],
): { emoji: string; added: boolean } | null {
  if (prior === current) return null;
  for (const emoji in current) {
    if (!Object.hasOwn(current, emoji)) continue;
    const actors = current[emoji]!;
    if (actors.length === 0) continue;
    const before = prior[emoji];
    if (before === undefined || before.length === 0) {
      return { emoji, added: true };
    }
    for (let i = 0; i < actors.length; i += 1) {
      if (!before.includes(actors[i]!)) {
        return { emoji, added: true };
      }
    }
  }
  for (const emoji in prior) {
    if (!Object.hasOwn(prior, emoji)) continue;
    const actors = prior[emoji]!;
    if (actors.length === 0) continue;
    const now = current[emoji];
    if (now === undefined || now.length === 0) {
      return { emoji, added: false };
    }
    for (let i = 0; i < actors.length; i += 1) {
      if (!now.includes(actors[i]!)) {
        return { emoji, added: false };
      }
    }
  }
  return null;
}

/** The event payload a move entry carries, as the protocol's views serve it. */
function movePayload(
  entry: TaskMoveEntry,
  view: MessageView,
  by: MessageView["by"],
): Record<string, unknown> {
  const task = view.task;
  const id = view.id;
  const thread = view.thread;
  const epoch = task?.epoch ?? 0;
  switch (entry.type) {
    case "task.created":
      return {
        id,
        thread,
        needs: [...(task?.needs ?? [])],
        for: task?.for ?? null,
        by,
      };
    case "task.ready":
      return {
        id,
        thread,
        for: entry.for !== undefined ? entry.for : (task?.for ?? null),
      };
    case "task.claimed":
      return { id, thread, epoch, until: task?.claim?.until ?? "", by };
    case "task.renewed":
      return { id, thread, epoch, until: task?.claim?.until ?? "", by };
    case "task.released":
      return { id, thread, epoch, by };
    case "task.expired":
      return { id, thread, epoch };
    case "task.completed":
      return { id, thread, epoch, result: task?.result ?? null, by };
    case "task.failed":
      return { id, thread, epoch, reason: task?.reason ?? "", by };
    case "task.blocked":
      return {
        id,
        thread,
        kind: task?.blocked?.kind ?? null,
        reason: task?.blocked?.reason ?? "",
        by,
      };
    case "task.unblocked":
      return { id, thread, by };
    case "task.canceled":
      return { id, thread, reason: task?.reason ?? "", by };
    case "task.reopened":
      return { id, thread, by };
    case "task.assigned":
      return { id, thread, for: task?.for ?? null, by };
    case "task.needs_changed":
      return { id, thread, needs: [...(task?.needs ?? [])], by };
    default:
      return { id, thread };
  }
}

/**
 * The task events one row carries, from the write's own stamped move: each
 * event with the message as that event leaves it, and the labels before it
 * carrying the state the task wrote from — so a `board.task=ready` feed
 * shows a claim whose message left `ready`, however late this reader
 * arrived. The ledger decides whether this row is the move's own: only the
 * row that introduced the nonce speaks; the rows after it that wear the
 * same move (a later write's label rows) say nothing again.
 */
function taskEvents(
  codec: MetadataCodec,
  row: BdJournalRecord,
  view: MessageView,
  authorFor: AuthorLookup,
  ledger: MoveLedger | undefined,
  prior: PriorState | null,
): TranslatedEvent[] {
  const metadata = metadataAtRow(row);
  const move = readMove(codec, metadata);
  if (move === null) return [];
  // The row must pair the move with the nonce its record consumed: the
  // partial snapshots bd journals around a multi-part write — the metadata
  // row carrying the fresh nonce, the stamp not yet landed — wear a move
  // their write didn't make.
  if (readMv(codec, metadata) !== move.n) return [];
  // The move's own row speaks it; the rows after it that wear the same
  // move say nothing. Without a ledger, a cold walk's own first sights
  // decide (each nonce speaks from the first row this reader sees it on).
  if (ledger !== undefined && !ledger.claim(row.issueId, move.n, row.seq)) {
    return [];
  }
  const { by, actor } = writerOf(row, authorFor);
  return move.events.map((entry) => {
    const priorLabels: MessageView["labels"] = { ...(prior?.labels ?? {}) };
    if (entry.from !== undefined) priorLabels["board.task"] = entry.from;
    return {
      view: {
        cursor: String(row.seq),
        type: entry.type,
        createdAt: row.ts,
        payload: movePayload(entry, view, by),
        message:
          view.task === undefined
            ? view
            : { ...view, task: { ...view.task, state: entry.state } },
        actor,
      } as BoardEventView,
      feedOnly: true,
      priorLabels,
    };
  });
}

/**
 * The row classifier. State lives across rows (per issue: the last
 * classified message state, and a create row's first hold), so one
 * translator instance serves one consumer; the feed and the poller each
 * carry their own.
 */
export function createEventTranslator(deps: TranslatorDeps): EventTranslator {
  // The hold has to outlast the metadata write's bd latency on a loaded
  // box: a row whose hold expired before its metadata lands is skipped for
  // good, and the posted event is never deliverable. Ten seconds rides
  // above the write latency the loaded full suite produces (a bare create
  // that never becomes a message still settles, one hold window later).
  const holdMs = deps.holdMs ?? 10_000;
  const authorFor =
    deps.authorFor ?? ((): MessageAuthorIdentity | null => null);
  const ns = deps.codec?.namespace;
  const versionKey = ns !== undefined ? `${ns}.v` : null;
  const rcKey = ns !== undefined ? `${ns}.rc` : null;
  /** issueId → the message as the consumer last classified it (plus cached state when no history). */
  const seen = new Map<
    string,
    { view: MessageView; state: PriorState | null }
  >();
  /** Whether a row is the reconciler's stamp of a message created out of band. */
  const reconciledCreate = (row: BdJournalRecord): boolean => {
    if (rcKey === null) return false;
    const metadata = asRecord(metadataAtRow(row));
    const stamp = asRecord(metadata?.[rcKey]);
    return stamp?.op === "created";
  };
  /** issueId → epoch ms of the first unclassifiable read of a bare create. */
  const holds = new Map<string, number>();
  const ledger = deps.ledger;
  const useHistory = deps.history !== undefined;
  const remember = (issueId: string, view: MessageView): void => {
    seen.set(issueId, { view, state: useHistory ? null : stateOf(view) });
  };

  async function translate(row: BdJournalRecord): Promise<RowOutcome> {
    // dep_add / dep_remove / comment: no-op rows for the feed (their
    // board-visible state arrives in the metadata rows of the same write),
    // and the poller fans their wake signals out before this runs — skip
    // them without spending enrichment spawns on what they cannot say.
    if (
      row.op === "dep_add" ||
      row.op === "dep_remove" ||
      row.op === "comment"
    ) {
      return { kind: "noop" };
    }
    const cachedEntry = seen.get(row.issueId) ?? null;
    const cached = cachedEntry?.view ?? null;
    const before = deps.history?.before(row.issueId, row.seq) ?? null;
    const prior = useHistory
      ? (before?.state ?? null)
      : (cachedEntry?.state ?? null);
    // A replayed bare create the consumer has already classified: the
    // cached state answers the row, no spawn spent. Every walk from below
    // the create row would otherwise re-read the issue live for an answer
    // this consumer already holds — on a loaded box that is two bd
    // invocations per row per walk, and from-zero walks replay rows.
    if (row.op === "create" && cached !== null && bareCreateRow(row)) {
      // Replayed, so already synthesized: the cached state answers, and no
      // task events again on top of it.
      return { kind: "event", view: postedEvent(row, cached, authorFor) };
    }
    if (row.op === "update" && deps.codec !== undefined) {
      const rename = readChannelRename(deps.codec, metadataAtRow(row));
      if (
        rename !== null &&
        (ledger === undefined ||
          ledger.claim(row.issueId, `rename:${rename.n}`, row.seq))
      ) {
        const { actor } = writerOf(row, authorFor);
        return {
          kind: "event",
          view: {
            cursor: String(row.seq),
            type: "channel.renamed",
            createdAt: row.ts,
            payload: {
              from: rename.from,
              to: rename.to,
              by: rename.by,
            },
            actor,
          } as BoardEventView,
        };
      }
    }
    const view = await deps.loadMessage(row.issueId, row);
    if (view === null) {
      if (row.op === "delete" && prior !== null) {
        // The issue is gone outright; the cache is the only memory it was
        // ever a message, and the tombstone names no message view.
        seen.delete(row.issueId);
        holds.delete(row.issueId);
        return {
          kind: "event",
          view: deletedEvent(row, prior.id, prior.thread, authorFor, undefined),
        };
      }
      const heldAt = holds.get(row.issueId);
      if (row.op === "create") {
        // A post's metadata write commits right after its create: hold the
        // row open once, then settle it as not-a-message.
        const first = heldAt ?? Date.now();
        if (heldAt === undefined) holds.set(row.issueId, first);
        if (Date.now() - first < holdMs) return { kind: "hold" };
      }
      holds.delete(row.issueId);
      return { kind: "skip" };
    }
    holds.delete(row.issueId);
    if (row.op === "create") {
      // Cache the post's complete initial view (labels included) so the
      // trailing label/metadata setup rows of the same create never synthesize
      // a spurious `labels.changed` event after `message.posted`.
      remember(row.issueId, view);
      return { kind: "event", view: postedEvent(row, view, authorFor) };
    }
    if (row.op === "update" && versionKey !== null) {
      // A pre-metadata update row (the initial `addBdLabel` rows of a post or
      // reply before its metadata blob has landed) carries no `<ns>.v` in its
      // snapshot; its labels were already delivered on `message.posted`.
      const rowMeta = asRecord(metadataAtRow(row));
      if (rowMeta === null || rowMeta[versionKey] === undefined) {
        return { kind: "noop" };
      }
    }
    // What this row says the labels were: the snapshot's own, decoded, when
    // it names them; the row before it's, when the write moved no label; the
    // issue's present, when there is nothing else to go on. A replayed walk
    // thus reads the transitions a write made, not just where things stand.
    const atRow = labelsAtRow(row);
    const labeled: MessageView =
      atRow === null
        ? prior === null
          ? view
          : { ...view, labels: prior.labels }
        : deps.labels === undefined
          ? view
          : { ...view, labels: deps.labels.fromBdLabels(atRow) };
    remember(row.issueId, labeled);
    if (row.op === "update") {
      // The rows of the write that made the message say nothing of their
      // own: `message.posted` already carried what they set.
      const base: RowOutcome =
        before?.setup === true
          ? { kind: "noop" }
          : classifyUpdate(row, prior, labeled);
      // A task's state can move with no message-visible delta (a renewal is
      // metadata alone), so the move rides even a no-op base row. A
      // translator without the codec (a watcher's) carries no task events.
      const moves =
        deps.codec === undefined
          ? []
          : taskEvents(deps.codec, row, view, authorFor, ledger, prior);
      if (base.kind === "event") {
        return {
          kind: "event",
          view: base.view,
          ...(moves.length > 0 ? { taskEvents: moves } : {}),
        };
      }
      if (moves.length === 0) return { kind: "noop" };
      return {
        kind: "event",
        view: moves[0]!.view,
        taskEvents: moves,
        viewIsTaskEvent: true,
      };
    }
    if (row.op === "close") {
      return view.deleted
        ? {
            kind: "event",
            view: deletedEvent(row, view.id, view.thread, authorFor, view),
          }
        : { kind: "noop" };
    }
    if (row.op === "delete") {
      return {
        kind: "event",
        view: deletedEvent(row, view.id, view.thread, authorFor, view),
      };
    }
    // dep_add / dep_remove / comment: the rows fan out as wake signals;
    // their board-visible state arrives in the metadata rows of the write.
    return { kind: "noop" };
  }

  function classifyUpdate(
    row: BdJournalRecord,
    prior: PriorState | null,
    view: MessageView,
  ): RowOutcome {
    if (prior === null) {
      // First sight of the issue through an update row: the create row was
      // never consumed by this consumer (a resume, or a cursor handed in
      // from elsewhere). Say what the state itself proves, nothing more.
      if (view.deleted) {
        return {
          kind: "event",
          view: deletedEvent(row, view.id, view.thread, authorFor, view),
        };
      }
      // A post that landed out of band (another replica's, pulled with
      // git): the reconciler's stamp row says so, and it reads as posted.
      if (reconciledCreate(row)) {
        return { kind: "event", view: postedEvent(row, view, authorFor) };
      }
      if (view.revision > 1 || view.editedAt !== null) {
        return { kind: "event", view: editedEvent(row, view, authorFor) };
      }
      return { kind: "noop" };
    }
    if (!prior.deleted && view.deleted) {
      return {
        kind: "event",
        view: deletedEvent(row, view.id, view.thread, authorFor, view),
      };
    }
    if (
      view.revision > prior.revision ||
      digestText(view.text) !== prior.text
    ) {
      return { kind: "event", view: editedEvent(row, view, authorFor) };
    }
    const labels = labelsDelta(prior.labels, view.labels);
    if (labels) {
      return {
        kind: "event",
        view: labelsEvent(row, view, labels.set, labels.unset, authorFor),
      };
    }
    const reaction = reactionDelta(prior.reactions, view.reactions);
    if (reaction) {
      return {
        kind: "event",
        view: reactionEvent(
          row,
          view,
          reaction.emoji,
          reaction.added,
          authorFor,
        ),
      };
    }
    return { kind: "noop" };
  }

  return { translate };
}
