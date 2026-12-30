/**
 * Opt-in `wakeByUrl` webhook validation and bounded POST dispatcher for
 * watcher registrations.
 *
 * Security & protocol contract:
 *   - Disabled by default (`beads({ dir })` keeps returning 501
 *     `no_wake_by_url` and 501 `no_wake_by_path`).
 *   - When enabled via `beads({ dir, wakeByUrl })`, registered URLs must use
 *     `https:` (unless `allowLoopback: true` for explicit loopback hosts in
 *     local dev/tests), carry no credentials/query/hash, pass optional
 *     `allowedHosts` checks, and resolve solely to public IP addresses (strict
 *     IPv4/IPv6 SSRF guard blocking private, loopback, link-local, CGNAT,
 *     cloud-metadata, multicast, and reserved ranges).
 *   - DNS is checked both at `register()` time and immediately before each
 *     outbound POST to block DNS rebinding, and HTTP redirects are never
 *     followed (`redirect: "manual"`).
 *   - Dispatches `POST <url>/wake` with `x-board-watchers: <hash>` (matching
 *     `@vercel/board`'s `/wake` route), optional HMAC-SHA256 signature headers,
 *     per-owner single-flight coalescing, bounded timeouts and retries, and
 *     immediate abort on backend close. Persisted matches remain pullable via
 *     `matches()`/`ack()` even if a webhook fails.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HttpError } from "@vercel/board";

const TEXT_ENCODER = new TextEncoder();
const MAX_WAKE_URL_LENGTH = 500;
const DEFAULT_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const MIN_MAX_ATTEMPTS = 1;
const MAX_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 5_000;
const DEFAULT_SIGNATURE_SKEW_SECONDS = 300;
const SIGNATURE_PREFIX = "sha256=";

export type WakeDnsLookup = (
  hostname: string,
) => Promise<readonly { address: string; family: number }[]>;

export interface WakeByUrlPayload {
  owner: string;
  hash: string;
  matches: number;
}

export interface WakeDeliveryError {
  owner: string;
  url: string;
  attempts: number;
  status: number | null;
  message: string;
}

export interface WakeByUrlOptions {
  /**
   * Enable opt-in webhook wake-up delivery. Passing a `WakeByUrlOptions`
   * object enables wake-by-url unless `enabled` is explicitly `false`.
   */
  enabled?: boolean;
  /**
   * Allow loopback hosts (`127.0.0.1`, `::1`, `localhost`), including plain
   * `http://` on loopback, for local development and tests. Defaults to
   * `false` (strict HTTPS + public IPs only).
   */
  allowLoopback?: boolean;
  /**
   * Optional allowlist of exact hostnames (`"hooks.example.com"`) or wildcard
   * suffixes (`"*.example.com"`).
   */
  allowedHosts?: readonly string[];
  /**
   * Optional shared secret for HMAC-SHA256 signing. When set, every wake POST
   * includes `x-board-wake-timestamp` (unix seconds) and
   * `x-board-wake-signature: sha256=<hex>` computed over
   * `${timestamp}.${rawBody}`.
   */
  secret?: string | Uint8Array;
  /** Per-attempt HTTP request timeout in ms (100..30_000; default 5_000). */
  timeoutMs?: number;
  /** Maximum attempts per wake notification (1..5; default 3). */
  maxAttempts?: number;
  /** Initial retry delay in ms before exponential backoff (default 250). */
  retryBaseMs?: number;
  /** Maximum retry delay cap in ms (default 5_000). */
  retryMaxMs?: number;
  /** Optional DNS lookup override (defaults to `node:dns/promises` `lookup`). */
  lookup?: WakeDnsLookup;
  /** Optional callback invoked when a wake notification fails after retries. */
  onError?: (error: WakeDeliveryError) => void;
}

export interface ResolvedWakeByUrlOptions {
  allowLoopback: boolean;
  allowedHosts: readonly string[] | null;
  secret: Uint8Array | null;
  timeoutMs: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  lookup: WakeDnsLookup;
  onError: ((error: WakeDeliveryError) => void) | null;
}

export interface WakeTarget {
  owner: string;
  url: string;
  hash: string;
  matches: number;
}

export interface WakeDispatcher {
  validateUrl(raw: string): Promise<string>;
  notify(target: WakeTarget): void;
  /** Resolves once all currently queued/in-flight wake deliveries settle. */
  idle(): Promise<void>;
  /** Abort all in-flight wake requests and pending retry timers immediately. */
  stop(): void;
}

function invalidWakeUrl(message: string): HttpError {
  return new HttpError(400, "invalid_wake_url", message);
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

const defaultLookup: WakeDnsLookup = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results;
};

/** Resolve `beads({ wakeByUrl })` into normalized config, or `null` when disabled. */
export function normalizeWakeByUrlOptions(
  input: boolean | WakeByUrlOptions | undefined,
): ResolvedWakeByUrlOptions | null {
  if (input === undefined || input === false) return null;
  const opts: WakeByUrlOptions = input === true ? {} : input;
  if (opts.enabled === false) return null;

  let secret: Uint8Array | null = null;
  if (opts.secret !== undefined) {
    const bytes =
      typeof opts.secret === "string"
        ? TEXT_ENCODER.encode(opts.secret)
        : opts.secret.slice();
    if (bytes.byteLength === 0) {
      throw new Error("wakeByUrl: secret must be non-empty when provided");
    }
    secret = bytes;
  }

  let allowedHosts: string[] | null = null;
  if (opts.allowedHosts !== undefined) {
    allowedHosts = opts.allowedHosts
      .map((host) => host.trim().toLowerCase().replace(/\.$/, ""))
      .filter((host) => host.length > 0);
  }

  const retryBaseMs = clampInt(
    opts.retryBaseMs,
    DEFAULT_RETRY_BASE_MS,
    10,
    10_000,
  );
  const retryMaxMs = clampInt(
    opts.retryMaxMs,
    DEFAULT_RETRY_MAX_MS,
    retryBaseMs,
    30_000,
  );

  return {
    allowLoopback: opts.allowLoopback === true,
    allowedHosts,
    secret,
    timeoutMs: clampInt(
      opts.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    maxAttempts: clampInt(
      opts.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      MIN_MAX_ATTEMPTS,
      MAX_MAX_ATTEMPTS,
    ),
    retryBaseMs,
    retryMaxMs,
    lookup: opts.lookup ?? defaultLookup,
    onError: opts.onError ?? null,
  };
}

function parseIpv4(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function isBlockedIpv4(
  octets: readonly [number, number, number, number],
  allowLoopback: boolean,
): boolean {
  const [a, b, c] = octets;
  if (a === 127) return !allowLoopback; // 127.0.0.0/8 loopback
  if (a === 0) return true; // 0.0.0.0/8 unspecified / this network
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6(address: string): number[] | null {
  if (address.includes("%")) return null;
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.includes(".")) {
    const tail = normalized.slice(lastColon + 1);
    const v4 = parseIpv4(tail);
    if (v4 === null) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? "");
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1] ?? "");
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(
  groups: readonly number[],
  allowLoopback: boolean,
): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
    groups;
  const allZeroPrefix6 =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // :: (unspecified)
  if (allZeroPrefix6 && g6 === 0 && g7 === 0) return true;
  // ::1 (loopback)
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) return !allowLoopback;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return isBlockedIpv4(
      [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff],
      allowLoopback,
    );
  }
  // ::/96 deprecated IPv4-compatible IPv6
  if (allZeroPrefix6) {
    return isBlockedIpv4(
      [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff],
      allowLoopback,
    );
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    return isBlockedIpv4(
      [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff],
      allowLoopback,
    );
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true; // 64:ff9b:1::/48 local NAT64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA private
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** Whether an IPv4 or IPv6 address falls in a blocked SSRF range. */
export function isBlockedWakeIp(
  address: string,
  allowLoopback = false,
): boolean {
  const cleaned = address.trim().replace(/^\[|\]$/g, "");
  if (cleaned.includes("%")) return true;
  const v4 = parseIpv4(cleaned);
  if (v4 !== null) return isBlockedIpv4(v4, allowLoopback);
  const v6 = parseIpv6(cleaned);
  if (v6 !== null) return isBlockedIpv6(v6, allowLoopback);
  return true;
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  const v4 = parseIpv4(hostname);
  if (v4 !== null) return v4[0] === 127;
  const v6 = parseIpv6(hostname);
  if (v6 !== null) {
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = v6;
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0 &&
      g6 === 0 &&
      g7 === 1
    ) {
      return true;
    }
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0xffff &&
      ((g6 >> 8) & 0xff) === 127
    ) {
      return true;
    }
  }
  return false;
}

function matchesAllowedHosts(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  for (const pattern of allowedHosts) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // includes leading "."
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return true;
      }
    } else if (hostname === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize a watcher wake URL against HTTPS, hostname, and
 * SSRF/private-IP rules (including DNS resolution).
 */
export async function validateWakeUrl(
  raw: string,
  options: ResolvedWakeByUrlOptions,
): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_WAKE_URL_LENGTH) {
    throw invalidWakeUrl(
      `wake url must be 1 to ${MAX_WAKE_URL_LENGTH} characters`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidWakeUrl(`invalid wake url: ${JSON.stringify(raw)}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw invalidWakeUrl("wake url must not include credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw invalidWakeUrl("wake url must not include a query string or hash");
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (hostname.length === 0 || hostname.includes("%")) {
    throw invalidWakeUrl(`invalid wake url host: ${JSON.stringify(raw)}`);
  }

  const loopback = isLoopbackHost(hostname);
  if (parsed.protocol === "https:") {
    // Allowed if host/IP checks below pass.
  } else if (parsed.protocol === "http:") {
    if (!options.allowLoopback || !loopback) {
      throw invalidWakeUrl("wake-ups must go over https");
    }
  } else {
    throw invalidWakeUrl("wake-ups must go over https");
  }

  if (
    options.allowedHosts !== null &&
    !matchesAllowedHosts(hostname, options.allowedHosts)
  ) {
    throw invalidWakeUrl(
      `wake url host ${JSON.stringify(hostname)} is not in allowedHosts`,
    );
  }

  if (
    !options.allowLoopback &&
    (hostname === "localhost" || hostname.endsWith(".localhost"))
  ) {
    throw invalidWakeUrl(
      `wake url host ${JSON.stringify(hostname)} is blocked by SSRF policy`,
    );
  }
  if (
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata"
  ) {
    throw invalidWakeUrl(
      `wake url host ${JSON.stringify(hostname)} is blocked by SSRF policy`,
    );
  }

  if (isIP(hostname) !== 0) {
    if (isBlockedWakeIp(hostname, options.allowLoopback)) {
      throw invalidWakeUrl(
        `wake url address ${JSON.stringify(hostname)} is blocked by SSRF policy`,
      );
    }
  } else {
    let resolved: readonly { address: string; family: number }[];
    try {
      resolved = await options.lookup(hostname);
    } catch {
      throw invalidWakeUrl(
        `wake url host ${JSON.stringify(hostname)} could not be resolved`,
      );
    }
    if (resolved.length === 0) {
      throw invalidWakeUrl(
        `wake url host ${JSON.stringify(hostname)} resolved to no addresses`,
      );
    }
    for (const entry of resolved) {
      if (isBlockedWakeIp(entry.address, options.allowLoopback)) {
        throw invalidWakeUrl(
          `wake url host ${JSON.stringify(hostname)} resolves to a blocked address`,
        );
      }
    }
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/** Sign a wake request body with HMAC-SHA256 (`sha256=<hex>`). */
export function signWakePayload(
  timestamp: string,
  rawBody: string,
  secret: Uint8Array,
): string {
  const hex = createHmac("sha256", secret)
    .update(timestamp)
    .update(".")
    .update(rawBody)
    .digest("hex");
  return `${SIGNATURE_PREFIX}${hex}`;
}

function readHeader(
  headers: Headers | Record<string, string | readonly string[] | undefined>,
  name: string,
): string | null {
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    return null;
  }
  return null;
}

/**
 * Verify `x-board-wake-timestamp` and `x-board-wake-signature` headers on an
 * incoming wake POST in constant time.
 */
export function verifyWakeSignature(
  rawBody: string,
  headers: Headers | Record<string, string | readonly string[] | undefined>,
  secret: string | Uint8Array,
  options?: { maxSkewSeconds?: number; nowMs?: number },
): boolean {
  const timestamp = readHeader(headers, "x-board-wake-timestamp");
  const signature = readHeader(headers, "x-board-wake-signature");
  if (
    timestamp === null ||
    !/^\d+$/.test(timestamp) ||
    signature === null ||
    !signature.startsWith(SIGNATURE_PREFIX)
  ) {
    return false;
  }
  const maxSkewSeconds =
    options?.maxSkewSeconds ?? DEFAULT_SIGNATURE_SKEW_SECONDS;
  const nowSeconds = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const tsSeconds = Number(timestamp);
  if (
    !Number.isSafeInteger(tsSeconds) ||
    Math.abs(nowSeconds - tsSeconds) > maxSkewSeconds
  ) {
    return false;
  }
  const secretBytes =
    typeof secret === "string" ? TEXT_ENCODER.encode(secret) : secret;
  if (secretBytes.byteLength === 0) return false;
  const expected = signWakePayload(timestamp, rawBody, secretBytes);
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseRetryAfterMs(
  header: string | null,
  capMs: number,
): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, capMs);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(Math.max(parsedDate - Date.now(), 0), capMs);
  }
  return null;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Create a bounded, coalescing webhook wake dispatcher for `createWatcherRoutes`.
 */
export function createWakeDispatcher(
  options: ResolvedWakeByUrlOptions,
): WakeDispatcher {
  const stopController = new AbortController();
  const inFlight = new Map<string, Promise<void>>();
  const queued = new Map<string, WakeTarget>();

  const deliverOnce = async (target: WakeTarget): Promise<void> => {
    let normalizedBase: string;
    try {
      // Re-validate immediately before dispatch to defeat DNS rebinding.
      normalizedBase = await validateWakeUrl(target.url, options);
    } catch (error) {
      options.onError?.({
        owner: target.owner,
        url: target.url,
        attempts: 0,
        status: null,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const endpoint = `${normalizedBase}/wake`;
    const payload: WakeByUrlPayload = {
      owner: target.owner,
      hash: target.hash,
      matches: target.matches,
    };
    const rawBody = JSON.stringify(payload);
    let lastStatus: number | null = null;
    let lastMessage = "wake delivery failed";

    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      if (stopController.signal.aborted) return;

      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "board-beads-wake/1",
        "x-board-watchers": target.hash,
        "x-board-owner": target.owner,
      };
      if (options.secret !== null) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers["x-board-wake-timestamp"] = timestamp;
        headers["x-board-wake-signature"] = signWakePayload(
          timestamp,
          rawBody,
          options.secret,
        );
      }

      const attemptController = new AbortController();
      const onStop = () =>
        attemptController.abort(stopController.signal.reason);
      stopController.signal.addEventListener("abort", onStop, { once: true });
      const timeoutTimer = setTimeout(() => {
        attemptController.abort(
          new Error(`wake POST timed out after ${options.timeoutMs}ms`),
        );
      }, options.timeoutMs);
      timeoutTimer.unref?.();

      let retryAfterMs: number | null = null;
      let retryable = false;
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: rawBody,
          redirect: "manual",
          signal: attemptController.signal,
        });
        // Drain/cancel body so underlying keep-alive sockets are never leaked.
        await response.body?.cancel().catch(() => undefined);

        if (response.status >= 200 && response.status < 300) {
          return;
        }
        lastStatus = response.status;
        if (response.status >= 300 && response.status < 400) {
          lastMessage = `wake endpoint answered redirect ${response.status}; redirects are refused`;
          retryable = false;
        } else {
          lastMessage = `wake endpoint answered HTTP ${response.status}`;
          retryable = isRetryableStatus(response.status);
          if (retryable) {
            retryAfterMs = parseRetryAfterMs(
              response.headers.get("retry-after"),
              options.retryMaxMs,
            );
          }
        }
      } catch (error) {
        if (stopController.signal.aborted) return;
        lastStatus = null;
        lastMessage = error instanceof Error ? error.message : String(error);
        retryable = true;
      } finally {
        clearTimeout(timeoutTimer);
        stopController.signal.removeEventListener("abort", onStop);
      }

      if (!retryable || attempt >= options.maxAttempts) {
        options.onError?.({
          owner: target.owner,
          url: normalizedBase,
          attempts: attempt,
          status: lastStatus,
          message: lastMessage,
        });
        return;
      }

      const backoffMs =
        retryAfterMs ??
        Math.min(options.retryBaseMs * 2 ** (attempt - 1), options.retryMaxMs);
      const slept = await sleepAbortable(backoffMs, stopController.signal);
      if (!slept) return;
    }
  };

  const runOwner = (owner: string, initial: WakeTarget): void => {
    const task = (async () => {
      let current: WakeTarget | undefined = initial;
      while (current !== undefined && !stopController.signal.aborted) {
        await deliverOnce(current);
        current = queued.get(owner);
        queued.delete(owner);
      }
    })().finally(() => {
      inFlight.delete(owner);
    });
    inFlight.set(owner, task);
  };

  return {
    validateUrl: (raw) => validateWakeUrl(raw, options),
    notify(target) {
      if (stopController.signal.aborted) return;
      if (inFlight.has(target.owner)) {
        const prior = queued.get(target.owner);
        queued.set(target.owner, {
          ...target,
          matches: (prior?.matches ?? 0) + target.matches,
        });
        return;
      }
      runOwner(target.owner, target);
    },
    async idle() {
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
    },
    stop() {
      queued.clear();
      if (!stopController.signal.aborted) {
        stopController.abort();
      }
    },
  };
}
