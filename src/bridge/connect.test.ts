import { afterEach, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { bridge } from "./bridge.ts";
import {
  boardAt,
  createBoardFetch,
  isReplayableRequest,
  normalizeBoardSlug,
  parseRetryAfterMs,
  resolveBoardUrl,
} from "./connect.ts";

const originalUrl = process.env.BOARD_URL;
const originalToken = process.env.BOARD_TOKEN;

afterEach(() => {
  if (originalUrl === undefined) delete process.env.BOARD_URL;
  else process.env.BOARD_URL = originalUrl;
  if (originalToken === undefined) delete process.env.BOARD_TOKEN;
  else process.env.BOARD_TOKEN = originalToken;
});

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function startNodeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err: unknown) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("boardAt URL routing, auth headers, and retry helpers", () => {
  test("temporarily sets BOARD_URL and restores the prior value", () => {
    delete process.env.BOARD_URL;
    const b1 = boardAt("http://127.0.0.1:4321");
    expect(b1).toBeDefined();
    expect(process.env.BOARD_URL).toBeUndefined();

    process.env.BOARD_URL = "http://127.0.0.1:9999";
    const b2 = boardAt("http://127.0.0.1:4322");
    expect(b2).toBeDefined();
    expect(process.env.BOARD_URL).toBe("http://127.0.0.1:9999");
  });

  test("normalizes Boardwalk multi-board slugs and URLs cleanly", () => {
    expect(normalizeBoardSlug("acme-ops")).toBe("acme-ops");
    expect(normalizeBoardSlug("a")).toBe("a");
    for (const bad of [
      "",
      "-bad",
      "bad-",
      "Bad",
      "a/b",
      "a..b",
      "a".repeat(64),
    ]) {
      expect(() => normalizeBoardSlug(bad), bad).toThrow("Invalid board slug");
    }

    expect(resolveBoardUrl("https://bw.example.com/", "acme")).toBe(
      "https://bw.example.com/boards/acme",
    );
    expect(resolveBoardUrl("https://bw.example.com/boards/acme/", "acme")).toBe(
      "https://bw.example.com/boards/acme",
    );
    expect(() =>
      resolveBoardUrl("https://bw.example.com/boards/other", "acme"),
    ).toThrow("conflicts with board slug");
    expect(() => resolveBoardUrl("ftp://bw.example.com")).toThrow(
      "Invalid board URL protocol",
    );
  });

  test("parses Retry-After delta-seconds and HTTP-date values", () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs("", now)).toBeNull();
    expect(parseRetryAfterMs("-5", now)).toBeNull();
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("2", now)).toBe(2_000);
    expect(parseRetryAfterMs("1.5", now)).toBe(1_500);
    expect(parseRetryAfterMs("Wed, 30 Dec 2026 12:00:05 GMT", now)).toBe(5_000);
    expect(parseRetryAfterMs("Wed, 30 Dec 2026 11:59:50 GMT", now)).toBe(0);
  });

  test("enforces replayability guard for methods, idempotent POSTs, and streams", () => {
    expect(
      isReplayableRequest("https://bw.example/events", { method: "GET" }),
    ).toBe(true);
    expect(
      isReplayableRequest("https://bw.example/sync/imports", {
        method: "POST",
        body: "{}",
      }),
    ).toBe(true);
    expect(
      isReplayableRequest("https://bw.example/sync/receipts", {
        method: "POST",
        body: "{}",
      }),
    ).toBe(true);
    expect(
      isReplayableRequest("https://bw.example/channels/general/messages", {
        method: "POST",
        body: "{}",
      }),
    ).toBe(false);
    expect(
      isReplayableRequest("https://bw.example/channels/general/messages", {
        method: "POST",
        body: "{}",
        headers: { "Idempotency-Key": "abc" },
      }),
    ).toBe(true);
    const stream = new ReadableStream({
      start(c) {
        c.close();
      },
    });
    expect(
      isReplayableRequest("https://bw.example/sync/imports", {
        method: "POST",
        body: stream,
      }),
    ).toBe(false);
  });

  test("isolates auth headers per origin, honors Retry-After & AbortSignal, and never leaks tokens cross-origin", async () => {
    let attempts = 0;
    const seenAuth: (string | undefined)[] = [];
    const seenCfId: (string | undefined)[] = [];
    const seenCfSecret: (string | undefined)[] = [];

    const primary = await startNodeServer((req, res) => {
      attempts += 1;
      seenAuth.push(req.headers.authorization);
      seenCfId.push(req.headers["cf-access-client-id"] as string | undefined);
      seenCfSecret.push(
        req.headers["cf-access-client-secret"] as string | undefined,
      );
      if (attempts === 1) {
        res.writeHead(429, { "Retry-After": "0" });
        res.end("rate limited");
        return;
      }
      if (attempts === 2) {
        res.writeHead(503);
        res.end("unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const otherOrigin = await startNodeServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          auth: req.headers.authorization ?? null,
          cfId: req.headers["cf-access-client-id"] ?? null,
        }),
      );
    });

    try {
      const bf = createBoardFetch(primary.url, {
        token: "tok_remote",
        cfAccess: { clientId: "cf_id", clientSecret: "cf_secret" },
        retry: { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 50, jitter: false },
      });

      const okRes = await bf(`${primary.url}/events`);
      expect(okRes.status).toBe(200);
      expect(attempts).toBe(3);
      expect(seenAuth).toEqual([
        "Bearer tok_remote",
        "Bearer tok_remote",
        "Bearer tok_remote",
      ]);
      expect(seenCfId).toEqual(["cf_id", "cf_id", "cf_id"]);
      expect(seenCfSecret).toEqual(["cf_secret", "cf_secret", "cf_secret"]);

      // Cross-origin request must NOT receive Boardwalk credentials.
      const crossRes = await bf(`${otherOrigin.url}/blob`);
      expect(await crossRes.json()).toEqual({ auth: null, cfId: null });

      // Explicit token: null strips Authorization even if caller passed one.
      const strippedFetch = createBoardFetch(otherOrigin.url, {
        token: null,
        retry: false,
      });
      const strippedRes = await strippedFetch(`${otherOrigin.url}/check`, {
        headers: { Authorization: "Bearer ambient_leak" },
      });
      expect(await strippedRes.json()).toEqual({ auth: null, cfId: null });

      // AbortSignal cancels retry backoff immediately.
      attempts = 0;
      const slowFetch = createBoardFetch(primary.url, {
        token: "tok_remote",
        retry: {
          maxRetries: 3,
          baseDelayMs: 5_000,
          maxDelayMs: 10_000,
          jitter: false,
        },
      });
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 30);
      const start = Date.now();
      // Reset primary to return 503 on next attempt (attempts=1 -> 429 Retry-After:0, attempt 2 -> 503 -> 5000ms backoff)
      await expect(
        slowFetch(`${primary.url}/events`, { signal: ac.signal }),
      ).rejects.toThrow();
      clearTimeout(abortTimer);
      expect(Date.now() - start).toBeLessThan(1_000);
    } finally {
      await Promise.all([primary.close(), otherOrigin.close()]);
    }
  });

  test("round-trips bridge().once() over HTTP against @vercel/board local() with Boardwalk auth, /boards/<slug>, and transient 429/503 recovery", async () => {
    const localBackend = local({ memory: true });
    const remoteBackend = local({ memory: true });
    const slug = "acme-ops";
    const remoteToken = "bw_remote_secret";
    const cfId = "cf-service-id";
    const cfSecret = "cf-service-secret";
    let injectedFaults = 0;
    let seenRequests = 0;
    let remoteBoardInstance: ReturnType<typeof board>;

    const remoteServer = await startNodeServer(async (req, res) => {
      seenRequests += 1;
      const urlPath = req.url ?? "/";
      if (!urlPath.startsWith(`/boards/${slug}`)) {
        res.writeHead(404);
        res.end("wrong board prefix");
        return;
      }
      if (
        req.headers.authorization !== `Bearer ${remoteToken}` ||
        req.headers["cf-access-client-id"] !== cfId ||
        req.headers["cf-access-client-secret"] !== cfSecret
      ) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      // Inject transient 429 on 2nd request and 503 on 4th request to prove end-to-end recovery.
      if (seenRequests === 2) {
        injectedFaults += 1;
        res.writeHead(429, { "Retry-After": "0" });
        res.end("rate limited");
        return;
      }
      if (seenRequests === 4) {
        injectedFaults += 1;
        res.writeHead(503);
        res.end("transient upstream error");
        return;
      }

      const bodyBuf =
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : await readBody(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(", "));
        else if (v !== undefined) headers.set(k, v);
      }
      const webReq = new Request(`${remoteServer.url}${urlPath}`, {
        method: req.method,
        headers,
        ...(bodyBuf !== undefined && bodyBuf.length > 0
          ? { body: new Uint8Array(bodyBuf) }
          : {}),
      });
      const webRes = await remoteBoardInstance.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const respBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(respBuf);
    });

    try {
      const baseUrl = `${remoteServer.url}/boards/${slug}`;
      remoteBoardInstance = board({
        backend: remoteBackend,
        url: baseUrl,
        basePath: `/boards/${slug}`,
        authenticate: (request) => {
          if (request.credential === remoteToken) {
            return {
              id: "local:user:bridge-op",
              kind: "person",
              handle: "bridge-op",
            };
          }
          return null;
        },
      });

      const localBoard = board({ backend: localBackend });
      await localBoard.post("general", "hello from local beads");
      await remoteBoardInstance.post("general", "hello from boardwalk");

      // Ambient BOARD_TOKEN set to something else proves per-side token isolation.
      process.env.BOARD_TOKEN = "wrong_ambient_token";

      const remoteClient = boardAt(remoteServer.url, {
        board: slug,
        token: remoteToken,
        cfAccess: { clientId: cfId, clientSecret: cfSecret },
        retry: { maxRetries: 4, baseDelayMs: 5, maxDelayMs: 50, jitter: false },
      });

      const fetchBefore = globalThis.fetch;
      const b = bridge({
        local: localBoard,
        remote: remoteClient,
        channels: ["general"],
      });
      const report = await b.once();
      expect(globalThis.fetch).toBe(fetchBefore);
      expect(injectedFaults).toBe(2);
      expect(report.toRemote.delivered).toBe(1);
      expect(report.toRemote.failures).toEqual([]);
      expect(report.toLocal.delivered).toBe(1);
      expect(report.toLocal.failures).toEqual([]);

      const remoteMsgs = await remoteBoardInstance
        .channel("general")
        .messages({ limit: 50 });
      expect(remoteMsgs.messages.map((m) => m.text)).toContain(
        "hello from local beads",
      );
      const localMsgs = await localBoard
        .channel("general")
        .messages({ limit: 50 });
      expect(localMsgs.messages.map((m) => m.text)).toContain(
        "hello from boardwalk",
      );
    } finally {
      await Promise.all([
        remoteServer.close(),
        localBackend.close(),
        remoteBackend.close(),
      ]);
    }
  });

  test("isolates credentials across concurrent boardAt() handles without cross-bleed", async () => {
    const seenAuthA: (string | undefined)[] = [];
    const seenAuthB: (string | undefined)[] = [];
    const serverA = await startNodeServer((req, res) => {
      seenAuthA.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          principal: "local:user:side-a",
          actor: "local:user:side-a",
          kind: "person",
          handle: "side-a",
          can: { "*": ["read", "post"] },
        }),
      );
    });
    const serverB = await startNodeServer((req, res) => {
      seenAuthB.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          principal: "local:user:side-b",
          actor: "local:user:side-b",
          kind: "person",
          handle: "side-b",
          can: { "*": ["read", "post"] },
        }),
      );
    });

    try {
      process.env.BOARD_TOKEN = "ambient_leak_token";
      const fetchBefore = globalThis.fetch;
      const sideA = boardAt(serverA.url, { token: "tok_side_a", retry: false });
      const sideB = boardAt(serverB.url, { token: null, retry: false });
      const [meA, meB] = await Promise.all([sideA.me(), sideB.me()]);
      expect(meA.principal).toBe("local:user:side-a");
      expect(meB.principal).toBe("local:user:side-b");
      expect(seenAuthA).toEqual(["Bearer tok_side_a"]);
      expect(seenAuthB).toEqual([undefined]);
      expect(globalThis.fetch).toBe(fetchBefore);
    } finally {
      await Promise.all([serverA.close(), serverB.close()]);
    }
  });
});
