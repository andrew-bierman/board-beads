import type { MessageView } from "@vercel/board";
import type { BdJournalRecord, BdResult } from "../../bd/transport.ts";
import { issueToMessage } from "../../model/message.ts";
import type {
  BdIssue,
  MessageAuthorIdentity,
  MetadataCodec,
} from "../../model/types.ts";
import { projectTaskView, taskRecordOf } from "../../tasks/record.ts";
import type { ChannelRenameRecord, EnrichmentDeps } from "./types.ts";

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Decode one issue object with explicit metadata without cloning the raw row. */
function decodeIssueRecord(
  row: Record<string, unknown>,
  metadata: unknown,
): BdIssue | null {
  const id = row.id;
  if (typeof id !== "string" || id === "") return null;
  return {
    id,
    title: typeof row.title === "string" ? row.title : undefined,
    description:
      typeof row.description === "string" ? row.description : undefined,
    status: typeof row.status === "string" ? row.status : undefined,
    created_at: typeof row.created_at === "string" ? row.created_at : undefined,
    updated_at: typeof row.updated_at === "string" ? row.updated_at : undefined,
    created_by: typeof row.created_by === "string" ? row.created_by : null,
    metadata,
  };
}

/** Decode one `bd show` row (object or one-element array) for the model. */
function decodeShowRow(data: unknown): BdIssue | null {
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length !== 1) return null;
  const row = asRecord(rows[0]);
  if (!row) return null;
  return decodeIssueRecord(row, row.metadata);
}

/** Inline labels carried directly on a `bd show` row, or null when absent. */
function showRowLabels(data: unknown): string[] | null {
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length !== 1) return null;
  const row = asRecord(rows[0]);
  if (!row || !Array.isArray(row.labels)) return null;
  return row.labels.filter(
    (entry): entry is string => typeof entry === "string",
  );
}

/** Decode `bd label list <id> --json`: an array of bd label strings. */
function decodeLabelList(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  return data.filter((entry): entry is string => typeof entry === "string");
}

interface ParsedRowSnapshot {
  record: Record<string, unknown> | null;
  labels: string[] | null;
  metadata: unknown;
  snapshot: { issue: BdIssue; labels: string[] } | null;
}

const EMPTY_SNAPSHOT: ParsedRowSnapshot = {
  record: null,
  labels: null,
  metadata: null,
  snapshot: null,
};

/**
 * Per-record parsed snapshot cache: a single journal row is inspected by
 * `observe`, `bareCreateRow`, `metadataAtRow`, `labelsAtRow`, `loadMessage`,
 * and `taskEvents`. Caching per object reference avoids re-parsing JSON up to
 * 5x per row without retaining rows after they leave memory.
 */
const parsedRowCache = new WeakMap<BdJournalRecord, ParsedRowSnapshot>();

function parseRowSnapshot(row: BdJournalRecord): ParsedRowSnapshot {
  const cached = parsedRowCache.get(row);
  if (cached !== undefined) return cached;
  let raw: unknown = row.issue;
  if (typeof raw === "string" && raw !== "") {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      parsedRowCache.set(row, EMPTY_SNAPSHOT);
      return EMPTY_SNAPSHOT;
    }
  }
  const record = asRecord(raw);
  if (record === null) {
    parsedRowCache.set(row, EMPTY_SNAPSHOT);
    return EMPTY_SNAPSHOT;
  }
  const labels = Array.isArray(record.labels)
    ? record.labels.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  let metadata: unknown = record.metadata;
  let metadataValid = true;
  if (typeof metadata === "string" && metadata !== "") {
    try {
      metadata = JSON.parse(metadata) as unknown;
    } catch {
      metadataValid = false;
    }
  }
  const issue = decodeIssueRecord(
    record,
    metadataValid ? metadata : record.metadata,
  );
  const parsed: ParsedRowSnapshot = {
    record,
    labels,
    metadata: metadataValid ? metadata : undefined,
    snapshot: issue === null ? null : { issue, labels },
  };
  parsedRowCache.set(row, parsed);
  return parsed;
}

/**
 * The row's own issue snapshot, as a decodable issue with its at-row labels,
 * or null when the row carries none. bd leaves `labels` out of a snapshot
 * whose issue has no label, so an absent list reads as an empty one.
 */
export function snapshotOf(
  row: BdJournalRecord,
): { issue: BdIssue; labels: string[] } | null {
  return parseRowSnapshot(row).snapshot;
}

/**
 * The labels a row's own issue snapshot carries, as bd label strings, or
 * null when the row carries no snapshot. An issue with no label has no
 * `labels` in its snapshot at all, which reads as none.
 */
export function labelsAtRow(row: BdJournalRecord): string[] | null {
  return parseRowSnapshot(row).labels;
}

/**
 * The metadata a row's own snapshot carries, parsed from the journal record,
 * or null when the row attaches none (a write that moved no metadata).
 */
export function metadataAtRow(row: BdJournalRecord): unknown {
  return parseRowSnapshot(row).metadata;
}

/**
 * Whether a create row's own snapshot is bare: it names the issue but
 * carries no metadata — the write's board half has not landed (or never
 * will). A post's create row looks exactly like this in the journal, since
 * the metadata commits in the rows right after; a re-walk that replays the
 * row can only classify it from state the consumer already holds, or by
 * paying an as-now read for the answer it already has.
 */
export function bareCreateRow(row: BdJournalRecord): boolean {
  const snapshot = snapshotOf(row);
  if (snapshot === null) return false;
  return (
    snapshot.issue.metadata === undefined || snapshot.issue.metadata === null
  );
}

export function readChannelRename(
  codec: MetadataCodec,
  metadata: unknown,
): ChannelRenameRecord | null {
  const blob = asRecord(metadata);
  if (blob === null) return null;
  const raw = asRecord(blob[`${codec.namespace}.channel_rename`]);
  if (raw === null) return null;
  if (
    typeof raw.n !== "string" ||
    raw.n === "" ||
    typeof raw.from !== "string" ||
    typeof raw.to !== "string"
  ) {
    return null;
  }
  const by = asRecord(raw.by);
  if (
    by === null ||
    typeof by.actor !== "string" ||
    typeof by.principal !== "string" ||
    (by.profile !== null && typeof by.profile !== "string")
  ) {
    return null;
  }
  return {
    n: raw.n,
    from: raw.from,
    to: raw.to,
    by: {
      actor: by.actor,
      principal: by.principal,
      profile: by.profile,
    },
  };
}

/**
 * The enrichment read behind classification: a row's own snapshot when it
 * serves (the write's exact truth, at no spawn cost), else the issue as it
 * stands now. Anything unreadable — a gone issue, a non-message, a failed
 * read — answers null; none of it throws.
 */
export function createMessageLoader(
  deps: EnrichmentDeps,
): (issueId: string, row?: BdJournalRecord) => Promise<MessageView | null> {
  const authorFor =
    deps.authorFor ?? ((): MessageAuthorIdentity | null => null);
  /** A task root reads as its thread: the record rides the same blob. */
  const attachTask = (view: MessageView, metadata: unknown): void => {
    const taskRecord = taskRecordOf(deps.codec, metadata);
    if (taskRecord === null) return;
    const decoded = deps.codec.decode(metadata);
    if (!decoded.ok || decoded.value.role !== "message") return;
    const task = projectTaskView(decoded.value, taskRecord, null);
    if (task !== null) view.task = task;
  };
  return async (issueId, row) => {
    if (row !== undefined) {
      const snapshot = snapshotOf(row);
      if (snapshot !== null) {
        const view = issueToMessage(snapshot.issue, {
          codec: deps.codec,
          labels: deps.labels,
          authorFor,
          bdLabels: snapshot.labels,
        });
        if (view.ok) {
          attachTask(view.value, snapshot.issue.metadata);
          return view.value;
        }
        if (
          snapshot.issue.metadata !== undefined &&
          snapshot.issue.metadata !== null
        ) {
          // The row's own snapshot is whole and says not-a-message: no
          // as-now read can make this row one.
          return null;
        }
        // A bare create's snapshot: what stands now may already be whole —
        // read it, and its null takes the hold below.
      }
    }
    let shown: BdResult;
    try {
      shown = await deps.transport.run(["show", issueId, "--json"]);
    } catch {
      return null;
    }
    const issue = decodeShowRow(shown.data);
    if (!issue) return null;
    const inlineLabels = showRowLabels(shown.data);
    let bdLabels: string[];
    if (inlineLabels !== null) {
      bdLabels = inlineLabels;
    } else {
      try {
        const listed = await deps.transport.run([
          "label",
          "list",
          issueId,
          "--json",
        ]);
        bdLabels = decodeLabelList(listed.data);
      } catch {
        bdLabels = [];
      }
    }
    const view = issueToMessage(issue, {
      codec: deps.codec,
      labels: deps.labels,
      authorFor,
      bdLabels,
    });
    if (!view.ok) return null;
    attachTask(view.value, issue.metadata);
    return view.value;
  };
}
