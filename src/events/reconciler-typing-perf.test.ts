import { describe, expect, test } from "bun:test";
import type { Caller } from "@vercel/board";
import { createMetadataCodec } from "../model/metadata.ts";
import {
  decodeActorCursor,
  encodeActorCursor,
  mentionsIn,
  pageActors,
} from "../model/profiles.ts";
import type { BoardStore } from "../routes/threads.ts";
import { createTypingRoutes } from "../routes/typing.ts";
import { createLeaseTimers } from "../tasks/leases.ts";
import { decodeTaskRecord, holdableByEdit } from "../tasks/record.ts";
import { createEventPoller } from "./poller.ts";
import { createReconciler } from "./reconciler.ts";

describe("reconciler, typing, and profiles hot paths", () => {
  test("reconciler ignores key-order and stamp-only metadata differences and detects real edits", async () => {
    const codec = createMetadataCodec();
    let rows: Record<string, unknown>[] = [
      {
        id: "bd-1",
        title: "hello",
        description: "initial body",
        status: "open",
        assignee: "",
        labels: ["b=2", "a=1"],
        metadata: {
          "bb.role": "message",
          "bb.channel": "ops",
          "bb.version": 1,
          nested: { z: true, a: [1, { y: "two", x: null }] },
        },
      },
    ];
    const writes: string[][] = [];
    const reconciler = createReconciler({
      codec,
      systemActor: "board-beads",
      poller: {
        failing: false,
        onRecord: () => () => undefined,
        tick: async () => undefined,
      },
      read: async () => ({
        code: 0,
        stdout: "",
        stderr: "",
        raw: "",
        data: rows,
      }),
      run: async (args) => {
        writes.push(args);
        return { code: 0, stdout: "", stderr: "", raw: "", data: null };
      },
    });

    // Pass 1 primes baseline.
    expect(await reconciler.tick()).toBe(0);
    expect(writes).toHaveLength(0);

    // Reordered keys, reordered labels, and an added `bb.rc: changed` stamp must match baseline.
    rows = [
      {
        id: "bd-1",
        title: "hello",
        description: "initial body",
        status: "open",
        assignee: "",
        labels: ["a=1", "b=2"],
        metadata: {
          nested: { a: [1, { x: null, y: "two" }], z: true },
          "bb.version": 1,
          "bb.channel": "ops",
          "bb.role": "message",
          "bb.rc": { op: "changed", n: "ignored" },
        },
      },
    ];
    expect(await reconciler.tick()).toBe(0);
    expect(writes).toHaveLength(0);

    // Out-of-band description edit stands across SETTLE_MS and stamps once.
    rows = [{ ...rows[0]!, description: "edited out of band" }];
    expect(await reconciler.tick()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    expect(await reconciler.tick()).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toBe("update");
    expect(writes[0]?.[1]).toBe("bd-1");
  });

  test("reconciler does not stamp a write the backend made before the poller's first read", async () => {
    const codec = createMetadataCodec();
    let rows: Record<string, unknown>[] = [];
    let journalRows: {
      seq: number;
      ts: string;
      op: string;
      issueId: string;
      actor: string;
      issue: Record<string, unknown>;
    }[] = [];
    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const probeInFlight = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let firstTail = true;

    const poller = createEventPoller({
      cadenceMs: 60_000,
      loadMessage: async () => null,
      tail: async (cursor) => {
        if (firstTail) {
          firstTail = false;
          probeStarted();
          await probeGate;
        }
        const since = Number(cursor);
        const events = journalRows.filter((row) => row.seq > since);
        const head = journalRows.at(-1)?.seq ?? since;
        return { kind: "records", events, cursor: String(head) };
      },
    });

    const writes: string[][] = [];
    const reconciler = createReconciler({
      codec,
      systemActor: "board-beads",
      poller,
      intervalMs: 60_000,
      read: async () => ({
        code: 0,
        stdout: "",
        stderr: "",
        raw: "",
        data: rows,
      }),
      run: async (args) => {
        writes.push(args);
        return { code: 0, stdout: "", stderr: "", raw: "", data: null };
      },
    });

    try {
      poller.start();
      await probeInFlight;
      reconciler.start();
      // Let reconciler's initial pass start while the poller probe is still in flight.
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Backend writes post 0 and reacts to it before the poller's probe finishes.
      const postWithReaction = {
        id: "bd-1",
        title: "post 0",
        description: "post 0",
        status: "open",
        assignee: "",
        labels: [],
        metadata: {
          "bb.role": "message",
          "bb.channel": "ops",
          "bb.reactions": { eyes: ["board:client"] },
          "bb.revision": 1,
          "bb.version": 2,
        },
      };
      rows = [postWithReaction];
      journalRows = [
        {
          seq: 1,
          ts: "2026-01-01T00:00:00Z",
          op: "create",
          issueId: "bd-1",
          actor: "board:client",
          issue: {
            ...postWithReaction,
            metadata: {
              "bb.role": "message",
              "bb.channel": "ops",
              "bb.version": 1,
            },
          },
        },
        {
          seq: 2,
          ts: "2026-01-01T00:00:00Z",
          op: "update",
          issueId: "bd-1",
          actor: "board:client",
          issue: postWithReaction,
        },
      ];

      // Now the initial probe finishes and returns both rows, advancing checkpoint to 2.
      releaseProbe();
      await reconciler.tick();
      await poller.tick();

      // Two passes spaced past SETTLE_MS must not stamp the backend's own write.
      await reconciler.tick();
      await new Promise((resolve) => setTimeout(resolve, 1_050));
      expect(await reconciler.tick()).toBe(0);
      expect(writes).toEqual([]);
    } finally {
      reconciler.stop();
      await poller.stop();
    }
  });

  test("typing routes share unfiltered cursor cache, track earliest expiry, and clear on post", async () => {
    const postListeners = new Set<
      (ev: { message: { id: string; thread: string }; actorId: string }) => void
    >();
    const fakeEntry: NonNullable<Awaited<ReturnType<BoardStore["entryById"]>>> =
      {
        row: {
          issue: { id: "msg-1" },
          labels: [],
          seq: 1,
          assignee: null,
        },
        meta: {
          role: "message",
          channel: "ops/sub",
          thread: "msg-1",
          parent: null,
          after: null,
          client: null,
          from: null,
          origin: null,
          noSync: false,
          version: 1,
          revision: 1,
          editedAt: null,
          deleted: false,
          reactions: {},
          external: {},
          epoch: 0,
          claim: null,
        },
      };
    const fakeStore = {
      ensureReady: async () => undefined,
      entryById: async (id: string) => (id === "msg-1" ? fakeEntry : null),
      onMessagePosted: (fn: (ev: never) => void) => {
        postListeners.add(fn as never);
        return () => postListeners.delete(fn as never);
      },
      onChannelRenamed: () => () => undefined,
    } as unknown as BoardStore;

    const { routes, stop } = createTypingRoutes({ store: fakeStore });
    const caller = { self: null } as unknown as Caller;
    try {
      const signal = new AbortController().signal;
      await routes.typing(
        caller,
        {
          id: "msg-1",
          status: "drafting",
          lease: 5,
        },
        signal,
      );
      const unfiltered1 = await routes.listTyping(
        caller,
        {},
        new AbortController().signal,
      );
      const unfiltered2 = await routes.listTyping(
        caller,
        { channel: "ops/" },
        new AbortController().signal,
      );
      expect(unfiltered1.typing).toHaveLength(1);
      expect(unfiltered1.cursor).toBe(unfiltered2.cursor);

      for (const notify of postListeners) {
        notify({
          message: { id: "msg-2", thread: "msg-1" },
          actorId: "board:client",
        });
      }
      const cleared = await routes.listTyping(
        caller,
        {},
        new AbortController().signal,
      );
      expect(cleared.typing).toEqual([]);
      expect(cleared.cursor).not.toBe(unfiltered1.cursor);
    } finally {
      stop();
    }
  });

  test("encodeActorCursor, decodeActorCursor, mentionsIn, and task record helpers preserve edge cases", () => {
    for (const id of [
      "a",
      "vercel:user:u_1+claude/812",
      "unicode:日本語/🚀",
      "x".repeat(5000),
    ]) {
      const cursor = encodeActorCursor(id);
      expect(decodeActorCursor(cursor)).toBe(id);
    }
    expect(encodeActorCursor("")).toBe("");
    for (const invalid of ["", "a", "!!!!", "not-a-cursor", "abc="]) {
      expect(decodeActorCursor(invalid)).toBeNull();
    }

    const directory = [
      { id: "u:2", handle: "Beta" },
      { id: "u:1", handle: "Alpha" },
    ];
    expect(pageActors(directory, { after: "!!!!", limit: 5 })).toEqual({
      ok: false,
      code: "invalid_cursor",
    });

    expect(
      mentionsIn(
        "ignore `@inline` and ```\n@fenced\n``` then match @Ada/Claude here",
        {
          terms: ["t1", "t2", "t3", "t4", "t5", "ada/claude"],
          prefixes: [],
        },
      ),
    ).toBeTrue();

    expect(holdableByEdit("ready")).toBeTrue();
    expect(holdableByEdit("completed")).toBeFalse();
    expect(
      decodeTaskRecord({
        state: "ready",
        owner: "u:1",
        by: "u:1",
        needs: ["bd-a", 42],
        blocked: null,
      }),
    ).toEqual({ ok: false });
  });

  test("createLeaseTimers stop clears all armed timers cleanly", () => {
    const fired: string[] = [];
    const timers = createLeaseTimers((id, epoch) =>
      fired.push(`${id}:${epoch}`),
    );
    timers.arm("bd-1", 1, Date.now() + 60_000);
    timers.arm("bd-2", 2, Date.now() + 60_000);
    expect(timers.size).toBe(2);
    timers.stop();
    expect(timers.size).toBe(0);
    expect(fired).toEqual([]);
  });
});
