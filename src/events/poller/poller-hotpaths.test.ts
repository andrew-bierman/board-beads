import { describe, expect, test } from "bun:test";
import type { BdJournalRecord } from "../../bd/transport.ts";
import { createLabels } from "../../model/labels.ts";
import {
  createMetadataCodec,
  initialMessageMeta,
} from "../../model/metadata.ts";
import {
  createEventTranslator,
  createMessageHistory,
  createMessageLoader,
} from "../poller.ts";
import { digestText } from "./history.ts";
import { encodeTaskRecord } from "../../tasks/record.ts";

const codec = createMetadataCodec();
const labels = createLabels();

function makeIssueRow(
  seq: number,
  overrides: {
    id?: string;
    op?: string;
    text?: string;
    revision?: number;
    deleted?: boolean;
    bdLabels?: string[];
    reactions?: Record<string, string[]>;
    extraMeta?: Record<string, unknown>;
    stringifyIssue?: boolean;
    stringifyMeta?: boolean;
  } = {},
): BdJournalRecord {
  const id = overrides.id ?? "msg-1";
  const encoded = codec.encodeMessage({
    ...initialMessageMeta({ channel: "general", thread: id }),
    revision: overrides.revision ?? 1,
    deleted: overrides.deleted ?? false,
    reactions: overrides.reactions ?? {},
  });
  if (!encoded.ok) throw new Error("encode failed");
  const metadataObj = { ...encoded.value, ...(overrides.extraMeta ?? {}) };
  const issueObj = {
    id,
    title: "t",
    description: overrides.text ?? "hello",
    status: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    created_by: "alice",
    labels: overrides.bdLabels ?? [],
    metadata: overrides.stringifyMeta
      ? JSON.stringify(metadataObj)
      : metadataObj,
  };
  return {
    seq,
    ts: "2026-01-01T00:00:00Z",
    op: overrides.op ?? "update",
    issueId: id,
    actor: "alice",
    issue: overrides.stringifyIssue ? JSON.stringify(issueObj) : issueObj,
  };
}

describe("poller hot paths", () => {
  test("digestText tags short vs long strings without collisions", () => {
    const shortText = "hello world";
    const shortDigest = digestText(shortText);
    expect(shortDigest).toBe("r:hello world");

    const boundary = "a".repeat(128);
    expect(digestText(boundary)).toBe(`r:${boundary}`);

    const longText = "a".repeat(129);
    const longDigest = digestText(longText);
    expect(longDigest.startsWith("h:")).toBe(true);
    expect(longDigest).toBe(digestText(longText));
    expect(longDigest).not.toBe(digestText(`${longText}b`));
    // Even a short string that looks like a hashed prefix cannot collide.
    expect(digestText(longDigest)).toBe(`r:${longDigest}`);
  });

  test("createMessageLoader skips duplicate codec.decode on plain messages and attaches task on task roots", async () => {
    let decodeCalls = 0;
    const countingCodec = {
      ...codec,
      decode(raw: unknown) {
        decodeCalls += 1;
        return codec.decode(raw);
      },
    };
    const load = createMessageLoader({
      transport: {
        run: async () => {
          throw new Error("should not spawn");
        },
      },
      codec: countingCodec,
      labels,
    });

    const plainRow = makeIssueRow(1, { text: "plain message" });
    const plain = await load("msg-1", plainRow);
    expect(plain).not.toBeNull();
    expect(plain?.task).toBeUndefined();
    expect(decodeCalls).toBe(1);

    decodeCalls = 0;
    const taskRow = makeIssueRow(2, {
      id: "task-1",
      text: "do work",
      extraMeta: {
        [`${codec.namespace}.task`]: encodeTaskRecord({
          state: "ready",
          owner: "p1",
          by: "alice",
          for: null,
          needs: [],
          blocked: null,
          result: null,
          reason: null,
          seq: 2,
        }),
      },
    });
    const taskMsg = await load("task-1", taskRow);
    expect(taskMsg).not.toBeNull();
    expect(taskMsg?.task?.state).toBe("ready");
    expect(decodeCalls).toBe(2);
  });

  test("translator handles stringified reconciled create, label deltas, reaction deltas, and text edits", async () => {
    const loadMessage = createMessageLoader({
      transport: {
        run: async () => {
          throw new Error("should not spawn");
        },
      },
      codec,
      labels,
    });
    const history = createMessageHistory({ codec, labels });
    const translator = createEventTranslator({
      loadMessage,
      codec,
      labels,
      history,
    });

    // Reconciled create arriving as a stringified JSON snapshot
    const rcRow = makeIssueRow(1, {
      op: "update",
      extraMeta: { [`${codec.namespace}.rc`]: { op: "created" } },
      stringifyIssue: true,
      stringifyMeta: true,
    });
    history.observe(rcRow);
    const rcOut = await translator.translate(rcRow);
    expect(rcOut.kind).toBe("event");
    if (rcOut.kind === "event") {
      expect(rcOut.view.type).toBe("message.posted");
    }

    // Identical follow-up row is deduplicated in history and translates to noop
    const sameRow = makeIssueRow(2, { op: "update" });
    history.observe(sameRow);
    expect(history.before("msg-1", 3)?.seq).toBe(1);
    const noopOut = await translator.translate(sameRow);
    expect(noopOut.kind).toBe("noop");

    // Label addition
    const labelRow = makeIssueRow(3, {
      op: "update",
      bdLabels: labels.toBdLabels({ priority: "high" }),
    });
    history.observe(labelRow);
    const labelOut = await translator.translate(labelRow);
    expect(labelOut.kind).toBe("event");
    if (labelOut.kind === "event") {
      expect(labelOut.view.type).toBe("labels.changed");
      expect(labelOut.view.payload).toMatchObject({
        set: { priority: "high" },
        unset: [],
      });
    }

    // Reaction addition and removal
    const reactAddRow = makeIssueRow(4, {
      op: "update",
      bdLabels: labels.toBdLabels({ priority: "high" }),
      reactions: { "👍": ["alice"] },
    });
    history.observe(reactAddRow);
    const reactAddOut = await translator.translate(reactAddRow);
    expect(reactAddOut.kind).toBe("event");
    if (reactAddOut.kind === "event") {
      expect(reactAddOut.view.type).toBe("reaction.added");
    }

    const reactRemRow = makeIssueRow(5, {
      op: "update",
      bdLabels: labels.toBdLabels({ priority: "high" }),
      reactions: {},
    });
    history.observe(reactRemRow);
    const reactRemOut = await translator.translate(reactRemRow);
    expect(reactRemOut.kind).toBe("event");
    if (reactRemOut.kind === "event") {
      expect(reactRemOut.view.type).toBe("reaction.removed");
    }

    // Long text edit (>128 chars) uses SHA-256 fingerprint path
    const editRow = makeIssueRow(6, {
      op: "update",
      bdLabels: labels.toBdLabels({ priority: "high" }),
      text: "x".repeat(200),
      revision: 2,
    });
    history.observe(editRow);
    const editOut = await translator.translate(editRow);
    expect(editOut.kind).toBe("event");
    if (editOut.kind === "event") {
      expect(editOut.view.type).toBe("message.edited");
    }
  });
});
