import { describe, expect, test } from "bun:test";
import { FULL_ACCESS } from "@vercel/board/access";
import { createLabels } from "../model/labels.ts";
import { issueToMessage } from "../model/message.ts";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import type { BdIssue } from "../model/types.ts";
import { searchThreads, type Searcher } from "./search.ts";
import type { BoardStore, MessageEntry } from "./threads.ts";

describe("searchThreads lazy view materialization and short-circuiting", () => {
  const codec = createMetadataCodec();
  const labels = createLabels({ namespace: codec.namespace });
  const searcher: Searcher = {
    actorId: "vercel:user:alice",
    handle: "alice",
    access: FULL_ACCESS,
  };

  function makeSyntheticStore(threadCount: number, repliesPerThread: number) {
    const entries: MessageEntry[] = [];
    let seq = 1;
    for (let t = 1; t <= threadCount; t += 1) {
      const rootId = `bd-root-${t}`;
      const rootMeta = initialMessageMeta({
        channel: "eng",
        thread: rootId,
        client: null,
        noSync: false,
      });
      const rootEncoded = codec.encodeMessage(rootMeta);
      if (!rootEncoded.ok) throw new Error("encode failed");
      const rootIssue: BdIssue = {
        id: rootId,
        title: `Thread ${t}`,
        description: `Root message ${t} with \`\`\`board:note@1\n{"n":${t}}\n\`\`\``,
        status: "open",
        issue_type: "task",
        created_at: "2026-12-29T00:00:00Z",
        updated_at: "2026-12-29T00:00:00Z",
        created_by: "alice",
        metadata: { ...rootEncoded.value, "bb.seq": seq },
      };
      entries.push({
        row: {
          issue: rootIssue,
          labels: ["bb.channel=eng", t % 2 === 0 ? "tier=prod" : "tier=dev"],
          seq,
          assignee: null,
        },
        meta: rootMeta,
      });
      seq += 1;

      for (let r = 1; r <= repliesPerThread; r += 1) {
        const replyId = `bd-reply-${t}-${r}`;
        const replyMeta = initialMessageMeta({
          channel: "eng",
          thread: rootId,
          parent: rootId,
          after: null,
          client: null,
          noSync: false,
        });
        const replyEncoded = codec.encodeMessage(replyMeta);
        if (!replyEncoded.ok) throw new Error("encode failed");
        const replyIssue: BdIssue = {
          id: replyId,
          title: `Reply ${t}.${r}`,
          description:
            t === threadCount - 1 && r === 1
              ? "Deploy NEEDLE match in first reply"
              : `Reply ${r} in thread ${t}`,
          status: "open",
          issue_type: "task",
          created_at: "2026-12-29T00:01:00Z",
          updated_at: "2026-12-29T00:01:00Z",
          created_by: "alice",
          metadata: { ...replyEncoded.value, "bb.seq": seq },
        };
        entries.push({
          row: {
            issue: replyIssue,
            labels: ["bb.channel=eng"],
            seq,
            assignee: null,
          },
          meta: replyMeta,
        });
        seq += 1;
      }
    }

    let viewCalls = 0;
    let actorCardCalls = 0;
    const store = {
      codec,
      channelEntries: async () => entries,
      rows: async () => entries.map((e) => e.row),
      entryById: async (id: string) =>
        entries.find((e) => e.row.issue.id === id) ?? null,
      actorCards: () => {
        actorCardCalls += 1;
        return [];
      },
      view: (entry: MessageEntry) => {
        viewCalls += 1;
        return issueToMessage(entry.row.issue, {
          codec,
          labels,
          authorFor: () => ({
            by: {
              actor: "vercel:user:alice",
              principal: "vercel:user:alice",
              profile: null,
            },
            view: {
              id: "vercel:user:alice",
              kind: "person",
              handle: "alice",
              name: "Alice",
              avatar: null,
            },
          }),
          bdLabels: entry.row.labels,
        });
      },
    } as unknown as BoardStore;

    return {
      store,
      totalMessages: entries.length,
      counts: () => ({ viewCalls, actorCardCalls }),
      resetCounts: () => {
        viewCalls = 0;
        actorCardCalls = 0;
      },
    };
  }

  test("unfiltered channel page materializes views only for windowed root + last messages and skips actorCards", async () => {
    // 40 threads * 11 messages = 440 total messages; limit = 5 -> at most 10 views needed
    const { store, totalMessages, counts, resetCounts } = makeSyntheticStore(
      40,
      10,
    );
    expect(totalMessages).toBe(440);

    const page = await searchThreads(
      store,
      searcher,
      { channel: "eng" },
      { limit: 5, target: null },
    );
    expect(page.threads).toHaveLength(5);
    expect(page.threads[0]?.message.id).toBe("bd-root-36");
    expect(page.threads[4]?.message.id).toBe("bd-root-40");
    expect(page.threads[4]?.replies).toBe(10);
    expect(page.threads[4]?.last?.id).toBe("bd-reply-40-10");
    expect(page.older).not.toBeNull();

    // Materialized strictly 2 * limit = 10 views instead of all 440, and 0 actorCards() parses
    expect(counts()).toEqual({ viewCalls: 10, actorCardCalls: 0 });

    // Text search rejects non-matching messages without materializing their MessageViews
    resetCounts();
    const searched = await searchThreads(
      store,
      searcher,
      { channel: "eng", text: "needle" },
      { limit: 5, target: null },
    );
    expect(searched.threads).toHaveLength(1);
    expect(searched.threads[0]?.message.id).toBe("bd-root-39");
    expect(searched.threads[0]?.replies).toBe(10);
    expect(searched.threads[0]?.last?.id).toBe("bd-reply-39-10");
    expect(searched.older).toBeNull();
    expect(counts()).toEqual({ viewCalls: 2, actorCardCalls: 0 });

    // Label search short-circuits remaining replies once root matches
    resetCounts();
    const labeled = await searchThreads(
      store,
      searcher,
      { channel: "eng", label: [["tier", ["prod"]]] },
      { limit: 3, target: null },
    );
    expect(labeled.threads).toHaveLength(3);
    expect(labeled.threads.map((t) => t.message.id)).toEqual([
      "bd-root-36",
      "bd-root-38",
      "bd-root-40",
    ]);
    // 20 prod threads short-circuit after root (20 root views), 20 dev threads inspect 11 msgs (220),
    // plus 3 last-reply views for the 3 windowed prod threads = 243 (< 440) and 0 actorCards()
    expect(counts().viewCalls).toBe(243);
    expect(counts().actorCardCalls).toBe(0);
  });
});
