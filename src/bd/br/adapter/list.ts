import { encodeBrLabel, fitsBrLabel } from "../labels.ts";
import { all, LIST_FLAGS, one } from "./args.ts";
import { bdIssueOf } from "./envelope.ts";
import {
  asRecord,
  fail,
  isRow,
  type BrOutcome,
  type ParsedArgs,
  type Row,
} from "./types.ts";

export interface PreparedListQuery {
  brArgs: string[];
  ids: string[];
  excludeClosed: boolean;
  status: string | undefined;
  type: string | undefined;
  assignee: string | undefined;
  labelFilters: string[];
}

export function buildListArgs(
  parsed: ParsedArgs,
): { ok: true; query: PreparedListQuery } | { ok: false; outcome: BrOutcome } {
  // An ignored filter answers issues the read excluded: refuse it instead.
  for (const flag of parsed.values.keys()) {
    if (!LIST_FLAGS.has(flag)) {
      return {
        ok: false,
        outcome: fail(1, `the br engine doesn't answer \`bd list ${flag}\``),
      };
    }
  }
  const brArgs = ["list", "--limit", "0"];
  const ids = all(parsed, "--id")
    .flatMap((list) => list.split(","))
    .filter((id) => id !== "");
  const status = one(parsed, "--status", "-s");
  if (parsed.switches.has("--all") || ids.length > 0 || status !== undefined) {
    brArgs.push("--all");
  }
  // Push selective filters down to br's SQLite query so targeted lookups
  // (--id, short --label, --status, --type, --assignee) don't dump and
  // parse the entire tracker. Long labels live in design envelopes and are
  // still filtered below; JS post-filters remain as a defensive invariant.
  for (const id of ids) brArgs.push("--id", id);
  if (status !== undefined) {
    for (const s of status.split(",")) {
      if (s !== "") brArgs.push("--status", s);
    }
  }
  const type = one(parsed, "--type", "-t");
  if (type !== undefined) brArgs.push("--type", type);
  const assignee = one(parsed, "--assignee", "-a");
  if (assignee !== undefined) brArgs.push("--assignee", assignee);
  const labelFilters = all(parsed, "--label", "-l");
  for (const label of labelFilters) {
    if (fitsBrLabel(label)) brArgs.push("--label", encodeBrLabel(label));
  }
  return {
    ok: true,
    query: {
      brArgs,
      ids,
      excludeClosed:
        ids.length > 0 && !parsed.switches.has("--all") && status === undefined,
      status,
      type,
      assignee,
      labelFilters,
    },
  };
}

export function filterListRows(
  raw: readonly unknown[],
  parsed: ParsedArgs,
  query: PreparedListQuery,
): { ok: true; rows: Row[] } | { ok: false; outcome: BrOutcome } {
  const regexPatterns: RegExp[] = [];
  for (const source of all(parsed, "--label-regex")) {
    try {
      regexPatterns.push(new RegExp(source));
    } catch {
      return {
        ok: false,
        outcome: fail(1, `invalid --label-regex ${JSON.stringify(source)}`),
      };
    }
  }
  const metadataFields: { key: string; value: string }[] = [];
  for (const field of all(parsed, "--metadata-field")) {
    const eq = field.indexOf("=");
    if (eq <= 0) {
      return {
        ok: false,
        outcome: fail(1, "invalid --metadata-field: expected key=value"),
      };
    }
    metadataFields.push({
      key: field.slice(0, eq),
      value: field.slice(eq + 1),
    });
  }
  const hasMetadataKeys = all(parsed, "--has-metadata-key");
  const limitRaw = one(parsed, "--limit", "-n");
  const limitNum = limitRaw !== undefined ? Number(limitRaw) : 0;
  const maxRows = limitNum > 0 ? Math.trunc(limitNum) : -1;
  if (maxRows === 0) return { ok: true, rows: [] };

  const wantedIds = query.ids.length > 0 ? new Set(query.ids) : null;
  const wantedStatuses =
    query.status !== undefined ? new Set(query.status.split(",")) : null;
  const { excludeClosed, type, assignee, labelFilters } = query;

  const rows: Row[] = [];
  outer: for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRow(item)) continue;
    // Apply cheap scalar predicates before decoding the design JSON envelope.
    if (wantedIds !== null && !wantedIds.has(String(item.id))) continue;
    if (excludeClosed && item.status === "closed") continue;
    if (wantedStatuses !== null && !wantedStatuses.has(String(item.status))) {
      continue;
    }
    if (type !== undefined && item.issue_type !== type) continue;
    if (assignee !== undefined && item.assignee !== assignee) continue;

    const row = bdIssueOf(item);
    if (labelFilters.length > 0) {
      if (!Array.isArray(row.labels)) continue;
      for (let j = 0; j < labelFilters.length; j += 1) {
        if (!row.labels.includes(labelFilters[j]!)) continue outer;
      }
    }
    if (regexPatterns.length > 0) {
      if (!Array.isArray(row.labels)) continue;
      for (let j = 0; j < regexPatterns.length; j += 1) {
        const pattern = regexPatterns[j]!;
        let matched = false;
        for (let k = 0; k < row.labels.length; k += 1) {
          if (pattern.test(String(row.labels[k]))) {
            matched = true;
            break;
          }
        }
        if (!matched) continue outer;
      }
    }
    if (metadataFields.length > 0 || hasMetadataKeys.length > 0) {
      const metadata = asRecord(row.metadata);
      if (metadata === null) continue;
      for (let j = 0; j < metadataFields.length; j += 1) {
        const { key, value } = metadataFields[j]!;
        const held = metadata[key];
        if (
          held === undefined ||
          (typeof held === "string" ? held : JSON.stringify(held)) !== value
        ) {
          continue outer;
        }
      }
      for (let j = 0; j < hasMetadataKeys.length; j += 1) {
        if (metadata[hasMetadataKeys[j]!] === undefined) continue outer;
      }
    }
    rows.push(row);
    if (maxRows > 0 && rows.length >= maxRows) break;
  }
  return { ok: true, rows };
}
