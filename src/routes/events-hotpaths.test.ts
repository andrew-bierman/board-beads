import { describe, expect, test } from "bun:test";
import type { SelfCaller } from "@vercel/board";
import type { BdEventsPage, BdJournalRecord } from "../bd/transport.ts";
import { createLabels } from "../model/labels.ts";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import { createEventRoutes, type EventRouteTransport } from "./events.ts";

const CALLER: SelfCaller = { self: "alice", origin: {} };

function makePostedRow(
  codec: ReturnType<typeof createMetadataCodec>,
  seq: number,
  id: string,
  channel: string,
  text: string,
): BdJournalRecord {
  const meta = initialMessageMeta({
    channel,
    thread: id,
    client: null,
    noSync: false,
  });
  const encoded = codec.encodeMessage(meta);
  if (!encoded.ok) throw new Error("encode failed");
  const now = new Date().toISOString();
  return {
    seq,
    ts: now,
    op: "create",
    issueId: id,
    actor: "alice",
    issue: {
      id,
      title: text,
      description: text,
      status: "open",
      created_at: now,
      updated_at: now,
      created_by: "alice",
      labels: [`bb.channel=${channel}`],
      metadata: { ...encoded.value, "bb.seq": seq },
    },
  };
}

describe("events route hot paths", () => {
  test("after-less events() skips redundant tailEvents spawn after poller.tick() and wakes cleanly on writes", async () => {
    const codec = createMetadataCodec();
    const labels = createLabels({ namespace: codec.namespace });
    const rows: BdJournalRecord[] = [
      makePostedRow(codec, 1, "bd-1", "dev", "initial"),
    ];
    let tailCalls = 0;
    let actorCardsCalls = 0;
    const writeListeners = new Set<() => void>();

    const transport: EventRouteTransport = {
      run: async () => ({ data: [], raw: "[]" }),
      tailEvents: async (cursor: string): Promise<BdEventsPage> => {
        tailCalls += 1;
        const since = Number(cursor) || 0;
        const slice = rows.filter((r) => r.seq > since);
        const head = rows[rows.length - 1]?.seq ?? since;
        return { kind: "records", cursor: String(head), events: slice };
      },
      onWrite: (fn) => {
        writeListeners.add(fn);
        return () => {
          writeListeners.delete(fn);
        };
      },
    };

    const { events, poller } = createEventRoutes({
      transport,
      codec,
      labels,
      cadenceMs: 200,
      actorCards: () => {
        actorCardsCalls += 1;
        return [];
      },
    });
    poller.start();
    try {
      // Wait for initial start tick to settle, then reset counter.
      await poller.tick();
      tailCalls = 0;

      // After-less zero-wait call ticks poller once (1 tailEvents) and skips redundant readPage tail.
      const headRes = await events(
        CALLER,
        { wait: 0 },
        new AbortController().signal,
      );
      expect(headRes).toEqual({ events: [], cursor: "1" });
      expect(tailCalls).toBe(1);
      expect(actorCardsCalls).toBe(0);

      // After-less long-poll parks directly on waitBeyond and reuses poller ring buffer on wake.
      tailCalls = 0;
      const waiting = events(
        CALLER,
        { channel: "dev", wait: 5 },
        new AbortController().signal,
      );
      await new Promise((r) => setTimeout(r, 15));
      rows.push(makePostedRow(codec, 2, "bd-2", "dev", "live update"));
      for (const listener of writeListeners) listener();
      const delivered = await waiting;
      expect(delivered.cursor).toBe("2");
      expect(delivered.events).toHaveLength(1);
      expect(delivered.events[0]?.message?.text).toBe("live update");
      // 1 tail for initial poller.tick() + 1 tail for woken poller cycle; readPage reused ring buffer!
      expect(tailCalls).toBe(2);
      // Plain channel filter never invokes actorCards().
      expect(actorCardsCalls).toBe(0);
    } finally {
      await poller.stop();
    }
  });

  test("aborting during a transient transport failure exits retry backoff immediately", async () => {
    const codec = createMetadataCodec();
    const labels = createLabels({ namespace: codec.namespace });
    const transport: EventRouteTransport = {
      run: async () => ({ data: [], raw: "[]" }),
      tailEvents: async () => {
        throw new Error("transient tracker failure");
      },
    };
    const { events, poller } = createEventRoutes({
      transport,
      codec,
      labels,
      cadenceMs: 5_000,
    });
    const ac = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => ac.abort(), 30);
    const res = await events(CALLER, { after: "0", wait: 10 }, ac.signal);
    const elapsedMs = Date.now() - startedAt;
    expect(res.events).toEqual([]);
    expect(elapsedMs).toBeLessThan(1_000);
    await poller.stop();
  });
});
