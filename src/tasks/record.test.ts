import { describe, expect, test } from "bun:test";
import { BdTransport } from "../bd/transport.ts";
import { createMetadataCodec } from "../model/metadata.ts";
import { probeLeaseTtl, ttlFromIssuePayload } from "./leases.ts";
import {
  decodeTaskRecord,
  encodeTaskRecord,
  leaseOutsideBand,
  readMove,
  readMv,
  type TaskRecord,
} from "./record.ts";

/** The task record and lease readers, over what a tracker can hand them. */

const RECORD: TaskRecord = {
  state: "blocked",
  owner: "board:client",
  by: "board:client+one",
  for: "board:client+two",
  assignedBy: {
    actor: "board:client+one",
    principal: "board:client",
    profile: "one",
  },
  needs: ["bd-1", "bd-2"],
  needsBy: null,
  blocked: { kind: null, reason: "waiting on a person" },
  result: null,
  reason: null,
  seq: 7,
};

describe("the task record", () => {
  test("reads back as it was written", () => {
    expect(decodeTaskRecord(encodeTaskRecord(RECORD))).toEqual({
      ok: true,
      value: RECORD,
    });
  });

  test("a record with any field misshapen is no task", () => {
    const stored = encodeTaskRecord(RECORD) as Record<string, unknown>;
    for (const bad of [
      null,
      "ready",
      [stored],
      { ...stored, state: "paused" },
      { ...stored, state: undefined },
      { ...stored, owner: 1 },
      { ...stored, by: undefined },
      { ...stored, for: 3 },
      { ...stored, needs: undefined },
      { ...stored, needs: ["bd-1", 2] },
      { ...stored, blocked: "held" },
      { ...stored, blocked: { reason: 1 } },
      { ...stored, blocked: { reason: "x", kind: 1 } },
      { ...stored, result: 1 },
      { ...stored, reason: {} },
    ]) {
      expect(decodeTaskRecord(bad)).toEqual({ ok: false });
    }
  });

  test("fields an older record lacks read as unset", () => {
    const old = decodeTaskRecord({
      state: "ready",
      owner: "a:b",
      by: "a:b",
      needs: [],
      blocked: null,
      assignedBy: { actor: 1 },
      seq: "7",
    });
    expect(old).toEqual({
      ok: true,
      value: {
        state: "ready",
        owner: "a:b",
        by: "a:b",
        for: null,
        assignedBy: null,
        needs: [],
        needsBy: null,
        blocked: null,
        result: null,
        reason: null,
        seq: 0,
      },
    });
  });

  test("a move is read whole or not at all", () => {
    const codec = createMetadataCodec();
    const event = { type: "task.ready", state: "ready", from: "waiting" };
    const move = { n: "nonce", events: [{ ...event, for: null }] };
    expect(readMove(codec, { "bb.move": move })).toEqual(move as never);
    for (const bad of [
      undefined,
      { ...move, n: "" },
      { ...move, events: [] },
      { ...move, events: "task.ready" },
      { ...move, events: [event, { type: "task.ready", state: "gone" }] },
    ]) {
      expect(readMove(codec, { "bb.move": bad })).toBeNull();
    }
    expect(readMv(codec, { "bb.mv": "nonce" })).toBe("nonce");
    expect(readMv(codec, { "bb.mv": "" })).toBeNull();
    expect(readMv(codec, null)).toBeNull();
  });
});

describe("lease timing", () => {
  test("a lease ask is refused outside 30 to 3600 seconds", () => {
    for (const fine of [undefined, 30, 900, 3600])
      expect(leaseOutsideBand(fine)).toBeNull();
    for (const bad of [29, 3601, 0, -1, NaN, Infinity])
      expect(leaseOutsideBand(bad)).toContain("30 to 3600");
  });

  test("the lease bd granted is read off its claim, or answered as missing", () => {
    const heartbeat_at = "2026-01-01T00:00:00Z";
    const claimed = { heartbeat_at, lease_expires_at: "2026-01-01T00:05:00Z" };
    for (const answer of [claimed, [claimed]]) {
      const read = ttlFromIssuePayload(answer);
      expect(read.ok && read.value.ttlMs).toBe(300_000);
    }
    for (const bad of [
      undefined,
      [],
      "claimed",
      { heartbeat_at },
      { heartbeat_at, lease_expires_at: "soon" },
      { heartbeat_at, lease_expires_at: heartbeat_at },
    ]) {
      expect(ttlFromIssuePayload(bad).ok).toBeFalse();
    }
  });

  test("a lease probe that can't create its issue answers why", async () => {
    const bd = new BdTransport({
      dir: ".",
      actor: "probe",
      bin: "./no-such-bd",
      engine: "bd",
    });
    const probed = await probeLeaseTtl({ run: (args) => bd.run(args) });
    expect(probed.ok).toBeFalse();
    expect(probed.ok ? "" : probed.reason).toStartWith("lease probe failed: ");
  });
});
