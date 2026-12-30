import { createHash } from "node:crypto";
import type { MessageView } from "@vercel/board";
import type { BdJournalRecord } from "../../bd/transport.ts";
import { issueToMessage } from "../../model/message.ts";
import type { LabelsApi, MetadataCodec } from "../../model/types.ts";
import { readMove, readMv } from "../../tasks/record.ts";
import { metadataAtRow, readChannelRename, snapshotOf } from "./snapshot.ts";
import type {
  HistoryEntry,
  MessageHistory,
  MoveLedger,
  PriorState,
} from "./types.ts";

/**
 * Maximum text length stored directly in `PriorState.text` (tagged with `r:`)
 * instead of SHA-256 hashing (tagged with `h:`), skipping `crypto.createHash`
 * on common short messages while bounding memory for large bodies.
 */
const INLINE_TEXT_MAX = 128;

export function digestText(text: string): string {
  if (text.length <= INLINE_TEXT_MAX) return `r:${text}`;
  return `h:${createHash("sha256").update(text).digest("base64")}`;
}

export function stateOf(view: MessageView): PriorState {
  return {
    id: view.id,
    thread: view.thread,
    deleted: view.deleted,
    revision: view.revision,
    labels: view.labels,
    reactions: view.reactions,
    text: digestText(view.text),
  };
}

/**
 * The move ledger: where each stamped move's nonce was first seen, per
 * issue, so the journal's own rows decide who speaks a move — not the page
 * a reader happens to walk.
 *
 * bd journals one multi-part write as a record per changed field, and the
 * rows of a write carry the metadata AS IT STOOD when that field changed:
 * the label rows of write N wear write N-1's whole state — its stamped
 * move included, nonce-paired and all. The move a reader must hear is the
 * write's OWN word, stamped in its trailing write (see `stampMove` in
 * src/routes/tasks.ts): the first journal row that carries the nonce. That
 * row speaks the move; every later row wearing it — however nonce-paired —
 * repeats what the journal already said, and says it to readers whose
 * cursor sits past the first saying.
 */
export function createMoveLedger(codec: MetadataCodec): MoveLedger {
  /** issueId → nonce → the seq of the first row seen carrying it. */
  const firsts = new Map<string, Map<string, number>>();
  function claim(issueId: string, nonce: string, seq: number): boolean {
    let own = firsts.get(issueId);
    if (own === undefined) {
      own = new Map<string, number>();
      firsts.set(issueId, own);
    }
    const seen = own.get(nonce);
    if (seen === undefined) {
      own.set(nonce, seq);
      return true;
    }
    return seen === seq;
  }
  return {
    claim,
    observe(row: BdJournalRecord): void {
      const metadata = metadataAtRow(row);
      const move = readMove(codec, metadata);
      if (move !== null) claim(row.issueId, move.n, row.seq);
      const rename = readChannelRename(codec, metadata);
      if (rename !== null) claim(row.issueId, `rename:${rename.n}`, row.seq);
    },
  };
}

/** Structural equality for PriorState without allocating key arrays or JSON. */
function priorStateEqual(a: PriorState | null, b: PriorState | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (
    a.id !== b.id ||
    a.thread !== b.thread ||
    a.deleted !== b.deleted ||
    a.revision !== b.revision ||
    a.text !== b.text
  ) {
    return false;
  }
  if (a.labels !== b.labels) {
    let aLabelCount = 0;
    for (const k in a.labels) {
      if (!Object.hasOwn(a.labels, k)) continue;
      aLabelCount += 1;
      if (a.labels[k] !== b.labels[k]) return false;
    }
    let bLabelCount = 0;
    for (const k in b.labels) {
      if (Object.hasOwn(b.labels, k)) bLabelCount += 1;
    }
    if (aLabelCount !== bLabelCount) return false;
  }
  if (a.reactions !== b.reactions) {
    let aReactCount = 0;
    for (const k in a.reactions) {
      if (!Object.hasOwn(a.reactions, k)) continue;
      aReactCount += 1;
      const av = a.reactions[k];
      const bv = b.reactions[k];
      if (av === undefined || bv === undefined || av.length !== bv.length) {
        return false;
      }
      for (let j = 0; j < av.length; j += 1) {
        if (av[j] !== bv[j]) return false;
      }
    }
    let bReactCount = 0;
    for (const k in b.reactions) {
      if (Object.hasOwn(b.reactions, k)) bReactCount += 1;
    }
    if (aReactCount !== bReactCount) return false;
  }
  return true;
}

export function createMessageHistory(deps: {
  codec: MetadataCodec;
  labels: LabelsApi;
}): MessageHistory {
  const entries = new Map<string, HistoryEntry[]>();
  let through = 0;
  const noAuthor = () => null;
  return {
    get through() {
      return through;
    },
    observe(row) {
      if (row.seq <= through) return;
      through = row.seq;
      const snapshot = snapshotOf(row);
      if (snapshot === null) return;
      const own = entries.get(row.issueId);
      const last = own !== undefined ? own[own.length - 1] : undefined;
      const read = issueToMessage(snapshot.issue, {
        codec: deps.codec,
        labels: deps.labels,
        authorFor: noAuthor,
        bdLabels: snapshot.labels,
      });
      let entry: HistoryEntry;
      if (read.ok) {
        const metadata = snapshot.issue.metadata;
        entry = {
          seq: row.seq,
          setup:
            last?.setup === true &&
            readMv(deps.codec, metadata) !== null &&
            readMove(deps.codec, metadata) === null,
          state: stateOf(read.value),
        };
      } else if (row.op === "create") {
        entry = { seq: row.seq, setup: true, state: null };
      } else {
        return;
      }
      if (
        last !== undefined &&
        last.setup === entry.setup &&
        priorStateEqual(last.state, entry.state)
      ) {
        return;
      }
      if (own === undefined) entries.set(row.issueId, [entry]);
      else own.push(entry);
    },
    before(issueId, seq) {
      const own = entries.get(issueId);
      if (own === undefined || own.length === 0) return null;
      if (own[own.length - 1]!.seq < seq) return own[own.length - 1]!;
      let lo = 0;
      let hi = own.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (own[mid]!.seq < seq) lo = mid + 1;
        else hi = mid;
      }
      return lo > 0 ? own[lo - 1]! : null;
    },
  };
}
