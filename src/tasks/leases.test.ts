import { describe, expect, test } from "bun:test";
import {
  createLeaseTimers,
  probeLeaseTtl,
  ttlFromIssuePayload,
} from "./leases.ts";

describe("ttlFromIssuePayload", () => {
  test("computes ttlMs from object payload", () => {
    const res = ttlFromIssuePayload({
      heartbeat_at: "2026-12-29T00:00:00.000Z",
      lease_expires_at: "2026-12-29T00:05:00.000Z",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.ttlMs).toBe(300_000);
      expect(Number.isFinite(Date.parse(res.value.measuredAt))).toBe(true);
    }
  });

  test("unwraps single-element array payload", () => {
    const res = ttlFromIssuePayload([
      {
        heartbeat_at: "2026-12-29T00:00:00Z",
        lease_expires_at: "2026-12-29T00:01:30Z",
      },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.ttlMs).toBe(90_000);
  });

  test("rejects missing, non-object, or non-positive timestamps", () => {
    expect(ttlFromIssuePayload(null).ok).toBe(false);
    expect(ttlFromIssuePayload([]).ok).toBe(false);
    expect(ttlFromIssuePayload({}).ok).toBe(false);
    expect(
      ttlFromIssuePayload({
        heartbeat_at: "2026-12-29T00:05:00Z",
        lease_expires_at: "2026-12-29T00:05:00Z",
      }).ok,
    ).toBe(false);
    expect(
      ttlFromIssuePayload({
        heartbeat_at: "2026-12-29T00:06:00Z",
        lease_expires_at: "2026-12-29T00:05:00Z",
      }).ok,
    ).toBe(false);
  });
});

describe("createLeaseTimers", () => {
  test("arms, cancels, and stops timers", async () => {
    const fired: Array<[string, number]> = [];
    const timers = createLeaseTimers((id, epoch) => {
      fired.push([id, epoch]);
    });

    timers.arm("bd-1", 1, Date.now() + 5_000);
    timers.arm("bd-2", 1, Date.now() + 5_000);
    expect(timers.size).toBe(2);

    timers.cancel("bd-1", 1);
    expect(timers.size).toBe(1);

    timers.arm("bd-3", 2, Date.now());
    await new Promise((r) => setTimeout(r, 25));
    expect(fired).toEqual([["bd-3", 2]]);
    expect(timers.size).toBe(1);

    timers.stop();
    expect(timers.size).toBe(0);
  });
});

describe("probeLeaseTtl", () => {
  test("measures TTL and cleans up fixture issue", async () => {
    const calls: string[][] = [];
    const res = await probeLeaseTtl({
      run: async (args) => {
        calls.push(args);
        if (args[0] === "create") {
          return {
            data: { id: "bd-probe-1" },
            raw: "",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "update") {
          return {
            data: {
              id: "bd-probe-1",
              heartbeat_at: "2026-12-29T00:00:00Z",
              lease_expires_at: "2026-12-29T00:05:00Z",
            },
            raw: "",
            stderr: "",
            exitCode: 0,
          };
        }
        return { data: null, raw: "", stderr: "", exitCode: 0 };
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.ttlMs).toBe(300_000);
    expect(calls.map((c) => c[0])).toEqual([
      "create",
      "update",
      "unclaim",
      "delete",
    ]);
  });

  test("returns failure and still cleans up when claim throws", async () => {
    const calls: string[][] = [];
    const res = await probeLeaseTtl({
      run: async (args) => {
        calls.push(args);
        if (args[0] === "create") {
          return {
            data: [{ id: "bd-probe-2" }],
            raw: "",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "update") {
          throw new Error("claim boom");
        }
        return { data: null, raw: "", stderr: "", exitCode: 0 };
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("claim boom");
    expect(calls.map((c) => c[0])).toEqual([
      "create",
      "update",
      "unclaim",
      "delete",
    ]);
  });
});
