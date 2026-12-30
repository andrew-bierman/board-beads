import { describe, expect, test } from "bun:test";
import { createLabels } from "../../model/labels.ts";
import { issueToMessage, probeRepliesTo } from "../../model/message.ts";
import {
  createMetadataCodec,
  initialMessageMeta,
} from "../../model/metadata.ts";
import { resolveFeedSeq } from "./helpers.ts";
import { createBoardStore } from "./store.ts";
import type { BoardStore, MessageEntry } from "./types.ts";

describe("threads store & message hot paths", () => {
  test("issueToMessage with decodedMeta skips redundant codec.decode and preserves output", () => {
    const codec = createMetadataCodec();
    const labels = createLabels();
    const meta = initialMessageMeta({ channel: "dev", thread: "m-1" });
    const encoded = codec.encodeMessage(meta);
    if (!encoded.ok) throw new Error("encode failed");

    let decodeCalls = 0;
    const countingCodec = {
      ...codec,
      decode(raw: unknown) {
        decodeCalls += 1;
        return codec.decode(raw);
      },
    };
    const issue = {
      id: "m-1",
      title: "hello",
      description: "hello world",
      status: "open",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      created_by: "alice",
      metadata: encoded.value,
    };

    const baseline = issueToMessage(issue, {
      codec: countingCodec,
      labels,
      authorFor: () => null,
      bdLabels: ["bb.channel=dev", "priority=high"],
    });
    expect(decodeCalls).toBe(1);

    decodeCalls = 0;
    const fast = issueToMessage(issue, {
      codec: countingCodec,
      labels,
      authorFor: () => null,
      bdLabels: ["bb.channel=dev", "priority=high"],
      decodedMeta: meta,
    });
    expect(decodeCalls).toBe(0);
    expect(fast).toEqual(baseline);
  });

  test("probeRepliesTo cleans up both throwaway issues in a single delete call", async () => {
    const calls: string[][] = [];
    let next = 1;
    const res = await probeRepliesTo(async (args) => {
      calls.push([...args]);
      if (args[0] === "create") {
        const id = `probe-${next}`;
        next += 1;
        return { code: 0, stdout: `${id}\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(res).toEqual({ repliesTo: true });
    const deleteCalls = calls.filter((c) => c[0] === "delete");
    expect(deleteCalls).toEqual([["delete", "probe-2", "probe-1", "--force"]]);
  });

  test("store caches authorForSlug and actorCards and refreshes on assignment updates", () => {
    const store = createBoardStore({ dir: "/nonexistent-test-dir" });
    const cardA = {
      actor: "alice",
      actorId: "board:principal:alice",
      principal: "board:principal:alice",
      profile: null,
      kind: "human",
      handle: "alice",
      name: "Alice",
      avatar: null,
    };
    const cardB = {
      ...cardA,
      name: "Alice Updated",
    };

    store.state().assignments = {
      principals: {
        "board:principal:alice": "alice",
        "card:alice": JSON.stringify(cardA),
      },
    };
    const first = store.authorForSlug("alice");
    const second = store.authorForSlug("alice");
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(store.actorCards().map((c) => c.name)).toEqual(["Alice"]);

    store.state().assignments = {
      principals: {
        "board:principal:alice": "alice",
        "card:alice": JSON.stringify(cardB),
      },
    };
    const updated = store.authorForSlug("alice");
    expect(updated?.view.name).toBe("Alice Updated");
    expect(store.actorCards().map((c) => c.name)).toEqual(["Alice Updated"]);
  });

  test("resolveFeedSeq resolves an in-channel cursor from loaded entries without spawning entryById", async () => {
    let entryByIdCalls = 0;
    const fakeStore = {
      entryById: async () => {
        entryByIdCalls += 1;
        return null;
      },
    } as unknown as BoardStore;
    const entries: MessageEntry[] = [
      {
        row: {
          issue: { id: "bd-1", title: "a", status: "open" },
          labels: [],
          seq: 10,
          assignee: null,
        },
        meta: initialMessageMeta({ channel: "dev", thread: "bd-1" }),
      },
      {
        row: {
          issue: { id: "bd-2", title: "b", status: "open" },
          labels: [],
          seq: 25,
          assignee: null,
        },
        meta: initialMessageMeta({ channel: "dev", thread: "bd-2" }),
      },
    ];

    const seq = await resolveFeedSeq(fakeStore, "bd-2", "dev", entries);
    expect(seq).toBe(25);
    expect(entryByIdCalls).toBe(0);
  });
});
