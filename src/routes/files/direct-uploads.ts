/**
 * Opt-in signed direct-upload wrapper for any `BlobStore` (including
 * `fsBlobStore` and `memoryBlobStore`).
 *
 * Why this is opt-in: `@vercel/board`'s `BackendRoute` only routes `GET` and
 * `POST` (not `PUT`), so a plain filesystem or memory store has no HTTP `PUT`
 * endpoint unless the hosting Node/Bun server mounts one in front of
 * `board.fetch`. Wrapping the store with `withDirectUploads(blob, options)`
 * supplies `uploadUrl` (HMAC-SHA256 signed `PUT` tickets) and `head` alongside
 * a Web Fetch `handleUpload(request)` handler that enforces constant-time
 * signature checks, expiry, exact `maxBytes` streaming caps, content-type
 * matching, and `409` no-overwrite semantics.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { BlobStore } from "../files.ts";

const SIGNATURE_DOMAIN = "board-beads:direct-upload:v1\0";
const TEXT_ENCODER = new TextEncoder();
const DEFAULT_UPLOAD_PREFIX = "/uploads";
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

export interface DirectUploadsOptions {
  /**
   * Public origin (and optional base path) where `handleUpload` is mounted,
   * e.g. `"https://board.example.com"` or `"http://127.0.0.1:8787/api"`.
   * Must be an `http:` or `https:` URL with no credentials, query, or hash.
   */
  baseUrl: string;
  /**
   * Shared HMAC-SHA256 secret used to sign and verify upload tickets.
   * Must be non-empty.
   */
  secret: string | Uint8Array;
  /**
   * Path prefix appended after `baseUrl`'s pathname for signed upload URLs.
   * Defaults to `"/uploads"`.
   */
  uploadPathPrefix?: string;
  /** Clock override for deterministic tests; defaults to `Date.now`. */
  now?: () => number;
}

export interface DirectUploadsResult {
  /** Wrapped `BlobStore` supplying `uploadUrl` and `head`. */
  blob: BlobStore;
  /**
   * Web Fetch handler to mount ahead of `board.fetch`.
   * Returns `null` when `request` is not addressed to the configured upload
   * prefix so the host server can fall through to `board.fetch`.
   */
  handleUpload(request: Request): Promise<Response | null>;
}

interface SignedTicketPayload {
  /** Exact blob store key bound to this upload ticket. */
  k: string;
  /** Normalized media type bound to this upload ticket. */
  ct: string;
  /** Maximum byte length allowed for the PUT body. */
  max: number;
  /** Ticket expiration timestamp in epoch milliseconds. */
  exp: number;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): Response {
  return jsonResponse(status, { error: { code, message } }, headers);
}

function normalizeBaseUrl(raw: string): { origin: string; basePath: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `withDirectUploads: invalid baseUrl ${JSON.stringify(raw)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `withDirectUploads: baseUrl must use http: or https:, got ${JSON.stringify(parsed.protocol)}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("withDirectUploads: baseUrl must not include credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      "withDirectUploads: baseUrl must not include query string or hash",
    );
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return { origin: parsed.origin, basePath };
}

function normalizeUploadPrefix(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_UPLOAD_PREFIX).trim();
  if (value.includes("?") || value.includes("#")) {
    throw new Error(
      `withDirectUploads: uploadPathPrefix must not include query or hash: ${JSON.stringify(value)}`,
    );
  }
  const trimmed = value.replace(/^\/+|\/+$/g, "");
  if (trimmed.length === 0) {
    throw new Error(
      "withDirectUploads: uploadPathPrefix must contain at least one path segment",
    );
  }
  const segments = trimmed.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new Error(
      `withDirectUploads: invalid uploadPathPrefix ${JSON.stringify(value)}`,
    );
  }
  return `/${segments.join("/")}`;
}

function secretBytesOf(secret: string | Uint8Array): Uint8Array {
  const bytes =
    typeof secret === "string" ? TEXT_ENCODER.encode(secret) : secret.slice();
  if (bytes.byteLength === 0) {
    throw new Error("withDirectUploads: secret must be non-empty");
  }
  return bytes;
}

function segmentOfKey(key: string): string {
  const last = key.split("/").pop() ?? "";
  return last.length > 0 && SAFE_SEGMENT.test(last) ? last : "blob";
}

function signTicket(
  secret: Uint8Array,
  pathname: string,
  payloadB64: string,
): Buffer {
  return createHmac("sha256", secret)
    .update(SIGNATURE_DOMAIN)
    .update(pathname)
    .update("\0")
    .update(payloadB64)
    .digest();
}

function parseTicketPayload(payloadB64: string): SignedTicketPayload | null {
  let parsed: unknown;
  try {
    const raw = Buffer.from(payloadB64, "base64url");
    if (raw.toString("base64url") !== payloadB64) return null;
    parsed = JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.k !== "string" ||
    record.k.length === 0 ||
    typeof record.ct !== "string" ||
    record.ct.length === 0 ||
    typeof record.max !== "number" ||
    !Number.isSafeInteger(record.max) ||
    record.max < 1 ||
    typeof record.exp !== "number" ||
    !Number.isFinite(record.exp)
  ) {
    return null;
  }
  return {
    k: record.k,
    ct: record.ct,
    max: record.max,
    exp: record.exp,
  };
}

function normalizeContentType(header: string): string {
  return (header.split(";")[0] ?? "").trim().toLowerCase();
}

async function fallbackHead(
  inner: BlobStore,
  key: string,
): Promise<{ size: number } | null> {
  const found = await inner.get(key);
  if (found === null) return null;
  if (found.data instanceof Uint8Array) {
    return { size: found.data.byteLength };
  }
  const reader = found.data.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { size };
}

/**
 * Read a Web Fetch body stream while strictly enforcing `maxBytes` so an
 * oversized upload aborts immediately without buffering unbounded data.
 */
async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; tooLarge: boolean }> {
  if (request.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only !== undefined) return { ok: true, bytes: only };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

/**
 * Wrap any `BlobStore` with signed `PUT` direct uploads and a companion Web
 * Fetch handler (`handleUpload`) for self-hosted HTTP servers.
 */
export function withDirectUploads(
  inner: BlobStore,
  options: DirectUploadsOptions,
): DirectUploadsResult {
  const { origin, basePath } = normalizeBaseUrl(options.baseUrl);
  const uploadPrefix = normalizeUploadPrefix(options.uploadPathPrefix);
  const mountPrefix = `${basePath}${uploadPrefix}`;
  const mountPrefixSlash = `${mountPrefix}/`;
  const secret = secretBytesOf(options.secret);
  const now = options.now ?? Date.now;
  const inFlightKeys = new Set<string>();

  const head = async (key: string): Promise<{ size: number } | null> => {
    if (inner.head !== undefined) return inner.head(key);
    return fallbackHead(inner, key);
  };

  const blob: BlobStore = {
    put: (key, data, contentType) => inner.put(key, data, contentType),
    get: (key) => inner.get(key),
    head,
    async uploadUrl(key, uploadOptions) {
      if (
        !Number.isSafeInteger(uploadOptions.maxBytes) ||
        uploadOptions.maxBytes < 1
      ) {
        throw new Error(
          `withDirectUploads: maxBytes must be a positive integer, got ${String(uploadOptions.maxBytes)}`,
        );
      }
      const exp = Math.floor(uploadOptions.expiresAt.getTime());
      if (!Number.isFinite(exp)) {
        throw new Error("withDirectUploads: expiresAt must be a valid Date");
      }
      const ct =
        normalizeContentType(uploadOptions.contentType) ||
        "application/octet-stream";
      const segment = encodeURIComponent(segmentOfKey(key));
      const pathname = `${mountPrefix}/${segment}`;
      const payload: SignedTicketPayload = {
        k: key,
        ct,
        max: uploadOptions.maxBytes,
        exp,
      };
      const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
        "base64url",
      );
      const sig = signTicket(secret, pathname, payloadB64).toString(
        "base64url",
      );
      return {
        url: `${origin}${pathname}?ticket=${payloadB64}&sig=${sig}`,
        headers: {
          "content-type": ct,
        },
      };
    },
  };

  async function handleUpload(request: Request): Promise<Response | null> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    if (!url.pathname.startsWith(mountPrefixSlash)) {
      return null;
    }
    if (request.method !== "PUT") {
      return errorResponse(
        405,
        "method_not_allowed",
        "direct uploads require HTTP PUT",
        { allow: "PUT" },
      );
    }
    const rest = url.pathname.slice(mountPrefixSlash.length);
    if (rest.length === 0 || rest.includes("/")) {
      return errorResponse(404, "not_found", "invalid direct upload path");
    }

    const payloadB64 = url.searchParams.get("ticket");
    const sig = url.searchParams.get("sig");
    if (
      payloadB64 === null ||
      payloadB64.length === 0 ||
      sig === null ||
      sig.length === 0
    ) {
      return errorResponse(
        403,
        "invalid_signature",
        "missing upload ticket or signature",
      );
    }

    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sig, "base64url");
      if (providedSig.toString("base64url") !== sig) {
        return errorResponse(
          403,
          "invalid_signature",
          "invalid upload signature",
        );
      }
    } catch {
      return errorResponse(
        403,
        "invalid_signature",
        "invalid upload signature",
      );
    }

    const expectedSig = signTicket(secret, url.pathname, payloadB64);
    if (
      providedSig.length !== expectedSig.length ||
      !timingSafeEqual(providedSig, expectedSig)
    ) {
      return errorResponse(
        403,
        "invalid_signature",
        "invalid upload signature",
      );
    }

    const ticket = parseTicketPayload(payloadB64);
    if (ticket === null) {
      return errorResponse(403, "invalid_signature", "malformed upload ticket");
    }
    if (rest !== encodeURIComponent(segmentOfKey(ticket.k))) {
      return errorResponse(
        403,
        "invalid_signature",
        "upload path does not match signed ticket",
      );
    }
    if (now() > ticket.exp) {
      return errorResponse(403, "upload_expired", "upload ticket has expired");
    }

    const contentTypeHeader = request.headers.get("content-type");
    if (
      contentTypeHeader !== null &&
      contentTypeHeader.trim().length > 0 &&
      normalizeContentType(contentTypeHeader) !== ticket.ct
    ) {
      return errorResponse(
        400,
        "content_type_mismatch",
        `expected content-type ${ticket.ct}`,
      );
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
      if (!/^\d+$/.test(contentLengthHeader.trim())) {
        return errorResponse(
          400,
          "invalid_content_length",
          "content-length must be a non-negative integer",
        );
      }
      const declared = Number(contentLengthHeader.trim());
      if (!Number.isSafeInteger(declared) || declared > ticket.max) {
        return errorResponse(
          413,
          "too_large",
          `upload exceeds maximum size of ${ticket.max} bytes`,
        );
      }
    }

    if (inFlightKeys.has(ticket.k)) {
      return errorResponse(
        409,
        "already_exists",
        "upload for this blob is already in progress",
      );
    }
    inFlightKeys.add(ticket.k);
    try {
      const existing = await head(ticket.k);
      if (existing !== null) {
        return errorResponse(
          409,
          "already_exists",
          "blob already exists; direct uploads cannot overwrite",
        );
      }

      const body = await readBoundedBody(request, ticket.max);
      if (!body.ok) {
        return errorResponse(
          413,
          "too_large",
          `upload exceeds maximum size of ${ticket.max} bytes`,
        );
      }
      if (body.bytes.byteLength === 0) {
        return errorResponse(
          400,
          "empty_upload",
          "direct upload body must not be empty",
        );
      }

      await inner.put(ticket.k, body.bytes, ticket.ct);
      return jsonResponse(200, {
        ok: true,
        size: body.bytes.byteLength,
        contentType: ticket.ct,
      });
    } finally {
      inFlightKeys.delete(ticket.k);
    }
  }

  return { blob, handleUpload };
}
