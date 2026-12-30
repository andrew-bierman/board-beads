import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { board, HttpError, type Backend, type SelfCaller } from "@vercel/board";
import { boardAt } from "../bridge/connect.ts";
import { createMetadataCodec } from "../model/metadata.ts";
import {
  ATTACHMENT_BYTES_MAX,
  createFileRoutes,
  fsBlobStore,
  memoryBlobStore,
  withDirectUploads,
  type BlobStore,
} from "./files.ts";
import type { BoardStore } from "./threads.ts";

const signal = new AbortController().signal;
const CALLER: SelfCaller = { self: "alice", origin: {} };
const TEST_SECRET = "direct-upload-test-secret-32-bytes!";

function fakeBoardStore(): BoardStore {
  return {
    codec: createMetadataCodec(),
    ensureReady: async () => undefined,
    rows: async () => [],
  } as unknown as BoardStore;
}

async function httpErrorOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected HttpError");
}

function toWebRequest(req: IncomingMessage, origin: string): Request {
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    ...(hasBody
      ? {
          body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>,
          duplex: "half",
        }
      : {}),
  };
  return new Request(`${origin}${req.url ?? "/"}`, init);
}

async function writeWebResponse(
  res: ServerResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (response.body === null) {
    res.end();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  res.end(bytes);
}

async function startFetchServer(
  handler: (request: Request) => Promise<Response>,
): Promise<{ origin: string; close: () => Promise<void> }> {
  let origin = "";
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const response = await handler(toWebRequest(req, origin));
        await writeWebResponse(res, response);
      } catch (error) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("blob store head() and withDirectUploads()", () => {
  const tempDirs: string[] = [];
  const servers: { close: () => Promise<void> }[] = [];

  afterAll(async () => {
    for (const s of servers) {
      await s.close().catch(() => undefined);
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function freshTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  test("fsBlobStore.head and memoryBlobStore.head report exact byte size and null when absent", async () => {
    const dir = freshTempDir("bb-fs-head-");
    const fsStore = fsBlobStore(dir);
    const memStore = memoryBlobStore();

    for (const store of [fsStore, memStore]) {
      expect(await store.head?.("board/attachments/missing")).toBeNull();
      const bytes = new TextEncoder().encode("hello direct upload");
      await store.put("board/attachments/one", bytes, "text/plain");
      expect(await store.head?.("board/attachments/one")).toEqual({
        size: bytes.byteLength,
      });
    }

    // Directories return null on fsBlobStore.head, and path traversal is refused.
    mkdirSync(join(dir, "board", "subdir"), { recursive: true });
    expect(await fsStore.head?.("board/subdir")).toBeNull();
    const traversal = await httpErrorOf(
      Promise.resolve().then(() => fsStore.head?.("../escape")),
    );
    expect(traversal.status).toBe(400);
  });

  test("bare fsBlobStore and memoryBlobStore preserve 501 no_direct_uploads", async () => {
    const dir = freshTempDir("bb-no-direct-");
    for (const blob of [fsBlobStore(dir), memoryBlobStore()]) {
      const { routes } = createFileRoutes({ store: fakeBoardStore(), blob });
      const err = await httpErrorOf(
        routes.uploadStart(
          CALLER,
          { size: 64, name: "demo.bin", type: "application/octet-stream" },
          signal,
        ),
      );
      expect(err.status).toBe(501);
      expect(err.code).toBe("no_direct_uploads");
    }
  });

  test("validates withDirectUploads options eagerly", () => {
    const mem = memoryBlobStore();
    expect(() =>
      withDirectUploads(mem, { baseUrl: "ftp://example.com", secret: "s" }),
    ).toThrow(/http: or https:/);
    expect(() =>
      withDirectUploads(mem, {
        baseUrl: "https://user:pass@example.com",
        secret: "s",
      }),
    ).toThrow(/credentials/);
    expect(() =>
      withDirectUploads(mem, {
        baseUrl: "https://example.com?foo=1",
        secret: "s",
      }),
    ).toThrow(/query string or hash/);
    expect(() =>
      withDirectUploads(mem, { baseUrl: "https://example.com", secret: "" }),
    ).toThrow(/non-empty/);
    expect(() =>
      withDirectUploads(mem, {
        baseUrl: "https://example.com",
        secret: "s",
        uploadPathPrefix: "/../bad",
      }),
    ).toThrow(/uploadPathPrefix/);
  });

  test("end-to-end signed direct upload over real HTTP works with fsBlobStore and memoryBlobStore", async () => {
    const dir = freshTempDir("bb-direct-e2e-");
    for (const inner of [fsBlobStore(dir), memoryBlobStore()]) {
      let handleUploadFn:
        ((request: Request) => Promise<Response | null>) | null = null;
      const server = await startFetchServer(async (request) => {
        const handled = await handleUploadFn?.(request);
        if (handled !== null && handled !== undefined) return handled;
        return new Response("fallthrough", { status: 200 });
      });
      servers.push(server);

      const direct = withDirectUploads(inner, {
        baseUrl: `${server.origin}/api/board`,
        secret: TEST_SECRET,
        uploadPathPrefix: "/direct-uploads",
      });
      handleUploadFn = direct.handleUpload;

      const { routes } = createFileRoutes({
        store: fakeBoardStore(),
        blob: direct.blob,
      });

      const body = new TextEncoder().encode(
        "direct upload bytes over real TCP",
      );
      const ticket = await routes.uploadStart(
        CALLER,
        { name: "report.txt", type: "text/plain", size: body.byteLength },
        signal,
      );
      expect(ticket.url).toStartWith(
        `${server.origin}/api/board/direct-uploads/${ticket.id}?`,
      );
      expect(ticket.headers["content-type"]).toBe("text/plain");

      // Non-upload route falls through cleanly.
      const fallthrough = await fetch(`${server.origin}/api/board/channels`);
      expect(fallthrough.status).toBe(200);
      expect(await fallthrough.text()).toBe("fallthrough");

      // Finishing before PUT fails with 409 not_uploaded.
      const notYet = await httpErrorOf(
        routes.uploadFinish(CALLER, { id: ticket.id }, signal),
      );
      expect(notYet.status).toBe(409);
      expect(notYet.code).toBe("not_uploaded");

      // Real HTTP PUT to signed URL stores bytes.
      const putRes = await fetch(ticket.url, {
        method: "PUT",
        headers: ticket.headers,
        body,
      });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({
        ok: true,
        size: body.byteLength,
        contentType: "text/plain",
      });

      // Second PUT to same signed URL is refused with 409 already_exists (no overwrite).
      const overwriteRes = await fetch(ticket.url, {
        method: "PUT",
        headers: ticket.headers,
        body,
      });
      expect(overwriteRes.status).toBe(409);
      const overwriteJson = (await overwriteRes.json()) as {
        error: { code: string };
      };
      expect(overwriteJson.error.code).toBe("already_exists");

      // Finish records attachment and is idempotent on repeat finish.
      const finished = await routes.uploadFinish(
        CALLER,
        { id: ticket.id },
        signal,
      );
      expect(finished.attachment).toEqual({
        id: ticket.id,
        name: "report.txt",
        type: "text/plain",
        size: body.byteLength,
      });
      const finishedAgain = await routes.uploadFinish(
        CALLER,
        { id: ticket.id },
        signal,
      );
      expect(finishedAgain.attachment).toEqual(finished.attachment);

      // Attachment downloads back with identical bytes.
      const downloaded = await routes.attachment(
        CALLER,
        { id: ticket.id },
        signal,
      );
      const received =
        downloaded.data instanceof Uint8Array
          ? downloaded.data
          : new Uint8Array(await new Response(downloaded.data).arrayBuffer());
      expect(received).toEqual(body);
    }
  });

  test("@vercel/board client >4 MiB upload() flows through handleUpload mounted before board.fetch", async () => {
    const dir = freshTempDir("bb-direct-large-");
    let handleUploadFn:
      ((request: Request) => Promise<Response | null>) | null = null;
    let boardFetchFn: ((request: Request) => Promise<Response>) | null = null;

    const server = await startFetchServer(async (request) => {
      const uploaded = await handleUploadFn?.(request);
      if (uploaded !== null && uploaded !== undefined) return uploaded;
      if (boardFetchFn !== null) return boardFetchFn(request);
      return new Response("not ready", { status: 503 });
    });
    servers.push(server);

    const direct = withDirectUploads(fsBlobStore(dir), {
      baseUrl: server.origin,
      secret: TEST_SECRET,
    });
    handleUploadFn = direct.handleUpload;

    const { routes } = createFileRoutes({
      store: fakeBoardStore(),
      blob: direct.blob,
    });
    const host = board({
      backend: {
        keeps: true,
        routes: [],
        discovery: async () => ({ sync: [] }),
        ...routes,
        trust: {
          grants: async () => [
            {
              id: "open",
              principals: [{ kind: "everyone" }],
              can: { "*": "all" },
            },
          ],
        },
        bind() {},
      } as unknown as Backend,
      authenticate: () => ({
        id: "vercel:user:alice",
        kind: "person" as const,
        handle: "alice",
      }),
    });
    boardFetchFn = (request) => host.fetch(request);

    // Build a payload 1 KiB over the 4 MiB inline limit so @vercel/board chooses direct upload.
    const largeBytes = new Uint8Array(ATTACHMENT_BYTES_MAX + 1024);
    for (let i = 0; i < largeBytes.length; i += 4096) {
      largeBytes[i] = (i >>> 12) & 0xff;
    }

    const client = boardAt(server.origin);
    const attachment = await client.upload({
      data: largeBytes,
      name: "bundle.bin",
      type: "application/octet-stream",
    });
    expect(attachment.size).toBe(largeBytes.byteLength);
    expect(attachment.name).toBe("bundle.bin");
    expect(attachment.type).toBe("application/octet-stream");

    const downloaded = new Uint8Array(
      await (await client.download(attachment.id)).arrayBuffer(),
    );
    expect(downloaded.byteLength).toBe(largeBytes.byteLength);
    expect(downloaded[0]).toBe(largeBytes[0]);
    expect(downloaded[4096]).toBe(largeBytes[4096]);
    expect(downloaded[downloaded.byteLength - 1]).toBe(
      largeBytes[largeBytes.byteLength - 1],
    );
  });

  test("enforces constant-time signature, path binding, expiry, content-type, exact maxBytes cap, and method guards", async () => {
    let clockMs = 1_700_000_000_000;
    const mem = memoryBlobStore();
    // Wrap a BlobStore with NO head() method to also verify fallback head().
    const headLessBlob: BlobStore = {
      put: (k, d, ct) => mem.put(k, d, ct),
      get: (k) => mem.get(k),
    };
    let handleUploadFn:
      ((request: Request) => Promise<Response | null>) | null = null;
    const server = await startFetchServer(async (request) => {
      const handled = await handleUploadFn?.(request);
      return handled ?? new Response("not-upload", { status: 404 });
    });
    servers.push(server);

    const direct = withDirectUploads(headLessBlob, {
      baseUrl: server.origin,
      secret: TEST_SECRET,
      now: () => clockMs,
    });
    handleUploadFn = direct.handleUpload;

    const signed = await direct.blob.uploadUrl!("board/attachments/file_1", {
      contentType: "text/plain",
      maxBytes: 10,
      expiresAt: new Date(clockMs + 60_000),
    });

    // Non-PUT method under upload prefix -> 405 Method Not Allowed.
    const getRes = await fetch(signed.url, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("PUT");

    // Missing signature -> 403 invalid_signature.
    const noSigUrl = new URL(signed.url);
    noSigUrl.searchParams.delete("sig");
    expect((await fetch(noSigUrl, { method: "PUT", body: "hi" })).status).toBe(
      403,
    );

    // Tampered signature -> 403 invalid_signature.
    const badSigUrl = new URL(signed.url);
    const origSig = badSigUrl.searchParams.get("sig") ?? "";
    badSigUrl.searchParams.set(
      "sig",
      `${origSig.slice(0, -1)}${origSig.endsWith("A") ? "B" : "A"}`,
    );
    expect(
      (
        await fetch(badSigUrl, {
          method: "PUT",
          headers: signed.headers,
          body: "hello",
        })
      ).status,
    ).toBe(403);

    // Tampered ticket payload (bumping maxBytes) -> 403 invalid_signature.
    const tamperedPayloadUrl = new URL(signed.url);
    const bumpedPayload = Buffer.from(
      JSON.stringify({
        k: "board/attachments/file_1",
        ct: "text/plain",
        max: 999_999,
        exp: clockMs + 60_000,
      }),
      "utf8",
    ).toString("base64url");
    tamperedPayloadUrl.searchParams.set("ticket", bumpedPayload);
    expect(
      (
        await fetch(tamperedPayloadUrl, {
          method: "PUT",
          headers: signed.headers,
          body: "hello",
        })
      ).status,
    ).toBe(403);

    // Path segment swap with original ticket & sig -> 403 invalid_signature.
    const swappedPathUrl = new URL(signed.url);
    swappedPathUrl.pathname = "/uploads/other_file";
    expect(
      (
        await fetch(swappedPathUrl, {
          method: "PUT",
          headers: signed.headers,
          body: "hello",
        })
      ).status,
    ).toBe(403);

    // Wrong Content-Type -> 400 content_type_mismatch.
    const badTypeRes = await fetch(signed.url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "hello",
    });
    expect(badTypeRes.status).toBe(400);
    expect(
      ((await badTypeRes.json()) as { error: { code: string } }).error.code,
    ).toBe("content_type_mismatch");

    // Declared Content-Length exceeding maxBytes -> 413 too_large.
    const overLengthRes = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: "0123456789X", // 11 bytes > 10
    });
    expect(overLengthRes.status).toBe(413);
    expect(
      ((await overLengthRes.json()) as { error: { code: string } }).error.code,
    ).toBe("too_large");

    // Streamed chunked body without Content-Length exceeding maxBytes by 1 byte -> 413 too_large.
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("012345"));
        controller.enqueue(new TextEncoder().encode("6789!")); // 11 bytes total
        controller.close();
      },
    });
    const streamReq = new Request(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);
    const overStreamRes = await direct.handleUpload(streamReq);
    expect(overStreamRes?.status).toBe(413);
    expect(await direct.blob.head!("board/attachments/file_1")).toBeNull();

    // Empty body -> 400 empty_upload.
    const emptyRes = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: new Uint8Array(0),
    });
    expect(emptyRes.status).toBe(400);
    expect(
      ((await emptyRes.json()) as { error: { code: string } }).error.code,
    ).toBe("empty_upload");

    // Expired ticket -> 403 upload_expired.
    clockMs += 60_001;
    const expiredRes = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: "0123456789",
    });
    expect(expiredRes.status).toBe(403);
    expect(
      ((await expiredRes.json()) as { error: { code: string } }).error.code,
    ).toBe("upload_expired");

    // Exact maxBytes upload succeeds once clock is back inside validity window.
    clockMs -= 30_000;
    const exactRes = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: "0123456789", // exactly 10 bytes
    });
    expect(exactRes.status).toBe(200);
    expect(await direct.blob.head!("board/attachments/file_1")).toEqual({
      size: 10,
    });

    // Under-sized PUT lands, then uploadFinish catches size mismatch with 400 size_mismatch.
    const { routes } = createFileRoutes({
      store: fakeBoardStore(),
      blob: direct.blob,
    });
    const underTicket = await routes.uploadStart(
      CALLER,
      { name: "short.txt", type: "text/plain", size: 20 },
      signal,
    );
    const shortPut = await fetch(underTicket.url, {
      method: "PUT",
      headers: underTicket.headers,
      body: "only-5",
    });
    expect(shortPut.status).toBe(200);
    const mismatch = await httpErrorOf(
      routes.uploadFinish(CALLER, { id: underTicket.id }, signal),
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.code).toBe("size_mismatch");
  });
});
