import { readFileSync } from "node:fs";
import { decodeBrLabel, encodeBrLabel, fitsBrLabel } from "../labels.ts";
import {
  appendJournal,
  createJournalCache,
  readJournalConfig,
  tailJournal,
  writeJournalConfig,
  type JournalCache,
  type JournalEntry,
} from "../journal.ts";
import { all, one, parseArgs, tokenize } from "./args.ts";
import { bdIssueOf, readEnvelope, writeEnvelope } from "./envelope.ts";
import { buildListArgs, filterListRows } from "./list.ts";
import {
  asRecord,
  BR_LEASE_MS,
  envelope,
  fail,
  isRow,
  ok,
  safeJson,
  stamp,
  type BrEngineContext,
  type BrOutcome,
  type Envelope,
  type ParsedArgs,
  type Row,
  type Shown,
} from "./types.ts";

/** How often a compare-and-set write tries again after losing a race. */
const CAS_ATTEMPTS = 8;
/** br's exit code for a refused `--if-unchanged` precondition. */
const BR_PRECONDITION_EXIT = 6;

/**
 * The engine. One per transport; stateless apart from the journal cache,
 * so several processes may run it against one tracker.
 */
export class BrEngine {
  readonly #ctx: BrEngineContext;
  readonly #cache: JournalCache;

  constructor(ctx: BrEngineContext) {
    this.#ctx = ctx;
    this.#cache = ctx.journalCache ?? createJournalCache();
  }

  /** Run br with the actor and JSON output every call carries. */
  async #br(args: readonly string[]): Promise<BrOutcome> {
    return this.#ctx.exec([...args, "--actor", this.#ctx.actor]);
  }

  /** Parse a successful br JSON answer, or hand the failed outcome back. */
  async #json(
    args: readonly string[],
  ): Promise<{ ok: true; value: unknown } | { ok: false; outcome: BrOutcome }> {
    const outcome = await this.#br([...args, "--json"]);
    if (outcome.kind !== "exit" || outcome.code !== 0) {
      return { ok: false, outcome: this.#translateFailure(outcome) };
    }
    const text = outcome.stdout.trim();
    if (text === "") return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: true, value: text };
    }
  }

  /** br's structured error envelope, in bd's words where bd has some. */
  #translateFailure(outcome: BrOutcome): BrOutcome {
    if (outcome.kind !== "exit") return outcome;
    const error = asRecord(asRecord(safeJson(outcome.stdout))?.error);
    const message =
      typeof error?.message === "string"
        ? error.message
        : ((outcome.stderr.trim() || outcome.stdout.trim()).split("\n")[0] ??
          "");
    const code = typeof error?.code === "string" ? error.code : "";
    if (code === "ISSUE_NOT_FOUND") {
      return fail(1, `no issue found matching: ${message}`);
    }
    if (
      /not a beads workspace|no \.beads|workspace|BEADS_DIR not found|not a \.beads directory/i.test(
        message,
      ) &&
      code !== ""
    ) {
      return fail(
        outcome.code === 0 ? 1 : outcome.code,
        `no beads database found: ${message}`,
      );
    }
    return {
      kind: "exit",
      code: outcome.code === 0 ? 1 : outcome.code,
      stdout: outcome.stdout,
      stderr: `${outcome.stderr}${message !== "" ? `\n${message}` : ""}`,
    };
  }

  /** One issue as br keeps it, or why it couldn't be read. */
  async #show(id: string): Promise<Shown> {
    const answer = await this.#json(["show", id]);
    if (!answer.ok) {
      const outcome = answer.outcome;
      if (
        outcome.kind === "exit" &&
        /no issue found|not found/i.test(outcome.stderr)
      ) {
        return { missing: fail(1, `no issue found matching "${id}"`) };
      }
      return { missing: outcome };
    }
    const rows = Array.isArray(answer.value) ? answer.value : [answer.value];
    const row = asRecord(rows[0]);
    if (row === null) {
      return { missing: fail(1, `br show ${id} answered no issue`) };
    }
    // br keeps a deleted issue as a tombstone; to bd it is gone.
    return row.status === "tombstone"
      ? { missing: fail(1, `no issue found matching "${id}"`) }
      : { row };
  }

  async #journal(entries: JournalEntry[]): Promise<void> {
    if (!this.#ctx.journal) return;
    await appendJournal(this.#ctx.dir, entries);
  }

  /**
   * Journal a write for `id` (when journaling is active) and return the
   * bd-shaped issue row. When `known` is supplied (already synthesized from
   * `br create` / CAS `br update`), skips the redundant trailing `br show`.
   * When `needRow` is false and journaling is off, skips `br show` entirely.
   */
  async #journalIssue(
    op: string,
    id: string,
    options?: { known?: Row; needRow?: boolean },
  ): Promise<Row | null> {
    const needRow = options?.needRow ?? true;
    if (!this.#ctx.journal && !needRow) return null;
    let issue: Row;
    if (options?.known !== undefined) {
      issue = bdIssueOf(options.known);
    } else {
      const shown = await this.#show(id);
      if (!("row" in shown)) return null;
      issue = bdIssueOf(shown.row);
    }
    if (this.#ctx.journal) {
      await this.#journal([
        { op, issue_id: id, actor: this.#ctx.actor, issue },
      ]);
    }
    return issue;
  }

  /** Read several issues in one `br show` spawn; returns missing if any id is missing or tombstoned. */
  async #showMany(
    ids: readonly string[],
  ): Promise<{ rows: Row[] } | { missing: BrOutcome }> {
    if (ids.length === 0) return { rows: [] };
    if (ids.length === 1) {
      const shown = await this.#show(ids[0]!);
      return "row" in shown ? { rows: [shown.row] } : shown;
    }
    const answer = await this.#json(["show", ...ids]);
    if (!answer.ok) return { missing: answer.outcome };
    const raw = Array.isArray(answer.value) ? answer.value : [answer.value];
    const byId = new Map<string, Row>();
    for (const item of raw) {
      const row = asRecord(item);
      if (
        row !== null &&
        typeof row.id === "string" &&
        row.status !== "tombstone"
      ) {
        byId.set(row.id, row);
      }
    }
    const ordered: Row[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found === undefined) {
        return { missing: fail(1, `no issue found matching "${id}"`) };
      }
      ordered.push(found);
    }
    return { rows: ordered };
  }

  /** Answer one bd invocation. */
  async run(args: readonly string[]): Promise<BrOutcome> {
    const [verb, sub] = args;
    switch (verb) {
      case "--version":
      case "version":
        return this.#version();
      case "create":
        return this.#create(parseArgs(args.slice(1)));
      case "show":
        return this.#showCommand(parseArgs(args.slice(1)));
      case "list":
        return this.#list(parseArgs(args.slice(1)));
      case "update":
        return this.#update(parseArgs(args.slice(1)));
      case "close":
        return this.#close(parseArgs(args.slice(1)));
      case "reopen":
        return this.#update(parseArgs([...args.slice(1), "--status", "open"]));
      case "delete":
        return this.#delete(parseArgs(args.slice(1)));
      case "comment":
        return this.#comment(parseArgs(args.slice(1)));
      case "heartbeat":
        return this.#heartbeat(parseArgs(args.slice(1)));
      case "unclaim":
        return this.#unclaim(parseArgs(args.slice(1)));
      case "dep":
        if (sub === "add" || sub === "remove") {
          return this.#dep(sub, parseArgs(args.slice(2)));
        }
        break;
      case "label":
        if (sub === "add" || sub === "remove") {
          return this.#label(sub, parseArgs(args.slice(2)));
        }
        if (sub === "list-all") return this.#labelsAll();
        if (sub === "list") return this.#labels(parseArgs(args.slice(2)));
        break;
      case "events":
        if (sub === "tail") return this.#tail(parseArgs(args.slice(2)));
        break;
      case "config":
        if (sub === "get" && args[2] !== undefined) {
          return ok(`${readJournalConfig(this.#ctx.dir, args[2])}\n`);
        }
        if (sub === "set" && args[2] !== undefined && args[3] !== undefined) {
          writeJournalConfig(this.#ctx.dir, args[2], args[3]);
          return ok(envelope({ key: args[2], value: args[3] }));
        }
        break;
      case "batch":
        return this.#batchFile(parseArgs(args.slice(1)));
    }
    return fail(
      1,
      `the br engine doesn't answer \`bd ${args.join(" ")}\`: board-beads never sends it`,
    );
  }

  async #version(): Promise<BrOutcome> {
    const outcome = await this.#ctx.exec(["version", "--json"]);
    if (outcome.kind !== "exit" || outcome.code !== 0) return outcome;
    const parsed = asRecord(safeJson(outcome.stdout));
    const version =
      typeof parsed?.version === "string"
        ? parsed.version
        : (/(\d+\.\d+\.\d+)/.exec(outcome.stdout)?.[1] ?? "");
    return ok(`br version ${version}\n`);
  }

  async #create(parsed: ParsedArgs): Promise<BrOutcome> {
    const title = one(parsed, "--title") ?? parsed.positional[0] ?? "";
    // Values that hold a caller's text travel as `--flag=value`: br reads a
    // separate word that starts with a dash as another flag.
    const brArgs = ["create", `--title=${title}`];
    const type = one(parsed, "--type", "-t");
    if (type !== undefined) brArgs.push("--type", type);
    const priority = one(parsed, "--priority", "-p");
    if (priority !== undefined) brArgs.push("--priority", priority);
    const description = one(parsed, "--description", "-d");
    if (description !== undefined && description !== "") {
      brArgs.push(`--description=${description}`);
    }
    const short: string[] = [];
    const long: string[] = [];
    for (const list of all(parsed, "--labels", "-l")) {
      for (const label of list.split(",")) {
        if (label === "") continue;
        if (fitsBrLabel(label)) short.push(encodeBrLabel(label));
        else long.push(label);
      }
    }
    if (short.length > 0) {
      brArgs.push("--labels", short.join(","));
    }
    const metadata = one(parsed, "--metadata");
    let blob: Record<string, unknown> | null = null;
    if (metadata !== undefined) {
      blob = asRecord(safeJson(metadata));
      if (blob === null)
        return fail(1, "invalid --metadata: not a JSON object");
    }
    const made = await this.#json(brArgs);
    if (!made.ok) return made.outcome;
    const madeRow = asRecord(made.value);
    const id = madeRow?.id;
    if (typeof id !== "string") {
      return fail(1, "br create answered no issue id");
    }
    let knownRow: Row | undefined =
      madeRow !== null ? { ...madeRow } : undefined;
    if (blob !== null || long.length > 0) {
      const design = writeEnvelope({
        metadata: blob,
        lease: null,
        text: null,
        labels: [...new Set(long)],
      });
      const wrote = await this.#json([
        "update",
        id,
        "--design",
        design,
        "--force",
      ]);
      if (!wrote.ok) return wrote.outcome;
      if (knownRow !== undefined) {
        const updatedRows = Array.isArray(wrote.value)
          ? wrote.value
          : [wrote.value];
        const updatedMeta = asRecord(updatedRows[0]);
        knownRow = {
          ...knownRow,
          design,
          ...(typeof updatedMeta?.updated_at === "string"
            ? { updated_at: updatedMeta.updated_at }
            : {}),
        };
      }
    }
    const deps = all(parsed, "--deps")
      .flatMap((list) => list.split(","))
      .filter((entry) => entry !== "");
    for (const dep of deps) {
      const colon = dep.indexOf(":");
      const depType = colon >= 0 ? dep.slice(0, colon) : "blocks";
      const target = colon >= 0 ? dep.slice(colon + 1) : dep;
      const linked = await this.#json([
        "dep",
        "add",
        id,
        target,
        "--type",
        depType === "blocked-by" || depType === "depends-on"
          ? "blocks"
          : depType,
      ]);
      if (!linked.ok) return linked.outcome;
    }
    if (deps.length > 0) {
      // Deps change dependency_count/dependencies; fetch fresh row if needed.
      knownRow = undefined;
    }
    const silent = parsed.switches.has("--silent");
    const issue = await this.#journalIssue("create", id, {
      known: knownRow,
      needRow: !silent,
    });
    if (silent) return ok(`${id}\n`);
    return ok(envelope(issue ?? { id }));
  }

  async #showCommand(parsed: ParsedArgs): Promise<BrOutcome> {
    const shown = await this.#showMany(parsed.positional);
    if (!("rows" in shown)) return shown.missing;
    return ok(envelope(shown.rows.map(bdIssueOf)));
  }

  async #list(parsed: ParsedArgs): Promise<BrOutcome> {
    const built = buildListArgs(parsed);
    if (!built.ok) return built.outcome;
    const answer = await this.#json(built.query.brArgs);
    if (!answer.ok) return answer.outcome;
    const value = answer.value;
    const raw = Array.isArray(value)
      ? value
      : ((asRecord(value)?.issues as unknown[] | undefined) ?? []);
    const filtered = filterListRows(raw, parsed, built.query);
    if (!filtered.ok) return filtered.outcome;
    return ok(envelope(filtered.rows));
  }

  /**
   * A read-check-write loop under br's `--if-unchanged`: `plan` sees the
   * issue as it is and answers the br update args to apply (or an outcome to
   * answer instead); a write that lost a race is planned again from a fresh
   * read.
   */
  async #cas(
    id: string,
    plan: (row: Row, kept: Envelope) => string[] | BrOutcome,
    applyLocal?: (row: Row, updated: Row | null) => Row,
  ): Promise<{ row: Row; after?: Row } | { refused: BrOutcome }> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const shown = await this.#show(id);
      if (!("row" in shown)) return { refused: shown.missing };
      const row = shown.row;
      const planned = plan(row, readEnvelope(row.design));
      if (!Array.isArray(planned)) return { refused: planned };
      if (planned.length === 0) return { row, after: row };
      const updatedAt = row.updated_at;
      const guarded = typeof updatedAt === "string";
      const outcome = await this.#br([
        "update",
        id,
        ...planned,
        ...(guarded ? ["--if-unchanged", updatedAt] : []),
        "--json",
      ]);
      if (outcome.kind === "exit" && outcome.code === 0) {
        if (guarded && applyLocal !== undefined) {
          const parsedOut = safeJson(outcome.stdout);
          const outRows = Array.isArray(parsedOut) ? parsedOut : [parsedOut];
          const updatedRow = asRecord(outRows[0]);
          if (updatedRow !== null) {
            return { row, after: applyLocal(row, updatedRow) };
          }
        }
        return { row };
      }
      if (
        outcome.kind === "exit" &&
        outcome.code === BR_PRECONDITION_EXIT &&
        /UPDATE_PRECONDITION_FAILED|changed since you read it/.test(
          outcome.stdout + outcome.stderr,
        )
      ) {
        continue;
      }
      return { refused: this.#translateFailure(outcome) };
    }
    return {
      refused: fail(
        1,
        `${id} kept changing under the br engine's write: retry`,
      ),
    };
  }

  async #update(parsed: ParsedArgs): Promise<BrOutcome> {
    const id = parsed.positional[0];
    if (id === undefined) return fail(1, "update requires an issue id");
    const actor = this.#ctx.actor;
    const claim = parsed.switches.has("--claim");
    const ifAssignee = one(parsed, "--if-assignee");
    const ifStatus = one(parsed, "--if-status");
    const metadataArg = one(parsed, "--metadata");
    let patch: Record<string, unknown> | null = null;
    if (metadataArg !== undefined) {
      patch = asRecord(safeJson(metadataArg));
      if (patch === null)
        return fail(1, "invalid --metadata: not a JSON object");
    }
    const unset = all(parsed, "--unset-metadata");
    const title = one(parsed, "--title");
    const description = one(parsed, "--description", "-d");
    const status = one(parsed, "--status", "-s");
    const priority = one(parsed, "--priority", "-p");
    const assignee = one(parsed, "--assignee", "-a");
    const shortAdd: string[] = [];
    const longAdd: string[] = [];
    for (const label of all(parsed, "--add-label")) {
      if (fitsBrLabel(label)) shortAdd.push(encodeBrLabel(label));
      else longAdd.push(label);
    }
    const shortRemove: string[] = [];
    const longRemove: string[] = [];
    for (const label of all(parsed, "--remove-label")) {
      if (fitsBrLabel(label)) shortRemove.push(encodeBrLabel(label));
      else longRemove.push(label);
    }
    let shortSet: string[] | null = null;
    let longSet: string[] | null = null;
    if (parsed.values.has("--set-labels")) {
      shortSet = [];
      longSet = [];
      for (const list of all(parsed, "--set-labels")) {
        for (const label of list.split(",")) {
          if (label === "") continue;
          if (fitsBrLabel(label)) shortSet.push(encodeBrLabel(label));
          else longSet.push(label);
        }
      }
    }
    const shortSetJoined = shortSet !== null ? shortSet.join(",") : null;

    let writtenDesign: string | null = null;
    const result = await this.#cas(
      id,
      (row, kept) => {
        writtenDesign = null;
        const holder = typeof row.assignee === "string" ? row.assignee : "";
        if (ifAssignee !== undefined && holder !== ifAssignee) {
          return fail(
            13,
            `guard failed: ${id} is assigned to ${JSON.stringify(holder)}, not ${JSON.stringify(ifAssignee)}`,
          );
        }
        if (ifStatus !== undefined && row.status !== ifStatus) {
          return fail(
            13,
            `guard failed: ${id} has status ${String(row.status)}, not ${ifStatus}`,
          );
        }
        const brArgs: string[] = [];
        let next: Envelope = kept;
        let touchedDesign = false;
        if (claim) {
          if (holder !== "" && holder !== actor && row.status !== "closed") {
            return fail(1, `issue ${id} already claimed by ${holder}`);
          }
          if (row.status !== "open" && row.status !== "in_progress") {
            return fail(1, `issue not claimable: status ${String(row.status)}`);
          }
          const now = Date.now();
          next = {
            ...next,
            lease: {
              started_at:
                holder === actor && kept.lease !== null
                  ? kept.lease.started_at
                  : stamp(now),
              heartbeat_at: stamp(now),
              lease_expires_at: stamp(now + BR_LEASE_MS),
            },
          };
          touchedDesign = true;
          brArgs.push("--assignee", actor, "--status", "in_progress");
        }
        if (patch !== null || unset.length > 0) {
          const merged: Record<string, unknown> = { ...(kept.metadata ?? {}) };
          if (patch !== null) {
            for (const key in patch) {
              if (Object.hasOwn(patch, key)) merged[key] = patch[key];
            }
          }
          for (const key of unset) delete merged[key];
          next = { ...next, metadata: merged };
          touchedDesign = true;
        }
        if (assignee !== undefined && !claim) {
          brArgs.push("--assignee", assignee);
          if (assignee === "" && next.lease !== null) {
            next = { ...next, lease: null };
            touchedDesign = true;
          }
        }
        // Labels too long for br live in the envelope; the rest are br's.
        if (longSet !== null || longAdd.length > 0 || longRemove.length > 0) {
          const longNow = new Set(longSet !== null ? longSet : next.labels);
          for (const label of longAdd) longNow.add(label);
          for (const label of longRemove) longNow.delete(label);
          const longList = [...longNow];
          if (
            longList.length !== next.labels.length ||
            longList.some((label, i) => label !== next.labels[i])
          ) {
            next = { ...next, labels: longList };
            touchedDesign = true;
          }
        }
        if (touchedDesign) {
          writtenDesign = writeEnvelope(next);
          brArgs.push("--design", writtenDesign);
        }
        if (title !== undefined) brArgs.push(`--title=${title}`);
        if (description !== undefined) {
          brArgs.push(`--description=${description}`);
        }
        if (status !== undefined && !claim) {
          brArgs.push("--status", status);
        }
        if (priority !== undefined) brArgs.push("--priority", priority);
        for (const label of shortAdd) brArgs.push("--add-label", label);
        for (const label of shortRemove) brArgs.push("--remove-label", label);
        if (shortSetJoined !== null) {
          brArgs.push("--set-labels", shortSetJoined);
        }
        // br refuses to shrink a text field without --force; bd never asks.
        if (touchedDesign || description !== undefined || title !== undefined) {
          brArgs.push("--force");
        }
        return brArgs;
      },
      (preRow, updatedRow) => {
        const nextLabels =
          shortSet !== null
            ? new Set(shortSet)
            : new Set(
                (Array.isArray(preRow.labels) ? preRow.labels : []).filter(
                  (entry): entry is string => typeof entry === "string",
                ),
              );
        for (const label of shortAdd) nextLabels.add(label);
        for (const label of shortRemove) nextLabels.delete(label);
        const merged: Row = {
          ...preRow,
          ...(updatedRow ?? {}),
          ...(writtenDesign !== null ? { design: writtenDesign } : {}),
          ...(description !== undefined ? { description } : {}),
        };
        if (nextLabels.size > 0 || Array.isArray(preRow.labels)) {
          merged.labels = [...nextLabels];
        }
        return merged;
      },
    );
    if ("refused" in result) return result.refused;
    const issue = await this.#journalIssue("update", id, {
      known: result.after,
    });
    return ok(envelope([issue ?? bdIssueOf(result.row)]));
  }

  async #close(parsed: ParsedArgs): Promise<BrOutcome> {
    const rows: Row[] = [];
    const reason = one(parsed, "--reason", "-r");
    const force = parsed.switches.has("--force");
    for (const id of parsed.positional) {
      const brArgs = ["close", id];
      if (reason !== undefined) brArgs.push(`--reason=${reason}`);
      if (force) brArgs.push("--force");
      const closed = await this.#json(brArgs);
      if (!closed.ok) {
        // br refuses a second close; bd answers the closed issue again.
        const shown = await this.#show(id);
        if ("row" in shown && shown.row.status === "closed") {
          rows.push(bdIssueOf(shown.row));
          continue;
        }
        return closed.outcome;
      }
      const issue = await this.#journalIssue("close", id);
      if (issue !== null) rows.push(issue);
    }
    return ok(envelope(rows));
  }

  async #delete(parsed: ParsedArgs): Promise<BrOutcome> {
    const ids = parsed.positional;
    if (ids.length === 0) return fail(1, "delete requires an issue id");
    if (!parsed.switches.has("--force")) {
      return ok(envelope({ preview: ids }));
    }
    const before: Row[] = [];
    if (this.#ctx.journal) {
      if (ids.length > 1) {
        const shown = await this.#showMany(ids);
        if ("rows" in shown) {
          for (const row of shown.rows) before.push(bdIssueOf(row));
        } else {
          for (const id of ids) {
            const found = await this.#show(id);
            if ("row" in found) before.push(bdIssueOf(found.row));
          }
        }
      } else {
        const shown = await this.#show(ids[0]!);
        if ("row" in shown) before.push(bdIssueOf(shown.row));
      }
    }
    const brArgs = ["delete", ...ids, "--force"];
    if (parsed.switches.has("--hard")) brArgs.push("--hard");
    if (parsed.switches.has("--cascade")) brArgs.push("--cascade");
    const deleted = await this.#json(brArgs);
    if (!deleted.ok) return deleted.outcome;
    await this.#journal(
      before.map((issue) => ({
        op: "delete",
        issue_id: String(issue.id),
        actor: this.#ctx.actor,
        issue,
      })),
    );
    return ok(envelope({ deleted: ids }));
  }

  async #comment(parsed: ParsedArgs): Promise<BrOutcome> {
    const [id, ...words] = parsed.positional;
    if (id === undefined) return fail(1, "comment requires an issue id");
    const text = words.join(" ");
    const added = await this.#json([
      "comments",
      "add",
      id,
      `--message=${text}`,
    ]);
    if (!added.ok) return added.outcome;
    const row = asRecord(added.value) ?? {};
    await this.#journalIssue("comment", id, { needRow: false });
    return ok(
      envelope({
        ...row,
        id: String(row.id ?? ""),
        issue_id: typeof row.issue_id === "string" ? row.issue_id : id,
      }),
    );
  }

  async #heartbeat(parsed: ParsedArgs): Promise<BrOutcome> {
    const id = parsed.positional[0];
    if (id === undefined) return fail(1, "heartbeat requires an issue id");
    const actor = this.#ctx.actor;
    const result = await this.#cas(id, (row, kept) => {
      if (row.assignee !== actor || row.status !== "in_progress") {
        return fail(
          1,
          `heartbeat refused: ${id} claim is no longer held by ${actor}`,
        );
      }
      const now = Date.now();
      return [
        "--design",
        writeEnvelope({
          ...kept,
          lease: {
            started_at: kept.lease?.started_at ?? stamp(now),
            heartbeat_at: stamp(now),
            lease_expires_at: stamp(now + BR_LEASE_MS),
          },
        }),
        "--force",
      ];
    });
    if ("refused" in result) return result.refused;
    return ok(envelope({ id, heartbeat: true }));
  }

  async #unclaim(parsed: ParsedArgs): Promise<BrOutcome> {
    const id = parsed.positional[0];
    if (id === undefined) return fail(1, "unclaim requires an issue id");
    const actor = this.#ctx.actor;
    const ifAssignee = one(parsed, "--if-assignee");
    const force = parsed.switches.has("--force");
    let writtenDesign: string | null = null;
    const result = await this.#cas(
      id,
      (row, kept) => {
        writtenDesign = null;
        const holder = typeof row.assignee === "string" ? row.assignee : "";
        if (ifAssignee !== undefined && holder !== ifAssignee) {
          return fail(
            13,
            `guard failed: ${id} is assigned to ${JSON.stringify(holder)}, not ${JSON.stringify(ifAssignee)}`,
          );
        }
        if (
          ifAssignee === undefined &&
          !force &&
          holder !== "" &&
          holder !== actor
        ) {
          return fail(1, `issue ${id} already claimed by ${holder}`);
        }
        const brArgs = ["--assignee", ""];
        if (row.status === "in_progress") brArgs.push("--status", "open");
        if (kept.lease !== null) {
          writtenDesign = writeEnvelope({ ...kept, lease: null });
          brArgs.push("--design", writtenDesign, "--force");
        }
        return brArgs;
      },
      (preRow, updatedRow) => ({
        ...preRow,
        ...(updatedRow ?? {}),
        ...(writtenDesign !== null ? { design: writtenDesign } : {}),
      }),
    );
    if ("refused" in result) return result.refused;
    const issue = await this.#journalIssue("update", id, {
      known: result.after,
    });
    return ok(envelope([issue ?? bdIssueOf(result.row)]));
  }

  async #dep(verb: "add" | "remove", parsed: ParsedArgs): Promise<BrOutcome> {
    const [from, to] = parsed.positional;
    if (from === undefined || to === undefined) {
      return fail(1, `dep ${verb} requires two issue ids`);
    }
    const brArgs = ["dep", verb, from, to];
    const type = one(parsed, "--type", "-t");
    if (verb === "add" && type !== undefined) brArgs.push("--type", type);
    const done = await this.#json(brArgs);
    if (!done.ok) return done.outcome;
    await this.#journalIssue(verb === "add" ? "dep_add" : "dep_remove", from, {
      needRow: false,
    });
    return ok(envelope(done.value));
  }

  async #label(verb: "add" | "remove", parsed: ParsedArgs): Promise<BrOutcome> {
    const [id, ...labels] = parsed.positional;
    if (id === undefined || labels.length === 0) {
      return fail(1, `label ${verb} requires an issue id and a label`);
    }
    if (labels.every(fitsBrLabel)) {
      const brArgs = ["label", verb, id];
      for (const label of labels) brArgs.push("--label", encodeBrLabel(label));
      const done = await this.#json(brArgs);
      if (!done.ok) return done.outcome;
      await this.#journalIssue("update", id, { needRow: false });
    } else {
      // A label too long for br lives in the envelope: an update writes it.
      const updated = await this.#update({
        positional: [id],
        values: new Map([
          [verb === "add" ? "--add-label" : "--remove-label", labels],
        ]),
        switches: new Set(),
      });
      if (updated.kind !== "exit" || updated.code !== 0) return updated;
    }
    return ok(
      envelope(
        labels.map((label) => ({
          issue_id: id,
          label,
          status: verb === "add" ? "added" : "removed",
        })),
      ),
    );
  }

  async #labels(parsed: ParsedArgs): Promise<BrOutcome> {
    const id = parsed.positional[0];
    if (id === undefined) return fail(1, "label list requires an issue id");
    const shown = await this.#show(id);
    if (!("row" in shown)) return shown.missing;
    return ok(envelope(bdIssueOf(shown.row).labels ?? []));
  }

  async #labelsAll(): Promise<BrOutcome> {
    // Run the short-label summary and the envelope scan in parallel.
    const [answer, listed] = await Promise.all([
      this.#json(["label", "list-all"]),
      this.#json(["list", "--all", "--limit", "0"]),
    ]);
    if (!answer.ok) return answer.outcome;
    if (!listed.ok) return listed.outcome;
    const counts = new Map<string, number>();
    const rawLabels = Array.isArray(answer.value) ? answer.value : [];
    for (let i = 0; i < rawLabels.length; i += 1) {
      const row = rawLabels[i];
      if (!isRow(row) || typeof row.label !== "string") continue;
      const label = decodeBrLabel(row.label);
      const count = typeof row.count === "number" ? row.count : 1;
      counts.set(label, (counts.get(label) ?? 0) + count);
    }
    // Labels too long for br live in each issue's envelope: count them too.
    // Fast-path skip JSON parsing for issues whose design doesn't carry `"labels"`.
    const issues = Array.isArray(listed.value)
      ? listed.value
      : ((asRecord(listed.value)?.issues as unknown[] | undefined) ?? []);
    for (let i = 0; i < issues.length; i += 1) {
      const row = issues[i];
      if (!isRow(row)) continue;
      if (typeof row.design !== "string" || !row.design.includes('"labels"')) {
        continue;
      }
      const envLabels = readEnvelope(row.design).labels;
      if (envLabels.length === 0) continue;
      if (envLabels.length === 1) {
        const label = envLabels[0]!;
        counts.set(label, (counts.get(label) ?? 0) + 1);
      } else {
        for (const label of new Set(envLabels)) {
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
      }
    }
    return ok(
      envelope(
        [...counts]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([label, count]) => ({ label, count })),
      ),
    );
  }

  async #tail(parsed: ParsedArgs): Promise<BrOutcome> {
    const since = Number(one(parsed, "--since") ?? "0");
    if (!Number.isSafeInteger(since) || since < 0) {
      return fail(
        1,
        "invalid --since: expected a non-negative sequence number",
      );
    }
    const lines = tailJournal(this.#ctx.dir, since, this.#cache);
    return ok(
      lines.map((line) => JSON.stringify(line)).join("\n") +
        (lines.length > 0 ? "\n" : ""),
    );
  }

  /**
   * `bd batch -f <file>`: creates, closes, updates, and dep edits, applied
   * one at a time. When a line fails, the issues the batch created are
   * deleted again and the failure is answered, so a failed batch leaves no
   * half-made work behind.
   */
  async #batchFile(parsed: ParsedArgs): Promise<BrOutcome> {
    const file = one(parsed, "-f", "--file");
    if (file === undefined) return fail(1, "batch requires -f <file>");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      return fail(1, `batch: can't read ${file}: ${String(error)}`);
    }
    const results: { line: number; op: string; target: string }[] = [];
    const made: string[] = [];
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") continue;
      const tokens = tokenize(line);
      const [op, ...rest] = tokens;
      let outcome: BrOutcome;
      let target = "";
      switch (op) {
        case "create": {
          const [type, priority, title] = rest;
          outcome = await this.#create(
            parseArgs([
              "--title",
              title ?? "",
              "--type",
              type ?? "task",
              "--priority",
              priority ?? "2",
              "--silent",
            ]),
          );
          if (outcome.kind === "exit" && outcome.code === 0) {
            target = outcome.stdout.trim();
            made.push(target);
          }
          break;
        }
        case "close": {
          const [id, reason] = rest;
          target = id ?? "";
          outcome = await this.#close(
            parseArgs([
              target,
              ...(reason !== undefined ? ["--reason", reason] : []),
            ]),
          );
          break;
        }
        case "update": {
          const [id, ...fields] = rest;
          target = id ?? "";
          const args: string[] = [target];
          for (const field of fields) {
            const eq = field.indexOf("=");
            if (eq < 0) continue;
            const key = field.slice(0, eq);
            const value = field.slice(eq + 1);
            if (key === "force") continue;
            args.push(`--${key}`, value);
          }
          outcome = await this.#update(parseArgs(args));
          break;
        }
        case "dep": {
          const [verb, from, to, type] = rest;
          target = from ?? "";
          outcome = await this.#dep(
            verb === "remove" ? "remove" : "add",
            parseArgs([
              from ?? "",
              to ?? "",
              ...(type !== undefined ? ["--type", type] : []),
            ]),
          );
          break;
        }
        default:
          outcome = fail(
            1,
            `batch line ${index + 1}: unknown operation ${op ?? ""}`,
          );
      }
      if (outcome.kind !== "exit" || outcome.code !== 0) {
        if (made.length > 0) {
          await this.#delete(parseArgs([...made, "--force"]));
        }
        return outcome;
      }
      results.push({
        line: index + 1,
        op: op === "dep" ? `dep ${rest[0] ?? ""}` : (op ?? ""),
        target,
      });
    }
    return ok(envelope({ operations: results.length, results }));
  }
}
