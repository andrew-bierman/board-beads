import { describe, expect, test } from "bun:test";
import { encodeBrLabel } from "../labels.ts";
import { parseArgs } from "./args.ts";
import { bdIssueOf, readEnvelope, writeEnvelope } from "./envelope.ts";
import { buildListArgs, filterListRows } from "./list.ts";

describe("br adapter hot paths", () => {
  test("readEnvelope handles empty, plain text, malformed JSON, and bb_engine envelopes", () => {
    expect(readEnvelope(undefined)).toEqual({
      metadata: null,
      lease: null,
      text: null,
      labels: [],
    });
    expect(readEnvelope("plain design notes")).toEqual({
      metadata: null,
      lease: null,
      text: "plain design notes",
      labels: [],
    });
    expect(readEnvelope("{not-json")).toEqual({
      metadata: null,
      lease: null,
      text: "{not-json",
      labels: [],
    });

    const encoded = writeEnvelope({
      metadata: { "bb.v": 1 },
      lease: {
        started_at: "2026-01-01T00:00:00Z",
        heartbeat_at: "2026-01-01T00:01:00Z",
        lease_expires_at: "2026-01-01T00:06:00Z",
      },
      text: "kept notes",
      labels: ["very-long-label=value"],
    });
    expect(readEnvelope(encoded)).toEqual({
      metadata: { "bb.v": 1 },
      lease: {
        started_at: "2026-01-01T00:00:00Z",
        heartbeat_at: "2026-01-01T00:01:00Z",
        lease_expires_at: "2026-01-01T00:06:00Z",
      },
      text: "kept notes",
      labels: ["very-long-label=value"],
    });
  });

  test("bdIssueOf converts labels, counts, metadata, and active lease cleanly", () => {
    const design = writeEnvelope({
      metadata: { role: "message" },
      lease: {
        started_at: "2026-01-01T00:00:00Z",
        heartbeat_at: "2026-01-01T00:01:00Z",
        lease_expires_at: "2026-01-01T00:06:00Z",
      },
      text: "notes",
      labels: ["long-envelope-label=1"],
    });

    const active = bdIssueOf({
      id: "bd-1",
      status: "in_progress",
      assignee: "alice",
      design,
      labels: [encodeBrLabel("bb.state=inbox"), 42],
      dependencies: ["bd-0"],
      dependents: ["bd-2", "bd-3"],
    });
    expect(active.design).toBe("notes");
    expect(active.metadata).toEqual({ role: "message" });
    expect(active.labels).toEqual(["bb.state=inbox", "long-envelope-label=1"]);
    expect(active.dependency_count).toBe(1);
    expect(active.dependent_count).toBe(2);
    expect(active.lease_expires_at).toBe("2026-01-01T00:06:00Z");

    const open = bdIssueOf({
      id: "bd-2",
      status: "open",
      assignee: "alice",
      design,
    });
    expect(open.lease_expires_at).toBeUndefined();
    expect(open.labels).toEqual(["long-envelope-label=1"]);
  });

  test("filterListRows applies scalar, label, regex, metadata, and limit filters in one pass", () => {
    const envA = writeEnvelope({
      metadata: { role: "message", count: 3 },
      lease: null,
      text: null,
      labels: [],
    });
    const envB = writeEnvelope({
      metadata: { role: "state", count: 1 },
      lease: null,
      text: null,
      labels: ["env.long=yes"],
    });
    const raw = [
      {
        id: "1",
        status: "open",
        issue_type: "task",
        assignee: "alice",
        labels: [encodeBrLabel("env=prod")],
        design: envA,
      },
      {
        id: "2",
        status: "closed",
        issue_type: "task",
        assignee: "alice",
        labels: [encodeBrLabel("env=prod")],
        design: envA,
      },
      {
        id: "3",
        status: "open",
        issue_type: "task",
        assignee: "alice",
        labels: [encodeBrLabel("env=prod")],
        design: envA,
      },
      {
        id: "4",
        status: "open",
        issue_type: "bug",
        assignee: "bob",
        labels: [],
        design: envB,
      },
    ];

    const parsed = parseArgs([
      "--id",
      "1,2,3",
      "--type",
      "task",
      "--assignee",
      "alice",
      "--label",
      "env=prod",
      "--label-regex",
      "^env=",
      "--metadata-field",
      "count=3",
      "--has-metadata-key",
      "role",
      "--limit",
      "1",
    ]);
    const built = buildListArgs(parsed);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const filtered = filterListRows(raw, parsed, built.query);
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    expect(filtered.rows.map((r) => r.id)).toEqual(["1"]);

    // Invalid regex and metadata-field still fail cleanly even on empty input.
    const badRegex = parseArgs(["--label-regex", "["]);
    const builtBadRegex = buildListArgs(badRegex);
    expect(builtBadRegex.ok).toBe(true);
    if (builtBadRegex.ok) {
      const res = filterListRows([], badRegex, builtBadRegex.query);
      expect(res.ok).toBe(false);
    }

    const badMeta = parseArgs(["--metadata-field", "missing-equals"]);
    const builtBadMeta = buildListArgs(badMeta);
    expect(builtBadMeta.ok).toBe(true);
    if (builtBadMeta.ok) {
      const res = filterListRows([], badMeta, builtBadMeta.query);
      expect(res.ok).toBe(false);
    }
  });
});
