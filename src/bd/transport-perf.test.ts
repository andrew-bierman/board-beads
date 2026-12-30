import { describe, expect, test } from "bun:test";
import {
  parseJournalRecords,
  renderBatchLine,
  truncationFromGap,
  wholeList,
} from "./codec.ts";
import {
  BdClaimRaceError,
  BdCorruptOutputError,
  BdFrozenError,
  BdJournalTruncatedError,
  BdLostGuardError,
  BdNotHolderError,
  BdTransportError,
  classifyBdExit,
  unwrapEnvelope,
} from "./errors.ts";

describe("bd/errors unwrapEnvelope & classifyBdExit fast paths", () => {
  test("unwrapEnvelope skips non-JSON outputs and handles ASCII/Unicode whitespace without mutating raw", () => {
    expect(unwrapEnvelope("")).toEqual({
      data: undefined,
      raw: "",
      envelope: false,
    });
    expect(unwrapEnvelope("   \n\t  ")).toEqual({
      data: undefined,
      raw: "   \n\t  ",
      envelope: false,
    });
    expect(unwrapEnvelope("bd version 1.3.4\n")).toEqual({
      data: undefined,
      raw: "bd version 1.3.4\n",
      envelope: false,
    });
    const envRaw = '  \n{"data":{"id":"bd-1"},"schema_version":1}\n';
    expect(unwrapEnvelope(envRaw)).toEqual({
      data: { id: "bd-1" },
      raw: envRaw,
      envelope: true,
    });
    const bomRaw = '\uFEFF[{"id":"bd-2"}]\u00A0';
    expect(unwrapEnvelope(bomRaw)).toEqual({
      data: [{ id: "bd-2" }],
      raw: bomRaw,
      envelope: false,
    });
  });

  test("classifyBdExit parses JSON envelope once and preserves every exit classification", () => {
    const truncatedStdout = JSON.stringify({
      data: { code: "events_journal_truncated", floor: 12, head: 40 },
    });
    const truncated = classifyBdExit(
      ["events", "tail", "--since", "0"],
      1,
      truncatedStdout,
      "",
    );
    expect(truncated).toBeInstanceOf(BdJournalTruncatedError);
    expect((truncated as BdJournalTruncatedError).floor).toBe(12);
    expect((truncated as BdJournalTruncatedError).head).toBe(40);

    const guard = classifyBdExit(
      ["update", "bd-1", "--if-assignee", "alice"],
      13,
      "",
      "",
    );
    expect(guard).toBeInstanceOf(BdLostGuardError);

    const frozen = classifyBdExit(
      ["update", "bd-1"],
      14,
      "",
      "Warning: check config\nError: workspace frozen\n",
    );
    expect(frozen).toBeInstanceOf(BdFrozenError);
    expect(frozen.message).toContain("Error: workspace frozen");

    const race = classifyBdExit(
      ["update", "bd-1", "--claim"],
      1,
      "",
      "issue already claimed by bob",
    );
    expect(race).toBeInstanceOf(BdClaimRaceError);

    const notHolder = classifyBdExit(
      ["heartbeat", "bd-1"],
      1,
      "",
      "claim is no longer held",
    );
    expect(notHolder).toBeInstanceOf(BdNotHolderError);

    const fallback = classifyBdExit(
      ["show", "bd-9"],
      1,
      "Warning: outdated\nFix: run doctor\nnot found in db\n",
      "",
    );
    expect(fallback).toBeInstanceOf(BdTransportError);
    expect(fallback.message).toContain("not found in db");
  });
});

describe("bd/codec O(N) truncationFromGap, parseJournalRecords, wholeList & renderBatchLine", () => {
  test("truncationFromGap computes floor and head in O(N) without mutating unsorted input", () => {
    const unsorted = [{ seq: 15 }, { seq: 10 }, { seq: 20 }, { seq: 12 }];
    const snapshot = unsorted.map((r) => r.seq);
    expect(truncationFromGap(5, unsorted)).toEqual({ floor: 10, head: 20 });
    expect(truncationFromGap(9, unsorted)).toBeNull();
    expect(unsorted.map((r) => r.seq)).toEqual(snapshot);
    expect(truncationFromGap(0, [])).toBeNull();
  });

  test("parseJournalRecords handles sorted fast path, out-of-order fallback, human notes, and corrupt records", () => {
    const raw = [
      "Note: reading journal",
      "",
      JSON.stringify({
        seq: 1,
        ts: "2026-01-01T00:00:00Z",
        op: "create",
        issue_id: "bd-1",
        actor: "alice",
        issue: { id: "bd-1" },
      }),
      JSON.stringify({
        seq: 2,
        ts: "2026-01-01T00:00:01Z",
        op: "update",
        issue_id: "bd-1",
        actor: "bob",
      }),
    ].join("\n");
    const ordered = parseJournalRecords("bd events tail", raw);
    expect(ordered.map((r) => r.seq)).toEqual([1, 2]);
    expect(ordered[1]?.issue).toBeNull();

    const outOfOrder = [
      JSON.stringify({
        seq: 5,
        ts: "t2",
        op: "update",
        issue_id: "bd-1",
        actor: "a",
      }),
      JSON.stringify({
        seq: 3,
        ts: "t1",
        op: "create",
        issue_id: "bd-1",
        actor: "a",
      }),
    ].join("\n");
    expect(
      parseJournalRecords("bd events tail", outOfOrder).map((r) => r.seq),
    ).toEqual([3, 5]);

    expect(() => parseJournalRecords("bd events tail", "{bad json")).toThrow(
      BdCorruptOutputError,
    );
  });

  test("wholeList single-pass preserves explicit status/limit flags and defaults missing ones", () => {
    expect(wholeList(["list"])).toEqual(["list", "--all", "--limit", "0"]);
    expect(wholeList(["list", "--status=open", "-n=10"])).toEqual([
      "list",
      "--status=open",
      "-n=10",
    ]);
    expect(wholeList(["list", "-s", "closed"])).toEqual([
      "list",
      "-s",
      "closed",
      "--limit",
      "0",
    ]);
    expect(wholeList(["list"], { open: true })).toEqual([
      "list",
      "--limit",
      "0",
    ]);
    expect(wholeList(["show", "bd-1"])).toEqual(["show", "bd-1"]);
  });

  test("renderBatchLine quotes unsafe tokens and rejects embedded newlines", () => {
    expect(
      renderBatchLine({ op: "close", id: "bd-1", reason: 'done "ok"' }),
    ).toBe('close bd-1 "done \\"ok\\""');
    expect(() =>
      renderBatchLine({ op: "close", id: "bd-1", reason: "line1\nline2" }),
    ).toThrow(/newline/i);
  });
});
