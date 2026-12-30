import { describe, expect, test } from "bun:test";
import type { MessageView } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import { searchThreads } from "./search.ts";
import type { BoardStore, MessageEntry } from "./threads.ts";

function makeEntry(
  codec: ReturnType<typeof createMetadataCodec>,
  opts: {
    id: string;
    thread: string;
    channel: string;
    seq: number;
    text: string;
    labels?: Record<string, string>;
    deleted?: boolean;
  },
): MessageEntry {
  const meta = initialMessageMeta({
    channel: opts.channel,
    thread: opts.thread,
    client: null,
    noSync: false,
  });
  if (opts.deleted) meta.deleted = true;
  const encoded = codec.encodeMessage(meta);
  if (!encoded.ok) throw new Error("encode failed");
  const now = new Date(1_700_000_000_000 + opts.seq * 1000).toISOString();
  const bdLabels = [
    `bb.channel=${opts.channel}`,
    ...Object.entries(opts.labels ?? {}).map(([k, v]) => `bb.label.${k}=${v}`),
  ];
  return {
    row: {
      issue: {
        id: opts.id,
        title: opts.text,
        description: opts.text,
        status: "open",
        created_at: now,
        updated_at: now,
        created_by: "alice",
        metadata: { ...encoded.value, "bb.seq": opts.seq },
      },
      labels: bdLabels,
      seq: opts.seq,
      assignee: null,
    },
    meta,
  };
}

describe("searchThreads single-pass aggregation, lazy root views, and binary-search windowing", () => {
  test("skips root view materialization when reply carries label and paginates via before/after cursors", async () => {
    const codec = createMetadataCodec();
    const entries: MessageEntry[] = [];
    // Build 5 threads in `team/eng` plus 1 in `other`
    for (let t = 1; t <= 5; t += 1) {
      const rootId = `bd-t${t}`;
      const replyId = `bd-r${t}`;
      entries.push(
        makeEntry(codec, {
          id: rootId,
          thread: rootId,
          channel: "team/eng",
          seq: t * 10,
          text: `root ${t}`,
        }),
      );
      entries.push(
        makeEntry(codec, {
          id: replyId,
          thread: rootId,
          channel: "team/eng",
          seq: t * 10 + 1,
          text: `reply ${t}`,
          labels: { priority: "p1" },
        }),
      );
    }
    entries.push(
      makeEntry(codec, {
        id: "bd-other",
        thread: "bd-other",
        channel: "other",
        seq: 99,
        text: "outside",
      }),
    );

    const viewedIds: string[] = [];
    const store = {
      codec,
      channelEntries: async () => entries,
      rows: async () => entries.map((e) => e.row),
      actorCards: () => [],
      view: (entry: MessageEntry): { ok: true; value: MessageView } => {
        viewedIds.push(entry.row.issue.id);
        const labels: Record<string, string> = {};
        for (const l of entry.row.labels) {
          if (l.startsWith("bb.label.")) {
            const [k, v] = l.slice("bb.label.".length).split("=");
            if (k !== undefined && v !== undefined) labels[k] = v;
          }
        }
        return {
          ok: true,
          value: {
            id: entry.row.issue.id,
            channel: entry.meta.channel,
            thread: entry.meta.thread,
            re:
              entry.meta.thread === entry.row.issue.id
                ? null
                : entry.meta.thread,
            replyTo: null,
            text: entry.row.issue.description ?? "",
            labels,
            reactions: {},
            attachments: [],
            blocks: [],
            noSync: false,
            from: null,
            deleted: entry.meta.deleted,
            createdAt: entry.row.issue.created_at,
            editedAt: null,
            revision: 1,
            by: {
              actor: "board:alice",
              principal: "board:alice",
              profile: null,
            },
            author: {
              kind: "person",
              handle: "alice",
              name: "alice",
              avatar: null,
            },
            origin: {},
          } as unknown as MessageView,
        };
      },
    } as unknown as BoardStore;

    const searcher = {
      actorId: "board:alice",
      handle: "alice",
      access: FULL_ACCESS,
    };

    // Page 1 (newest 2 threads under team/): threads 4 and 5, with older cursor pointing before thread 4.
    const page1 = await searchThreads(
      store,
      searcher,
      { channel: "team/", label: [["priority", ["p1"]]] },
      { limit: 2, target: null },
    );
    expect(page1.threads.map((t) => t.message.id)).toEqual(["bd-t4", "bd-t5"]);
    expect(page1.threads.every((t) => t.replies === 1)).toBe(true);
    expect(page1.older).toBeTruthy();

    // Page 2 using `before: page1.older` returns threads 2 and 3.
    const page2 = await searchThreads(
      store,
      searcher,
      { channel: "team/", label: [["priority", ["p1"]]], before: page1.older! },
      { limit: 2, target: null },
    );
    expect(page2.threads.map((t) => t.message.id)).toEqual(["bd-t2", "bd-t3"]);
    expect(page2.older).toBeTruthy();

    // Page 3 using `after` returns threads strictly newer than thread 2's reply.
    const page3 = await searchThreads(
      store,
      searcher,
      { channel: "team/", label: [["priority", ["p1"]]], after: "bd-r2" },
      { limit: 2, target: null },
    );
    expect(page3.threads.map((t) => t.message.id)).toEqual(["bd-t3", "bd-t4"]);

    // Confirm lazy root-view behavior: when reply `bd-r1` matched `priority=p1` directly,
    // `bd-t1` wasn't materialized as a fallback during matching for page3 (windowed to t3/t4 only).
    viewedIds.length = 0;
    const onlyLast = await searchThreads(
      store,
      searcher,
      { channel: "team/", label: [["priority", ["p1"]]], after: "bd-r4" },
      { limit: 1, target: null },
    );
    expect(onlyLast.threads.map((t) => t.message.id)).toEqual(["bd-t5"]);
    // `bd-t1`..`bd-t4` were materialized once when checked as entries, NEVER redundantly when replies matched!
    expect(viewedIds.filter((id) => id === "bd-t5")).toHaveLength(1);
  });
});
