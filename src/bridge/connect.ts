import { AsyncLocalStorage } from "node:async_hooks";
import { board, type Board } from "@vercel/board";

/** Lowercase alphanumeric + hyphen board slug matching Boardwalk D1 board names. */
export const BOARD_SLUG_PATTERN: RegExp =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  429, 500, 502, 503, 504,
]);
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);
const IDEMPOTENT_POST_SUFFIXES: readonly string[] = [
  "/sync/imports",
  "/sync/receipts",
  "/watchers",
];

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 10_000;

/** Cloudflare Access Service Token headers for Boardwalk deployments behind Zero Trust. */
export interface CloudflareAccessAuth {
  clientId: string;
  clientSecret: string;
}

/** Bounded HTTP 429 / 5xx retry configuration for remote board connections. */
export interface BoardRetryOptions {
  /** Maximum retry attempts after the initial try. Default 3. */
  maxRetries?: number;
  /** Initial exponential backoff base delay in ms. Default 250. */
  baseDelayMs?: number;
  /** Upper bound on any backoff or Retry-After sleep in ms. Default 10_000. */
  maxDelayMs?: number;
  /** Whether to apply jitter to exponential backoff delays. Default true. */
  jitter?: boolean;
  /** Allow retrying non-idempotent POST requests when body is replayable. Default false. */
  retryNonIdempotent?: boolean;
  /** Optional deterministic RNG in [0, 1) for tests. */
  random?: () => number;
}

/** Options for connecting to a remote or local HTTP board via `boardAt()`. */
export interface BoardAtOptions {
  /** Multi-board slug appended as `/boards/<slug>` (matching Boardwalk routing). */
  board?: string;
  /**
   * Explicit bearer token for this side only (`Authorization: Bearer <token>`).
   * Pass `null` to explicitly strip `Authorization` so an ambient `BOARD_TOKEN`
   * for another side cannot leak into this connection.
   */
  token?: string | null;
  /** Cloudflare Access Service Token headers (`CF-Access-Client-Id` / `CF-Access-Client-Secret`). */
  cfAccess?: CloudflareAccessAuth;
  /** Additional static headers sent only to the board's own origin. */
  headers?: Readonly<Record<string, string>>;
  /** Bounded retry/backoff on HTTP 429 & 5xx. Pass `false` to disable retries. */
  retry?: BoardRetryOptions | false;
  /** Underlying fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof fetch;
}

/** Validates and normalizes a Boardwalk multi-board slug. */
export function normalizeBoardSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!BOARD_SLUG_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid board slug "${slug}": expected 1-63 lowercase letters, digits, or hyphens (cannot start or end with a hyphen).`,
    );
  }
  return trimmed;
}

/**
 * Normalizes a board URL and optionally appends `/boards/<slug>` for multi-board
 * Boardwalk deployments. Rejects non-HTTP(S) schemes and conflicting board slugs.
 */
export function resolveBoardUrl(baseUrl: string, boardSlug?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid board URL: "${baseUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid board URL protocol "${parsed.protocol}": expected http: or https:`,
    );
  }
  parsed.search = "";
  parsed.hash = "";
  let pathname = parsed.pathname.replace(/\/+$/, "");

  if (boardSlug !== undefined) {
    const slug = normalizeBoardSlug(boardSlug);
    const existingMatch = /\/boards\/([^/]+)$/.exec(pathname);
    if (existingMatch) {
      const existing = existingMatch[1];
      if (existing !== slug) {
        throw new Error(
          `Board URL already targets "/boards/${existing}", which conflicts with board slug "${slug}".`,
        );
      }
    } else {
      pathname = `${pathname}/boards/${slug}`;
    }
  }

  return `${parsed.origin}${pathname}`;
}

/**
 * Parses an HTTP `Retry-After` header value (delta-seconds or HTTP-date) into
 * a non-negative delay in milliseconds, or `null` if absent/unparseable.
 */
export function parseRetryAfterMs(
  header: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.ceil(seconds * 1_000)
      : null;
  }
  // HTTP-date values always contain weekday/month letters; reject bare/signed numbers like "-5".
  if (!/[a-z]/i.test(trimmed)) return null;
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return null;
  return Math.max(0, timestamp - nowMs);
}

function requestUrlOf(input: string | URL | Request): URL | null {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return null;
  }
}

function hasReplayableBody(
  input: string | URL | Request,
  init?: RequestInit,
): boolean {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (
      typeof ReadableStream !== "undefined" &&
      body instanceof ReadableStream
    ) {
      return false;
    }
    return true;
  }
  if (input instanceof Request) {
    if (input.body !== null) return false;
  }
  return true;
}

/**
 * Determines whether a request can be safely replayed after a transient 429/5xx.
 * Rejects streaming bodies and non-idempotent POST routes unless opted in or
 * protected by an Idempotency-Key header.
 */
export function isReplayableRequest(
  input: string | URL | Request,
  init?: RequestInit,
  retryNonIdempotent = false,
): boolean {
  if (!hasReplayableBody(input, init)) return false;
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  if (IDEMPOTENT_METHODS.has(method)) return true;
  if (method !== "POST") return false;
  if (retryNonIdempotent) return true;

  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (headers.has("idempotency-key")) return true;

  const url = requestUrlOf(input);
  if (url === null) return false;
  const pathname = url.pathname.replace(/\/+$/, "");
  return IDEMPOTENT_POST_SUFFIXES.some((suffix) => pathname.endsWith(suffix));
}

function sleepAbortable(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelayMs(
  attempt: number,
  retryAfterHeader: string | null,
  options: Required<
    Pick<BoardRetryOptions, "baseDelayMs" | "maxDelayMs" | "jitter" | "random">
  >,
): number {
  const fromHeader = parseRetryAfterMs(retryAfterHeader);
  if (fromHeader !== null) {
    return Math.min(fromHeader, options.maxDelayMs);
  }
  const exp = Math.min(options.baseDelayMs * 2 ** attempt, options.maxDelayMs);
  if (!options.jitter) return exp;
  // Equal jitter in [exp/2, exp] avoids thundering herds while keeping bounds tight.
  const factor = 0.5 + 0.5 * Math.min(Math.max(options.random(), 0), 1);
  return Math.round(exp * factor);
}

const scopedFetchStorage = new AsyncLocalStorage<typeof fetch>();
let activeScopedCalls = 0;
let underlyingGlobalFetch: typeof fetch = globalThis.fetch;

const hookedGlobalFetch: typeof fetch = ((
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const scoped = scopedFetchStorage.getStore();
  if (scoped !== undefined) {
    return scoped(input, init);
  }
  return underlyingGlobalFetch(input, init);
}) as typeof fetch;

function getUnderlyingFetch(): typeof fetch {
  return activeScopedCalls > 0 ? underlyingGlobalFetch : globalThis.fetch;
}

function acquireFetchHook(): void {
  if (activeScopedCalls === 0) {
    if (globalThis.fetch !== hookedGlobalFetch) {
      underlyingGlobalFetch = globalThis.fetch;
    }
    globalThis.fetch = hookedGlobalFetch;
  }
  activeScopedCalls += 1;
}

function releaseFetchHook(): void {
  activeScopedCalls = Math.max(0, activeScopedCalls - 1);
  if (activeScopedCalls === 0 && globalThis.fetch === hookedGlobalFetch) {
    globalThis.fetch = underlyingGlobalFetch;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isSubHandleCandidate(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  if (
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof URL ||
    value instanceof Response ||
    value instanceof Headers ||
    value instanceof Map ||
    value instanceof Set ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return false;
  }
  return true;
}

function runWithBoardFetch<T>(customFetch: typeof fetch, fn: () => T): T {
  acquireFetchHook();
  let result: T;
  try {
    result = scopedFetchStorage.run(customFetch, fn);
  } catch (error) {
    releaseFetchHook();
    throw error;
  }
  if (isPromiseLike(result)) {
    return Promise.resolve(result).finally(releaseFetchHook) as unknown as T;
  }
  releaseFetchHook();
  return isSubHandleCandidate(result)
    ? (wrapBoardHandle(result, customFetch) as T)
    : result;
}

/**
 * Recursively wraps a `@vercel/board` handle (and synchronous sub-handles such
 * as `.channel()`, `.thread()`, `.task()`, `.as()`, and `.events()` async
 * iterators) so every internal `globalThis.fetch` call issued by `@vercel/board`'s
 * HTTP backend runs with this handle's isolated `customFetch`, even across
 * concurrent `Promise.all` calls against different boards.
 */
function wrapBoardHandle<T extends object>(
  target: T,
  customFetch: typeof fetch,
): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") {
        return value;
      }
      if (prop === Symbol.asyncIterator) {
        return function (this: unknown, ...args: unknown[]) {
          const iter = runWithBoardFetch(customFetch, () =>
            (value as (...a: unknown[]) => AsyncIterator<unknown>).apply(
              this === receiver ? obj : this,
              args,
            ),
          );
          return wrapBoardHandle(iter as object, customFetch);
        };
      }
      return function (this: unknown, ...args: unknown[]) {
        return runWithBoardFetch(customFetch, () =>
          (value as (...a: unknown[]) => unknown).apply(
            this === receiver ? obj : this,
            args,
          ),
        );
      };
    },
  });
}

/**
 * Builds a `fetch` wrapper bound to a single board's origin: attaches isolated
 * bearer / Cloudflare Access / custom headers on same-origin calls only, and
 * performs bounded retry/backoff on HTTP 429 and 5xx for replayable requests.
 */
export function createBoardFetch(
  baseUrl: string,
  options: Omit<BoardAtOptions, "board"> = {},
): typeof fetch {
  const origin = new URL(baseUrl).origin;
  const baseFetch: typeof fetch =
    options.fetch ??
    (((input: string | URL | Request, init?: RequestInit) =>
      getUnderlyingFetch()(input, init)) as typeof fetch);
  const retryOpt =
    options.retry !== false && options.retry !== undefined
      ? options.retry
      : undefined;
  const retryCfg =
    options.retry !== false
      ? {
          maxRetries: Math.max(
            0,
            Math.floor(retryOpt?.maxRetries ?? DEFAULT_MAX_RETRIES),
          ),
          baseDelayMs: Math.max(
            0,
            retryOpt?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
          ),
          maxDelayMs: Math.max(0, retryOpt?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS),
          jitter: retryOpt?.jitter ?? true,
          retryNonIdempotent: retryOpt?.retryNonIdempotent ?? false,
          random: retryOpt?.random ?? Math.random,
        }
      : null;

  const wrapped = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const targetUrl = requestUrlOf(input);
    const sameOrigin = targetUrl !== null && targetUrl.origin === origin;
    const mergedHeaders = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, name) => {
        mergedHeaders.set(name, value);
      });
    }

    if (sameOrigin) {
      if (options.headers !== undefined) {
        for (const [name, value] of Object.entries(options.headers)) {
          mergedHeaders.set(name, value);
        }
      }
      if (options.cfAccess !== undefined) {
        mergedHeaders.set("CF-Access-Client-Id", options.cfAccess.clientId);
        mergedHeaders.set(
          "CF-Access-Client-Secret",
          options.cfAccess.clientSecret,
        );
      }
      if (typeof options.token === "string") {
        mergedHeaders.set("Authorization", `Bearer ${options.token}`);
      } else if (options.token === null) {
        mergedHeaders.delete("Authorization");
      }
    }

    const requestInit: RequestInit = {
      ...init,
      headers: mergedHeaders,
    };
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (
      retryCfg === null ||
      retryCfg.maxRetries === 0 ||
      !isReplayableRequest(input, requestInit, retryCfg.retryNonIdempotent)
    ) {
      return baseFetch(input, requestInit);
    }

    for (let attempt = 0; ; attempt += 1) {
      const response = await baseFetch(input, requestInit);
      if (
        !RETRYABLE_STATUSES.has(response.status) ||
        attempt >= retryCfg.maxRetries
      ) {
        return response;
      }
      const delay = retryDelayMs(
        attempt,
        response.headers.get("retry-after"),
        retryCfg,
      );
      await response.body?.cancel().catch(() => undefined);
      await sleepAbortable(delay, signal);
    }
  };

  return wrapped as typeof fetch;
}

/**
 * A handle on the board served at `url`, as `board()` makes one when `BOARD_URL`
 * names it. Supports multi-board `/boards/<slug>` URL routing, per-side bearer
 * token isolation, Cloudflare Access Service Token headers, and bounded 429/5xx
 * retry with `Retry-After` & `AbortSignal` support.
 */
export function boardAt(url: string, options: BoardAtOptions = {}): Board {
  const resolvedUrl = resolveBoardUrl(url, options.board);
  const customFetch = createBoardFetch(resolvedUrl, options);

  const savedUrl = process.env.BOARD_URL;
  const savedToken = process.env.BOARD_TOKEN;
  process.env.BOARD_URL = resolvedUrl;
  // Prevent board() construction from observing an unrelated side's BOARD_TOKEN
  // when explicit token isolation (string or null) is requested.
  if (options.token !== undefined) {
    delete process.env.BOARD_TOKEN;
  }
  try {
    const handle = board();
    const needsCustomFetch =
      options.token !== undefined ||
      options.cfAccess !== undefined ||
      options.headers !== undefined ||
      options.fetch !== undefined ||
      options.retry !== false;
    return needsCustomFetch ? wrapBoardHandle(handle, customFetch) : handle;
  } finally {
    if (savedUrl === undefined) delete process.env.BOARD_URL;
    else process.env.BOARD_URL = savedUrl;
    if (options.token !== undefined) {
      if (savedToken === undefined) delete process.env.BOARD_TOKEN;
      else process.env.BOARD_TOKEN = savedToken;
    }
  }
}
