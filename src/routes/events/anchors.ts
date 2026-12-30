/**
 * Cursor error constructors and `after` anchor resolution for
 * `src/routes/events.ts`.
 */
import { HttpError, type MessageView } from "@vercel/board";
import type { Access } from "@vercel/board/access";
import {
  decodeEventCursor,
  decodeMessageCursor,
  decodeOlderCursor,
} from "../../model/cursors.ts";
import type { EventRouteTransport } from "../events.ts";

export function invalidAfter(raw: string): HttpError {
  return new HttpError(
    400,
    "invalid_cursor",
    `after: ${JSON.stringify(raw)} is not an events cursor`,
    { hint: "pass the cursor a previous events page answered" },
  );
}

/** A cursor past everything the journal holds: another journal's. */
export function aheadOfJournal(cursor: string, head: number): HttpError {
  return new HttpError(
    400,
    "invalid_cursor",
    `after: ${JSON.stringify(cursor)} is past the newest event this board has (${head}): it came from another journal`,
    {
      hint: "re-baseline: read the feed without `after` and continue from the cursor it answers",
    },
  );
}

/** The typed re-baseline answer when retention has cut below a cursor. */
export function truncatedAnswer(
  cursor: string,
  floor: number,
  _head: number | null,
): HttpError {
  return new HttpError(
    400,
    "invalid_cursor",
    `the events journal was truncated below ${JSON.stringify(cursor)}: records under seq ${floor} are gone`,
    {
      hint: "re-baseline: read the feed without `after` (or from its head) and continue from the cursor it answers",
    },
  );
}

/**
 * Where a journal row's op places it on the feed, for anchor resolution: a
 * message's post is its create row, so reading "after this message" means
 * reading rows past that row's seq.
 */
export function createAnchorResolver(
  transport: EventRouteTransport,
  loadMessage: (issueId: string) => Promise<MessageView | null>,
  sharedPostSeqs?: Map<string, number>,
): (raw: string, access?: Access) => Promise<string> {
  /** issue id → the seq of its create row, for every create row scanned. */
  const postSeqs = sharedPostSeqs ?? new Map<string, number>();
  /** The newest journal seq the placement scan has already read. */
  let scanned = 0;

  /**
   * The seq a message's post sits at, found by scanning the journal for its
   * create row. A message whose create row is gone (a pruned journal) or was
   * never journaled re-baselines the feed to its start: the rows it wanted
   * may be gone too, and the retained ones are what this board can serve.
   */
  async function postSeqOf(issueId: string): Promise<string> {
    for (;;) {
      const placed = postSeqs.get(issueId);
      if (placed !== undefined) return String(placed);
      const page = await transport.tailEvents(String(scanned));
      if (page.kind === "disabled") break;
      if (page.kind === "truncated") {
        // The floor is the oldest record still kept: the scan resumes at it.
        scanned = Math.max(scanned, page.floor - 1);
        continue;
      }
      // Every create row is placed, not just the one asked for: the scan
      // never comes back to a row it has passed.
      for (const row of page.events) {
        if (row.op === "create" && !postSeqs.has(row.issueId)) {
          postSeqs.set(row.issueId, row.seq);
        }
      }
      scanned = Math.max(scanned, Number(page.cursor));
      if (page.events.length === 0 && !postSeqs.has(issueId)) break;
    }
    return "0";
  }

  /**
   * Resolve one `after` in either form the protocol takes: a journal seq, an
   * empty messages page's boundary (from the feed's start), or a message id
   * on this board (past its post). Anything else is a hostile cursor.
   */
  return async (raw: string, access?: Access): Promise<string> => {
    const asSeq = decodeEventCursor(raw);
    if (asSeq.ok) return String(asSeq.value);
    const asBoundary = decodeOlderCursor(raw);
    const id = asBoundary.ok ? asBoundary.value.id : raw;
    if (!asBoundary.ok) {
      const asMessage = decodeMessageCursor(raw);
      if (!asMessage.ok) throw invalidAfter(raw);
    }
    if (id === "0") return "0";
    // The read behind `loadMessage` swallows bd failures as nulls (the
    // enrichment contract), so one slow spawn must not read as a hostile
    // cursor: a well-formed poll would 400 on a hiccup. Retry briefly
    // before declaring the id names nothing — a cursor that names
    // nothing stays null across every attempt.
    for (let attempt = 0; ; attempt += 1) {
      const loaded = await loadMessage(id);
      if (loaded !== null) {
        if (access !== undefined && !access.readable(loaded.channel)) {
          throw invalidAfter(raw);
        }
        break;
      }
      if (attempt >= 2) throw invalidAfter(raw);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return postSeqOf(id);
  };
}
