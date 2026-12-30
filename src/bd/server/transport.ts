/**
 * Server-Authority HTTP/JSON transport (`ServerTransport`): speaks the full
 * `BdTransport` contract over HTTP/JSON (plus NDJSON and SSE event streams)
 * against a shared `bd serve` instance or proxied Beads authority server for
 * multi-machine agent fleets.
 */
import type { ServerCapabilityMetadata } from "../capabilities.ts";
import {
  corrupt,
  decodeBatchResult,
  decodeComment,
  decodeIssue,
  formatCommand,
  isJournaledWrite,
  parseEventCursor,
  parseJournalRecords,
  renderBatchLine,
  truncationFromGap,
  type BdBatchOp,
  type BdBatchResult,
  type BdComment,
  type BdEventsPage,
  type BdIssue,
  type BdJournalRecord,
  type BdResult,
  type BdUpdateFields,
} from "../codec.ts";
import type { Engine } from "../engine.ts";
import {
  BdArgumentError,
  BdClaimRaceError,
  BdError,
  BdFrozenError,
  BdJournalTruncatedError,
  BdLostGuardError,
  BdNotHolderError,
  BdTransportError,
  classifyBdExit,
  commandLabel,
  unwrapEnvelope,
} from "../errors.ts";
import { parseBdVersion, type BdVersion } from "../version.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 150;
const DEFAULT_RETRY_MAX_MS = 2_000;
const JOURNAL_PROBE_TTL_MS = 10_000;

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  429, 502, 503, 504,
]);

const IDEMPOTENT_READ_VERBS: ReadonlySet<string> = new Set([
  "--version",
  "version",
  "--help",
  "help",
  "show",
  "list",
]);

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Options for constructing a {@link ServerTransport}. */
export interface ServerTransportOptions {
  /** Base HTTP(S) URL of the `bd serve` or proxied Beads authority server. */
  url: string;
  /** Stable writing identity sent via `X-Beads-Actor` and RPC payloads. */
  actor: string;
  /** Optional bearer token sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Optional static HTTP headers attached to every request. */
  headers?: Readonly<Record<string, string>>;
  /** Engine backing the remote tracker; defaults to `"bd"`. */
  engine?: Engine;
  /** Per-request timeout in milliseconds; defaults to 30,000 ms. */
  timeoutMs?: number;
  /** Maximum response body size in bytes; defaults to 16 MiB. */
  maxResponseBytes?: number;
  /** Maximum retry attempts for idempotent reads and 429/502/503/504 responses; defaults to 3. */
  maxRetries?: number;
  /** Initial exponential backoff delay in ms; defaults to 150 ms. */
  retryBaseMs?: number;
  /** Maximum backoff delay per retry in ms; defaults to 2,000 ms. */
  retryMaxMs?: number;
  /** Carry `BD_EVENTS_JOURNAL=1` / `X-Beads-Journal: 1` by default on invocations. */
  journal?: boolean;
}

/** Per-invocation options accepted by {@link ServerTransport} methods. */
export interface ServerCallOptions {
  extraEnv?: Readonly<Record<string, string>>;
  omitEnv?: readonly string[];
  signal?: AbortSignal;
}

/** Shared structural contract implemented by both `BdTransport` and `ServerTransport`. */
export interface BdTransportClient {
  readonly engine: Engine;
  onWrite(listener: () => void): () => void;
  run(
    args: readonly string[],
    options?: {
      extraEnv?: Readonly<Record<string, string>>;
      omitEnv?: readonly string[];
    },
  ): Promise<BdResult>;
  version(): Promise<BdVersion>;
  create(input: {
    title: string;
    type?: string;
    priority?: number;
    description?: string;
  }): Promise<BdIssue>;
  show(id: string): Promise<BdIssue>;
  update(id: string, fields: BdUpdateFields): Promise<BdIssue>;
  claim(id: string): Promise<BdIssue>;
  close(id: string, reason?: string): Promise<BdIssue>;
  comment(id: string, text: string): Promise<BdComment>;
  heartbeat(id: string): Promise<void>;
  batch(
    ops: readonly BdBatchOp[],
    options?: { extraEnv?: Readonly<Record<string, string>> },
  ): Promise<BdBatchResult>;
  tailEvents(cursor: string): Promise<BdEventsPage>;
  journalEnabled(): Promise<boolean>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Validate and normalize a server-authority base URL:
 * - requires `http:` or `https:` scheme
 * - rejects embedded URL credentials, query parameters, and hash fragments
 * - strips trailing slashes while preserving any sub-path prefix
 */
export function normalizeServerBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    throw new TypeError("ServerTransport requires a non-empty base URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError(
      `ServerTransport received an invalid base URL: ${JSON.stringify(rawUrl)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(
      `ServerTransport base URL must use http or https (got ${JSON.stringify(parsed.protocol)})`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TypeError(
      "ServerTransport base URL must not embed credentials; pass `token` or `headers` instead",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError(
      "ServerTransport base URL must not include query parameters or hash fragments",
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function validateCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new TypeError(
        `ServerTransport received an invalid HTTP header name: ${JSON.stringify(name)}`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new TypeError(
        `ServerTransport header ${JSON.stringify(name)} contains disallowed control characters`,
      );
    }
    out[name] = value;
  }
  return out;
}

/** Whether a `bd` argv invocation is a pure read safe to retry on transient network drops. */
export function isIdempotentReadCommand(args: readonly string[]): boolean {
  const verb = args[0];
  if (verb === undefined) return false;
  if (args.includes("--help") || args.includes("-h")) return true;
  if (IDEMPOTENT_READ_VERBS.has(verb)) return true;
  const sub = args[1];
  if (verb === "events" && sub === "tail") return true;
  if (verb === "config" && sub === "get") return true;
  if (verb === "label" && (sub === "list" || sub === "list-all")) return true;
  return false;
}

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (headerValue === null) return null;
  const trimmed = headerValue.trim();
  if (trimmed === "") return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1_000);
    }
    return null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface SseEventsDecode {
  readonly page:
    | { kind: "records"; events: BdJournalRecord[] }
    | { kind: "truncated"; floor: number; head: number | null }
    | { kind: "disabled" };
}

/**
 * Decode a `text/event-stream` response body carrying journal events, optional
 * `: keepalive` comments, multi-line `data:` blocks, and `truncated`/`disabled`
 * control events.
 */
function parseSseJournalStream(command: string, raw: string): SseEventsDecode {
  const dataLines: string[] = [];
  let eventType = "message";
  const ndjsonPayloads: string[] = [];

  const flushFrame = (): SseEventsDecode | null => {
    if (dataLines.length === 0) {
      eventType = "message";
      return null;
    }
    const payload = dataLines.join("\n").trim();
    dataLines.length = 0;
    const currentType = eventType;
    eventType = "message";
    if (payload === "") return null;

    if (currentType === "disabled") {
      return { page: { kind: "disabled" } };
    }

    if (payload.charCodeAt(0) === 123) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        throw corrupt(
          command,
          command,
          "unparseable SSE journal event payload",
        );
      }
      const record = asRecord(parsed);
      if (record !== null) {
        if (record.kind === "disabled" || record.code === "journal_disabled") {
          return { page: { kind: "disabled" } };
        }
        if (
          currentType === "truncated" ||
          record.kind === "truncated" ||
          record.code === "events_journal_truncated"
        ) {
          if (typeof record.floor !== "number") {
            throw corrupt(
              command,
              command,
              "SSE truncation event missing numeric floor",
            );
          }
          return {
            page: {
              kind: "truncated",
              floor: record.floor,
              head: typeof record.head === "number" ? record.head : null,
            },
          };
        }
      }
      // Normalize multi-line SSE `data:` JSON frames into a single NDJSON line
      // so `parseJournalRecords`'s newline splitter never bisects a record.
      ndjsonPayloads.push(JSON.stringify(parsed));
      return null;
    } else if (currentType === "truncated") {
      throw corrupt(command, command, "unparseable SSE truncation event");
    }

    ndjsonPayloads.push(payload);
    return null;
  };

  const lines = raw.split(/\r\n|\n|\r/);
  for (const line of lines) {
    if (line === "") {
      const control = flushFrame();
      if (control !== null) return control;
      continue;
    }
    if (line.charCodeAt(0) === 58) {
      // SSE comment / keepalive (`: ...`).
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      eventType = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  const trailing = flushFrame();
  if (trailing !== null) return trailing;

  const events = parseJournalRecords(command, ndjsonPayloads.join("\n"));
  return { page: { kind: "records", events } };
}

function extractErrorDetails(bodyText: string): {
  record: Record<string, unknown> | null;
  code: string;
  message: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  floor: number | null;
  head: number | null;
} {
  let parsed: unknown = undefined;
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
  }
  const top = asRecord(parsed);
  const dataRec = asRecord(top?.data);
  const errField = top?.error ?? dataRec?.error;
  const errRec = asRecord(errField);

  const code =
    typeof top?.code === "string"
      ? top.code
      : typeof errRec?.code === "string"
        ? errRec.code
        : typeof dataRec?.code === "string"
          ? dataRec.code
          : "";

  const message =
    typeof errField === "string"
      ? errField
      : typeof errRec?.message === "string"
        ? errRec.message
        : typeof top?.message === "string"
          ? top.message
          : typeof top?.stderr === "string" && top.stderr.trim() !== ""
            ? top.stderr.trim()
            : trimmed.slice(0, 300);

  const exitCode =
    typeof top?.exitCode === "number" && Number.isInteger(top.exitCode)
      ? top.exitCode
      : typeof top?.exit_code === "number" && Number.isInteger(top.exit_code)
        ? top.exit_code
        : null;

  const stdout = typeof top?.stdout === "string" ? top.stdout : bodyText;
  const stderr = typeof top?.stderr === "string" ? top.stderr : message;

  const floorRaw = top?.floor ?? errRec?.floor ?? dataRec?.floor;
  const headRaw = top?.head ?? errRec?.head ?? dataRec?.head;
  const floor = typeof floorRaw === "number" ? floorRaw : null;
  const head = typeof headRaw === "number" ? headRaw : null;

  return {
    record: top,
    code,
    message,
    exitCode,
    stdout,
    stderr,
    floor,
    head,
  };
}

function isFrozenFailure(
  status: number,
  details: ReturnType<typeof extractErrorDetails>,
): boolean {
  return (
    status === 423 ||
    details.exitCode === 14 ||
    details.code === "frozen" ||
    details.code === "tracker_frozen" ||
    details.code === "workspace_frozen"
  );
}

/**
 * HTTP/JSON transport implementing the full `BdTransport` contract against a
 * shared `bd serve` or proxied Beads server-authority deployment.
 */
export class ServerTransport implements BdTransportClient {
  readonly #baseUrl: string;
  readonly #actor: string;
  readonly #token: string | undefined;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #engineExplicit: boolean;
  #engine: Engine;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #maxRetries: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #journal: boolean;
  #journalEnabledTrue = false;
  #journalProbeNotBefore = 0;
  #eventsEndpointUnsupported = false;
  readonly #writeListeners = new Set<() => void>();

  constructor(options: ServerTransportOptions) {
    this.#baseUrl = normalizeServerBaseUrl(options.url);
    if (options.actor.trim() === "") {
      throw new TypeError("ServerTransport requires an actor identity");
    }
    if (options.token !== undefined && /[\r\n\0]/.test(options.token)) {
      throw new TypeError(
        "ServerTransport bearer token contains disallowed control characters",
      );
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new TypeError(
        "ServerTransport timeoutMs must be a positive number",
      );
    }
    if (
      options.maxResponseBytes !== undefined &&
      (!Number.isSafeInteger(options.maxResponseBytes) ||
        options.maxResponseBytes <= 0)
    ) {
      throw new TypeError(
        "ServerTransport maxResponseBytes must be a positive integer",
      );
    }
    if (
      options.maxRetries !== undefined &&
      (!Number.isSafeInteger(options.maxRetries) || options.maxRetries < 0)
    ) {
      throw new TypeError(
        "ServerTransport maxRetries must be a non-negative integer",
      );
    }
    this.#actor = options.actor;
    this.#token = options.token;
    this.#headers = validateCustomHeaders(options.headers);
    this.#engineExplicit = options.engine !== undefined;
    this.#engine = options.engine ?? "bd";
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.#retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.#journal = options.journal ?? false;
  }

  /** Normalized base URL (without trailing slash) this transport speaks to. */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  /** Engine backing the remote Beads server (`"bd"` or `"br"`). */
  get engine(): Engine {
    return this.#engine;
  }

  /**
   * Subscribe to successful journaled writes dispatched through this transport
   * instance so in-process pollers and watchers wake immediately.
   */
  onWrite(listener: () => void): () => void {
    this.#writeListeners.add(listener);
    return () => {
      this.#writeListeners.delete(listener);
    };
  }

  #notifyWrite(): void {
    const size = this.#writeListeners.size;
    if (size === 0) return;
    if (size === 1) {
      const only = this.#writeListeners.values().next().value;
      only?.();
      return;
    }
    for (const listener of [...this.#writeListeners]) listener();
  }

  #buildHeaders(extra: {
    actor: string;
    journal: boolean;
    accept: string;
    jsonBody: boolean;
  }): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.#headers,
      accept: extra.accept,
      "x-beads-actor": extra.actor,
    };
    if (extra.jsonBody) {
      headers["content-type"] = "application/json";
    }
    if (extra.journal) {
      headers["x-beads-journal"] = "1";
    }
    if (this.#token !== undefined && this.#token !== "") {
      headers.authorization = `Bearer ${this.#token}`;
    }
    return headers;
  }

  async #readBoundedBody(
    response: Response,
    command: string,
    label: string,
  ): Promise<string> {
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
      const bytes = Number(declaredLength.trim());
      if (bytes > this.#maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new BdTransportError({
          command,
          message: `${label}: server response Content-Length (${bytes} bytes) exceeds maxResponseBytes (${this.#maxResponseBytes})`,
        });
      }
    }

    if (response.body === null) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parts: string[] = [];
    let totalBytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > this.#maxResponseBytes) {
          await reader.cancel().catch(() => undefined);
          throw new BdTransportError({
            command,
            message: `${label}: server response exceeded maxResponseBytes (${this.#maxResponseBytes})`,
          });
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail !== "") parts.push(tail);
    } finally {
      reader.releaseLock();
    }

    if (parts.length === 0) return "";
    if (parts.length === 1) return parts[0]!;
    return parts.join("");
  }

  #computeBackoffMs(attempt: number, retryAfterHeader: string | null): number {
    const retryAfter = parseRetryAfterMs(retryAfterHeader);
    if (retryAfter !== null) {
      return Math.min(retryAfter, this.#timeoutMs);
    }
    const exp = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** attempt);
    return Math.round(exp * (0.75 + 0.5 * Math.random()));
  }

  async #request(params: {
    method: "GET" | "POST";
    path: string;
    command: string;
    label: string;
    actor: string;
    journal: boolean;
    accept: string;
    bodyJson?: string;
    retryNetworkErrors: boolean;
    signal?: AbortSignal;
  }): Promise<{ status: number; headers: Headers; bodyText: string }> {
    const url = `${this.#baseUrl}${params.path}`;
    const headers = this.#buildHeaders({
      actor: params.actor,
      journal: params.journal,
      accept: params.accept,
      jsonBody: params.bodyJson !== undefined,
    });

    for (let attempt = 0; ; attempt += 1) {
      if (params.signal?.aborted) {
        throw new BdTransportError({
          command: params.command,
          message: `${params.label}: request aborted`,
        });
      }

      const timeoutController = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, this.#timeoutMs);

      const requestSignal =
        params.signal !== undefined
          ? AbortSignal.any([params.signal, timeoutController.signal])
          : timeoutController.signal;

      let response: Response;
      let bodyText: string;
      try {
        response = await fetch(url, {
          method: params.method,
          headers,
          ...(params.bodyJson !== undefined ? { body: params.bodyJson } : {}),
          signal: requestSignal,
        });
        bodyText = await this.#readBoundedBody(
          response,
          params.command,
          params.label,
        );
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof BdError) throw error;
        if (params.signal?.aborted) {
          throw new BdTransportError({
            command: params.command,
            message: `${params.label}: request aborted`,
          });
        }
        if (timedOut) {
          throw new BdTransportError({
            command: params.command,
            message: `${params.label} timed out after ${this.#timeoutMs}ms`,
          });
        }
        if (params.retryNetworkErrors && attempt < this.#maxRetries) {
          const delayMs = this.#computeBackoffMs(attempt, null);
          try {
            await abortableSleep(delayMs, params.signal);
          } catch {
            throw new BdTransportError({
              command: params.command,
              message: `${params.label}: request aborted`,
            });
          }
          continue;
        }
        throw new BdTransportError({
          command: params.command,
          message: `${params.label}: HTTP request failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      } finally {
        clearTimeout(timer);
      }

      if (
        RETRYABLE_HTTP_STATUSES.has(response.status) &&
        attempt < this.#maxRetries
      ) {
        const details = extractErrorDetails(bodyText);
        // Never spin-retry an explicit migration freeze (exit 14 / frozen):
        // surface BdFrozenError immediately so callers can back off or 503.
        if (!isFrozenFailure(response.status, details)) {
          const delayMs = this.#computeBackoffMs(
            attempt,
            response.headers.get("retry-after"),
          );
          try {
            await abortableSleep(delayMs, params.signal);
          } catch {
            throw new BdTransportError({
              command: params.command,
              message: `${params.label}: request aborted`,
            });
          }
          continue;
        }
      }

      return {
        status: response.status,
        headers: response.headers,
        bodyText,
      };
    }
  }

  #classifyHttpFailure(
    args: readonly string[],
    status: number,
    bodyText: string,
  ): BdError {
    const command = formatCommand(args);
    const label = commandLabel(args);
    const details = extractErrorDetails(bodyText);

    if (details.exitCode !== null && details.exitCode !== 0) {
      return classifyBdExit(
        args,
        details.exitCode,
        details.stdout,
        details.stderr,
      );
    }

    if (isFrozenFailure(status, details)) {
      return new BdFrozenError({
        command,
        exitCode: 14,
        stdout: details.stdout,
        stderr: details.stderr,
        message: `${label}: workspace is frozen for migration; retry later (HTTP ${status}): ${details.message}`,
      });
    }

    if (
      (details.code === "events_journal_truncated" || status === 410) &&
      details.floor !== null
    ) {
      return new BdJournalTruncatedError({
        command,
        exitCode: 1,
        stdout: details.stdout,
        stderr: details.stderr,
        floor: details.floor,
        head: details.head,
        message: `${label}: events journal truncated: checkpoint is below the retained window (floor ${details.floor})`,
      });
    }

    if (
      status === 400 ||
      status === 413 ||
      status === 422 ||
      details.code === "invalid_argument" ||
      details.code === "argument_error"
    ) {
      return new BdArgumentError({
        command,
        exitCode: details.exitCode,
        stdout: details.stdout,
        stderr: details.stderr,
        message: `${label}: ${details.message || `server rejected arguments (HTTP ${status})`}`,
      });
    }

    if (status === 409) {
      const verb = args[0] ?? "";
      if (details.code === "not_holder" || verb === "heartbeat") {
        return new BdNotHolderError({
          command,
          exitCode: 1,
          stdout: details.stdout,
          stderr: details.stderr,
          message: `${label}: the claim is no longer ours: ${details.message}`,
        });
      }
      if (
        details.code === "lost_guard" ||
        verb === "unclaim" ||
        args.includes("--if-assignee")
      ) {
        return new BdLostGuardError({
          command,
          exitCode: 13,
          stdout: details.stdout,
          stderr: details.stderr,
          message: `${label}: guard precondition no longer held: ${details.message}`,
        });
      }
      if (details.code === "claim_race" || args.includes("--claim")) {
        return new BdClaimRaceError({
          command,
          exitCode: 1,
          stdout: details.stdout,
          stderr: details.stderr,
          message: `${label}: claim lost to another actor: ${details.message}`,
        });
      }
      const classified = classifyBdExit(
        args,
        1,
        details.stdout,
        details.stderr,
      );
      if (!(classified instanceof BdTransportError)) {
        return classified;
      }
      return new BdClaimRaceError({
        command,
        exitCode: 1,
        stdout: details.stdout,
        stderr: details.stderr,
        message: `${label}: conflict (HTTP 409): ${details.message}`,
      });
    }

    return new BdTransportError({
      command,
      exitCode: details.exitCode,
      stdout: details.stdout,
      stderr: details.stderr,
      message: `${label} failed with HTTP ${status}: ${details.message || `HTTP ${status}`}`,
    });
  }

  #decodeRunSuccess(args: readonly string[], bodyText: string): BdResult {
    const trimmed = bodyText.trim();
    if (trimmed.startsWith("{")) {
      let parsed: unknown = undefined;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
      const record = asRecord(parsed);
      if (record !== null) {
        const exitCode =
          typeof record.exitCode === "number" &&
          Number.isInteger(record.exitCode)
            ? record.exitCode
            : typeof record.exit_code === "number" &&
                Number.isInteger(record.exit_code)
              ? record.exit_code
              : null;

        if (exitCode !== null) {
          const stdout =
            typeof record.stdout === "string"
              ? record.stdout
              : record.data !== undefined
                ? JSON.stringify({ data: record.data })
                : "";
          const stderr = typeof record.stderr === "string" ? record.stderr : "";
          if (exitCode !== 0) {
            throw classifyBdExit(args, exitCode, stdout, stderr);
          }
          const unwrapped = unwrapEnvelope(stdout);
          const data = record.data !== undefined ? record.data : unwrapped.data;
          if (
            data === undefined &&
            (args[0] === "list" || args[0] === "show") &&
            args.includes("--json")
          ) {
            throw corrupt(
              formatCommand(args),
              commandLabel(args),
              `expected JSON, got ${stdout.length} characters that don't parse`,
            );
          }
          return { data, raw: stdout };
        }
      }
    }

    const unwrapped = unwrapEnvelope(bodyText);
    if (
      unwrapped.data === undefined &&
      (args[0] === "list" || args[0] === "show") &&
      args.includes("--json")
    ) {
      throw corrupt(
        formatCommand(args),
        commandLabel(args),
        `expected JSON, got ${bodyText.length} characters that don't parse`,
      );
    }
    return { data: unwrapped.data, raw: bodyText };
  }

  /**
   * Probe optional server capability metadata (`GET <baseUrl>/v1/capabilities`).
   * Returns `null` when the remote server does not implement the endpoint.
   */
  async serverCapabilities(
    options: { signal?: AbortSignal } = {},
  ): Promise<ServerCapabilityMetadata | null> {
    const response = await this.#request({
      method: "GET",
      path: "/v1/capabilities",
      command: "bd serve capabilities",
      label: "bd serve capabilities",
      actor: this.#actor,
      journal: false,
      accept: "application/json",
      retryNetworkErrors: true,
      signal: options.signal,
    });
    if (
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501
    ) {
      return null;
    }
    if (response.status < 200 || response.status >= 300) {
      throw this.#classifyHttpFailure(
        ["--version"],
        response.status,
        response.bodyText,
      );
    }
    const unwrapped = unwrapEnvelope(response.bodyText);
    const payload = asRecord(unwrapped.data);
    if (payload === null) {
      throw corrupt(
        "bd serve capabilities",
        "bd serve capabilities",
        "expected JSON object from /v1/capabilities",
      );
    }
    const engine =
      payload.engine === "bd" || payload.engine === "br"
        ? payload.engine
        : undefined;
    if (engine !== undefined) {
      this.#engine = engine;
    }
    const versionField =
      typeof payload.version === "string" ? payload.version : undefined;

    return {
      ...(engine !== undefined && { engine }),
      ...(versionField !== undefined && { version: versionField }),
      ...(typeof payload.supportsEventsJournal === "boolean" && {
        supportsEventsJournal: payload.supportsEventsJournal,
      }),
      ...(typeof payload.supportsServe === "boolean" && {
        supportsServe: payload.supportsServe,
      }),
      ...(typeof payload.supportsWatch === "boolean" && {
        supportsWatch: payload.supportsWatch,
      }),
      ...(typeof payload.supportsRepliesToDep === "boolean" && {
        supportsRepliesToDep: payload.supportsRepliesToDep,
      }),
      ...(typeof payload.supportsMetadataMerge === "boolean" && {
        supportsMetadataMerge: payload.supportsMetadataMerge,
      }),
      ...(typeof payload.supportsGuardedClaim === "boolean" && {
        supportsGuardedClaim: payload.supportsGuardedClaim,
      }),
    };
  }

  /**
   * Execute one `bd` argv invocation over `POST <baseUrl>/v1/run` with
   * full `BdError` classification, timeout, `AbortSignal`, and retry support.
   */
  async run(
    args: readonly string[],
    options: ServerCallOptions & { stdin?: string } = {},
  ): Promise<BdResult> {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i]!.includes("\0")) {
        throw new BdArgumentError({
          command: formatCommand(args),
          message: `${commandLabel(args)}: the input carries a NUL byte, which no command argument can hold`,
        });
      }
    }

    const omitted = options.omitEnv;
    const journal =
      !(omitted !== undefined && omitted.includes("BD_EVENTS_JOURNAL")) &&
      (this.#journal || options.extraEnv?.BD_EVENTS_JOURNAL === "1");
    const actor = options.extraEnv?.BEADS_ACTOR ?? this.#actor;

    const envPayload: Record<string, string> = {};
    if (options.extraEnv !== undefined) {
      for (const [k, v] of Object.entries(options.extraEnv)) {
        if (omitted !== undefined && omitted.includes(k)) continue;
        envPayload[k] = v;
      }
    }

    const bodyJson = JSON.stringify({
      args,
      actor,
      journal,
      ...(Object.keys(envPayload).length > 0 && { env: envPayload }),
      ...(options.stdin !== undefined && { stdin: options.stdin }),
    });

    const response = await this.#request({
      method: "POST",
      path: "/v1/run",
      command: formatCommand(args),
      label: commandLabel(args),
      actor,
      journal,
      accept: "application/json",
      bodyJson,
      retryNetworkErrors: isIdempotentReadCommand(args),
      signal: options.signal,
    });

    if (response.status < 200 || response.status >= 300) {
      throw this.#classifyHttpFailure(args, response.status, response.bodyText);
    }

    const result = this.#decodeRunSuccess(args, response.bodyText);
    if (
      this.#writeListeners.size > 0 &&
      isJournaledWrite(args, options, this.#journal)
    ) {
      this.#notifyWrite();
    }
    return result;
  }

  /** Live-probe the remote server's `bd`/`br` version. */
  async version(options: { signal?: AbortSignal } = {}): Promise<BdVersion> {
    const result = await this.run(["--version"], options);
    const dataRec = asRecord(result.data);
    const versionCandidate =
      typeof result.data === "string"
        ? result.data
        : typeof dataRec?.version === "string"
          ? dataRec.version
          : result.raw;
    if (!this.#engineExplicit) {
      if (dataRec?.engine === "br" || /^\s*br\b/i.test(versionCandidate)) {
        this.#engine = "br";
      } else if (
        dataRec?.engine === "bd" ||
        /^\s*bd\b/i.test(versionCandidate)
      ) {
        this.#engine = "bd";
      }
    }
    const command = this.#engine === "br" ? "br --version" : "bd --version";
    const parsed = parseBdVersion(versionCandidate);
    if (!parsed) {
      throw corrupt(
        command,
        command,
        `unrecognizable version output: ${JSON.stringify(result.raw.trim().slice(0, 200))}`,
      );
    }
    return parsed;
  }

  /** Create an issue on the remote Beads server. */
  async create(
    input: {
      title: string;
      type?: string;
      priority?: number;
      description?: string;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<BdIssue> {
    const args: string[] = ["create", "--title", input.title, "--json"];
    if (input.type !== undefined) args.push("--type", input.type);
    if (input.priority !== undefined) {
      args.push("--priority", String(input.priority));
    }
    if (input.description !== undefined) {
      args.push("--description", input.description);
    }
    return decodeIssue(args, await this.run(args, options));
  }

  /** Read one issue from the remote Beads server. */
  async show(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdIssue> {
    const args = ["show", id, "--json"];
    return decodeIssue(args, await this.run(args, options));
  }

  /** Update one issue on the remote Beads server. */
  async update(
    id: string,
    fields: BdUpdateFields,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdIssue> {
    if (id === "") throw new TypeError("update requires a non-empty issue id");
    const args = ["update", id, "--json"];
    if (fields.claim) args.push("--claim");
    if (fields.ifAssignee !== undefined) {
      args.push("--if-assignee", fields.ifAssignee);
    }
    if (fields.status !== undefined) args.push("--status", fields.status);
    if (fields.priority !== undefined) {
      args.push("--priority", String(fields.priority));
    }
    if (fields.title !== undefined) args.push("--title", fields.title);
    if (fields.assignee !== undefined) {
      args.push("--assignee", fields.assignee);
    }
    return decodeIssue(args, await this.run(args, options));
  }

  /** Claim an issue for this transport's actor. Losers get a claim race. */
  async claim(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdIssue> {
    return this.update(id, { claim: true }, options);
  }

  /** Close an issue on the remote Beads server. */
  async close(
    id: string,
    reason?: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdIssue> {
    if (id === "") throw new TypeError("close requires a non-empty issue id");
    const args = ["close", id, "--json"];
    if (reason !== undefined) args.push("--reason", reason);
    return decodeIssue(args, await this.run(args, options));
  }

  /** Add a comment to an issue on the remote Beads server. */
  async comment(
    id: string,
    text: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdComment> {
    if (id === "") throw new TypeError("comment requires a non-empty issue id");
    const args = ["comment", id, text, "--json"];
    return decodeComment(args, await this.run(args, options));
  }

  /** Refresh the lease on a held issue. Loss classifies as not-holder. */
  async heartbeat(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    if (id === "") {
      throw new TypeError("heartbeat requires a non-empty issue id");
    }
    await this.run(["heartbeat", id, "--json"], options);
  }

  /**
   * Apply batch operations transactionally over HTTP without writing a local
   * temp file: sends the rendered `bd batch` grammar over `stdin` to `/v1/run`.
   */
  async batch(
    ops: readonly BdBatchOp[],
    options: {
      extraEnv?: Readonly<Record<string, string>>;
      signal?: AbortSignal;
    } = {},
  ): Promise<BdBatchResult> {
    const command = "bd batch -f - --json";
    if (ops.length === 0) return { operations: 0, results: [] };
    const lines = ops.map((op) => renderBatchLine(op));
    const result = await this.run(["batch", "-f", "-", "--json"], {
      extraEnv: options.extraEnv,
      signal: options.signal,
      stdin: `${lines.join("\n")}\n`,
    });
    return decodeBatchResult(command, result);
  }

  /**
   * Tail the remote events journal after `cursor` (`"0"` to start), accepting
   * NDJSON (`application/x-ndjson`), Server-Sent Events (`text/event-stream`),
   * or JSON responses from `GET <baseUrl>/v1/events?since=<seq>`, and falling
   * back to `POST <baseUrl>/v1/run` (`bd events tail`) when `/v1/events` is 404.
   */
  async tailEvents(
    cursor: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BdEventsPage> {
    const command = "bd events tail --since <seq> --json";
    const since = parseEventCursor(cursor, command);

    if (!this.#eventsEndpointUnsupported) {
      const response = await this.#request({
        method: "GET",
        path: `/v1/events?since=${since}`,
        command,
        label: "bd events tail",
        actor: this.#actor,
        journal: true,
        accept: "application/x-ndjson, text/event-stream, application/json",
        retryNetworkErrors: true,
        signal: options.signal,
      });

      if (response.status === 404) {
        this.#eventsEndpointUnsupported = true;
      } else if (response.status === 204) {
        const journalHeader = response.headers
          .get("x-beads-journal")
          ?.toLowerCase();
        if (journalHeader === "disabled" || journalHeader === "0") {
          return { kind: "disabled" };
        }
        return this.#settleEventsList(cursor, since, [], options.signal);
      } else if (response.status < 200 || response.status >= 300) {
        const err = this.#classifyHttpFailure(
          ["events", "tail", "--since", String(since), "--json"],
          response.status,
          response.bodyText,
        );
        if (err instanceof BdJournalTruncatedError) {
          return { kind: "truncated", floor: err.floor, head: err.head };
        }
        throw err;
      } else {
        const journalHeader = response.headers
          .get("x-beads-journal")
          ?.toLowerCase();
        if (journalHeader === "disabled" || journalHeader === "0") {
          return { kind: "disabled" };
        }
        const contentType = (
          response.headers.get("content-type") ?? ""
        ).toLowerCase();
        if (contentType.includes("text/event-stream")) {
          const decoded = parseSseJournalStream(command, response.bodyText);
          if (decoded.page.kind === "disabled") return { kind: "disabled" };
          if (decoded.page.kind === "truncated") return decoded.page;
          return this.#settleEventsList(
            cursor,
            since,
            decoded.page.events,
            options.signal,
          );
        }
        if (contentType.includes("application/json")) {
          return this.#decodeJsonEventsPage(
            command,
            cursor,
            since,
            response.bodyText,
            options.signal,
          );
        }
        const events = parseJournalRecords(command, response.bodyText);
        return this.#settleEventsList(cursor, since, events, options.signal);
      }
    }

    let result: BdResult;
    try {
      result = await this.run(
        ["events", "tail", "--since", String(since), "--json"],
        { extraEnv: { BD_EVENTS_JOURNAL: "1" }, signal: options.signal },
      );
    } catch (error) {
      if (error instanceof BdJournalTruncatedError) {
        return { kind: "truncated", floor: error.floor, head: error.head };
      }
      throw error;
    }
    const events = parseJournalRecords(command, result.raw);
    return this.#settleEventsList(cursor, since, events, options.signal);
  }

  async #decodeJsonEventsPage(
    command: string,
    cursor: string,
    since: number,
    bodyText: string,
    signal?: AbortSignal,
  ): Promise<BdEventsPage> {
    const trimmed = bodyText.trim();
    if (trimmed === "") {
      return this.#settleEventsList(cursor, since, [], signal);
    }
    // Some servers label NDJSON streams as application/json when multi-line.
    if (trimmed.includes("\n") && !trimmed.startsWith("[")) {
      const firstNl = trimmed.indexOf("\n");
      let singleDoc = true;
      try {
        JSON.parse(trimmed);
      } catch {
        singleDoc = false;
      }
      if (!singleDoc && firstNl !== -1) {
        const events = parseJournalRecords(command, trimmed);
        return this.#settleEventsList(cursor, since, events, signal);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw corrupt(command, command, "unparseable JSON events response");
    }
    if (Array.isArray(parsed)) {
      const ndjson = parsed.map((row) => JSON.stringify(row)).join("\n");
      const events = parseJournalRecords(command, ndjson);
      return this.#settleEventsList(cursor, since, events, signal);
    }
    const rec = asRecord(parsed);
    if (rec === null) {
      throw corrupt(command, command, "unexpected JSON events payload");
    }
    if (rec.kind === "disabled" || rec.code === "journal_disabled") {
      return { kind: "disabled" };
    }
    if (rec.kind === "truncated" || rec.code === "events_journal_truncated") {
      if (typeof rec.floor !== "number") {
        throw corrupt(command, command, "truncation payload missing floor");
      }
      return {
        kind: "truncated",
        floor: rec.floor,
        head: typeof rec.head === "number" ? rec.head : null,
      };
    }
    const rows = Array.isArray(rec.events)
      ? rec.events
      : Array.isArray(rec.data)
        ? rec.data
        : null;
    if (rows !== null) {
      const ndjson = rows.map((row) => JSON.stringify(row)).join("\n");
      const events = parseJournalRecords(command, ndjson);
      return this.#settleEventsList(cursor, since, events, signal);
    }
    // Single journal record object.
    const events = parseJournalRecords(command, trimmed);
    return this.#settleEventsList(cursor, since, events, signal);
  }

  async #settleEventsList(
    cursor: string,
    since: number,
    events: BdJournalRecord[],
    signal?: AbortSignal,
  ): Promise<BdEventsPage> {
    if (events.length === 0) {
      if (!this.#journalEnabledTrue) {
        if (Date.now() < this.#journalProbeNotBefore) {
          return { kind: "disabled" };
        }
        const enabled = await this.journalEnabled({ signal });
        if (!enabled) {
          this.#journalProbeNotBefore = Date.now() + JOURNAL_PROBE_TTL_MS;
          return { kind: "disabled" };
        }
        this.#journalEnabledTrue = true;
      }
      return { kind: "records", cursor, events };
    }
    this.#journalEnabledTrue = true;
    const gap = truncationFromGap(since, events);
    if (gap) return { kind: "truncated", floor: gap.floor, head: gap.head };
    const last = events.at(-1);
    return { kind: "records", cursor: String(last?.seq ?? since), events };
  }

  /** Whether the remote Beads workspace reports `events-journal` enabled. */
  async journalEnabled(
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const result = await this.run(["config", "get", "events-journal"], {
      omitEnv: ["BD_EVENTS_JOURNAL"],
      signal: options.signal,
    });
    if (typeof result.data === "boolean") return result.data;
    return result.raw.trim() === "true";
  }
}
