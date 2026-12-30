import { decodeBrLabel } from "../labels.ts";
import { asRecord, type Envelope, type Row } from "./types.ts";

const ENVELOPE_KEY = "bb_engine";
const CHAR_OPEN_BRACE = 123;

export function readEnvelope(design: unknown): Envelope {
  if (typeof design !== "string" || design === "") {
    return { metadata: null, lease: null, text: null, labels: [] };
  }
  // Plain-text design notes never start with `{`; skip JSON.parse + exception cost.
  if (design.charCodeAt(0) !== CHAR_OPEN_BRACE) {
    return { metadata: null, lease: null, text: design, labels: [] };
  }
  try {
    const parsed = asRecord(JSON.parse(design));
    if (parsed !== null && parsed[ENVELOPE_KEY] === 1) {
      const lease = asRecord(parsed.lease);
      let labels: string[] = [];
      if (Array.isArray(parsed.labels) && parsed.labels.length > 0) {
        labels = [];
        for (let i = 0; i < parsed.labels.length; i += 1) {
          const entry = parsed.labels[i];
          if (typeof entry === "string") labels.push(entry);
        }
      }
      return {
        metadata: asRecord(parsed.metadata),
        lease:
          lease !== null &&
          typeof lease.heartbeat_at === "string" &&
          typeof lease.lease_expires_at === "string"
            ? {
                heartbeat_at: lease.heartbeat_at,
                lease_expires_at: lease.lease_expires_at,
                started_at:
                  typeof lease.started_at === "string"
                    ? lease.started_at
                    : lease.heartbeat_at,
              }
            : null,
        text: typeof parsed.text === "string" ? parsed.text : null,
        labels,
      };
    }
  } catch {
    // Someone's own design notes: kept as text.
  }
  return { metadata: null, lease: null, text: design, labels: [] };
}

export function writeEnvelope(value: Envelope): string {
  return JSON.stringify({
    [ENVELOPE_KEY]: 1,
    ...(value.metadata !== null ? { metadata: value.metadata } : {}),
    ...(value.lease !== null ? { lease: value.lease } : {}),
    ...(value.text !== null ? { text: value.text } : {}),
    ...(value.labels.length > 0 ? { labels: value.labels } : {}),
  });
}

/** A br row as bd would have printed it. */
export function bdIssueOf(row: Row): Row {
  const kept = readEnvelope(row.design);
  const out: Row = {};
  for (const key in row) {
    if (key !== "design" && key !== "labels" && Object.hasOwn(row, key)) {
      out[key] = row[key];
    }
  }
  if (kept.text !== null) out.design = kept.text;
  if (kept.metadata !== null) out.metadata = kept.metadata;
  const rawLabels = row.labels;
  if (Array.isArray(rawLabels) || kept.labels.length > 0) {
    const outLabels: string[] = [];
    if (Array.isArray(rawLabels)) {
      for (let i = 0; i < rawLabels.length; i += 1) {
        const label = rawLabels[i];
        if (typeof label === "string") outLabels.push(decodeBrLabel(label));
      }
    }
    for (let i = 0; i < kept.labels.length; i += 1) {
      outLabels.push(kept.labels[i]!);
    }
    out.labels = outLabels;
  }
  // bd counts a row's edges on every read; br lists the edges on `show`.
  if (out.dependency_count === undefined && Array.isArray(row.dependencies)) {
    out.dependency_count = row.dependencies.length;
  }
  if (out.dependent_count === undefined && Array.isArray(row.dependents)) {
    out.dependent_count = row.dependents.length;
  }
  // A lease is the held claim's: bd drops it when the issue leaves in_progress.
  if (
    kept.lease !== null &&
    typeof row.assignee === "string" &&
    row.status === "in_progress"
  ) {
    out.started_at = kept.lease.started_at;
    out.heartbeat_at = kept.lease.heartbeat_at;
    out.lease_expires_at = kept.lease.lease_expires_at;
  }
  return out;
}
