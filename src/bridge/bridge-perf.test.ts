import { describe, expect, it } from "bun:test";
import { BoardError, type BoardEventView } from "@vercel/board";
import {
  createBoundedLru,
  localPeerMapCheck,
  lostCursor,
  permanent,
  Unbridgeable,
} from "./cache.ts";
import { classifyPreLock, filterBridgeLabels } from "./delivery.ts";

describe("bridge modular cache & delivery fast paths", () => {
  it("classifyPreLock short-circuits echoes and non-delivery events without lock contention", () => {
    const echo = {
      type: "message.posted",
      payload: { from: "bridge" },
      message: { id: "m1", deleted: false },
    } as unknown as BoardEventView;
    expect(classifyPreLock(echo, "bridge")).toBe("echo");

    const noSync = {
      type: "message.posted",
      payload: { noSync: true },
      message: { id: "m2", deleted: false },
    } as unknown as BoardEventView;
    expect(classifyPreLock(noSync, "bridge")).toBe("skip");

    const deleted = {
      type: "message.posted",
      payload: {},
      message: { id: "m3", deleted: true },
    } as unknown as BoardEventView;
    expect(classifyPreLock(deleted, "bridge")).toBe("skip");

    const nonBridged = {
      type: "task.claimed",
      payload: {},
    } as unknown as BoardEventView;
    expect(classifyPreLock(nonBridged, "bridge")).toBe("skip");

    const deliverable = {
      type: "message.posted",
      payload: { from: "other" },
      message: { id: "m4", deleted: false },
    } as unknown as BoardEventView;
    expect(classifyPreLock(deliverable, "bridge")).toBe("process");

    const reaction = {
      type: "reaction.added",
      payload: { emoji: "👍" },
      message: { id: "m4" },
    } as unknown as BoardEventView;
    expect(classifyPreLock(reaction, "bridge")).toBe("process");
  });

  it("filterBridgeLabels returns null when empty or all reserved and copies non-reserved in one pass", () => {
    expect(filterBridgeLabels({})).toBeNull();
    expect(
      filterBridgeLabels({ "board.task": "ready", "board.channel": "work" }),
    ).toBeNull();
    expect(
      filterBridgeLabels({
        "board.task": "ready",
        priority: "p1",
        area: "sync",
      }),
    ).toEqual({ priority: "p1", area: "sync" });
  });

  it("createBoundedLru evicts least-recently-used entry and refreshes recency on get", () => {
    const lru = createBoundedLru<number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    expect(lru.get("a")).toBe(1); // refreshes "a"
    lru.set("c", 3); // evicts "b"
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe(1);
    expect(lru.get("c")).toBe(3);
  });

  it("classifies permanent/lostCursor errors and rejects duplicate channel mappings", () => {
    expect(permanent(new Unbridgeable("bad"))).toBe(true);
    expect(permanent(new BoardError("not_impl", "no", 501))).toBe(true);
    expect(permanent(new BoardError("bad", "bad", 400))).toBe(true);
    expect(permanent(new BoardError("unauth", "expired", 401))).toBe(false);
    expect(permanent(new BoardError("rate", "slow down", 429))).toBe(false);
    expect(lostCursor(new BoardError("cursor_expired", "gone", 410))).toBe(
      true,
    );
    expect(lostCursor(new BoardError("invalid_cursor", "bad", 400))).toBe(true);
    expect(lostCursor(new BoardError("other", "bad", 400))).toBe(false);
    expect(() =>
      localPeerMapCheck([
        { local: "a", remote: "x" },
        { local: "b", remote: "x" },
      ]),
    ).toThrow('the remote channel "x" is mapped more than once');
  });
});
