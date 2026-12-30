import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { board } from "@vercel/board";
import { beads } from "../../backend.ts";
import {
  createBdFixture,
  type BdFixture,
} from "../../../test/helpers/bd-fixture.ts";
import {
  BdArgumentError,
  BdClaimRaceError,
  BdCorruptOutputError,
  BdFrozenError,
  BdJournalTruncatedError,
  BdLostGuardError,
  BdNotHolderError,
  BdTransportError,
} from "../errors.ts";
import { BdTransport } from "../transport.ts";
import {
  normalizeServerBaseUrl,
  parseRetryAfterMs,
  ServerTransport,
} from "./transport.ts";

const serverInFlight = new WeakMap<Server, Set<Promise<void>>>();

function listenEphemeral(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string }> {
  const active = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const task = Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: error instanceof Error ? error.message : "server closed",
            }),
          );
        }
      })
      .finally(() => {
        active.delete(task);
      });
    active.add(task);
  });
  serverInFlight.set(server, active);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  const active = serverInFlight.get(server);
  if (active !== undefined && active.size > 0) {
    await Promise.allSettled([...active]);
  }
}

function readRequestJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(
          text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
        );
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

describe("ServerTransport URL & header validation", () => {
  test("rejects non-http/https schemes, embedded credentials, and query/hash components", () => {
    expect(() => normalizeServerBaseUrl("")).toThrow(TypeError);
    expect(() => normalizeServerBaseUrl("ftp://127.0.0.1:8787")).toThrow(
      TypeError,
    );
    expect(() => normalizeServerBaseUrl("ws://127.0.0.1:8787")).toThrow(
      TypeError,
    );
    expect(() => normalizeServerBaseUrl("file:///var/run/bd.sock")).toThrow(
      TypeError,
    );
    expect(() =>
      normalizeServerBaseUrl("https://user:secret@127.0.0.1:8787"),
    ).toThrow(TypeError);
    expect(() =>
      normalizeServerBaseUrl("https://127.0.0.1:8787/api?foo=1"),
    ).toThrow(TypeError);
    expect(() =>
      normalizeServerBaseUrl("https://127.0.0.1:8787/api#frag"),
    ).toThrow(TypeError);
  });

  test("normalizes trailing slashes while preserving base paths", () => {
    expect(normalizeServerBaseUrl("http://127.0.0.1:8787///")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(
      normalizeServerBaseUrl("https://beads.internal:8443/v0/proxy/"),
    ).toBe("https://beads.internal:8443/v0/proxy");
    const transport = new ServerTransport({
      url: "http://127.0.0.1:9000/tenant-a///",
      actor: "worker-1",
    });
    expect(transport.baseUrl).toBe("http://127.0.0.1:9000/tenant-a");
  });

  test("parses Retry-After numeric seconds and HTTP-date headers", () => {
    expect(parseRetryAfterMs("2")).toBe(2_000);
    expect(parseRetryAfterMs("0.25")).toBe(250);
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    expect(parseRetryAfterMs("Wed, 30 Dec 2026 12:00:03 GMT", now)).toBe(3_000);
    expect(parseRetryAfterMs("Wed, 30 Dec 2026 11:59:50 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("not-a-date", now)).toBeNull();
  });
});

describe("ServerTransport HTTP protocol, retries, errors, and streaming", () => {
  test("sends bearer auth, custom headers, actor overrides, and journal flags", async () => {
    const received: {
      path: string;
      headers: IncomingMessage["headers"];
      body: Record<string, unknown>;
    }[] = [];

    const { server, url } = await listenEphemeral(async (req, res) => {
      const body = await readRequestJson(req);
      received.push({
        path: req.url ?? "",
        headers: req.headers,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: "bd version 1.4.2\n",
          stderr: "",
        }),
      );
    });

    try {
      const transport = new ServerTransport({
        url: `${url}/proxy///`,
        actor: "fleet-default",
        token: "secret-bearer-token",
        headers: {
          "x-fleet-region": "us-west",
        },
        journal: true,
      });

      const ver = await transport.version();
      expect(ver).toEqual({
        major: 1,
        minor: 4,
        patch: 2,
        raw: "bd version 1.4.2\n",
      });
      expect(received[0]?.path).toBe("/proxy/v1/run");
      expect(received[0]?.headers.authorization).toBe(
        "Bearer secret-bearer-token",
      );
      expect(received[0]?.headers["x-fleet-region"]).toBe("us-west");
      expect(received[0]?.headers["x-beads-actor"]).toBe("fleet-default");
      expect(received[0]?.headers["x-beads-journal"]).toBe("1");

      await transport.run(["config", "get", "events-journal"], {
        extraEnv: { BEADS_ACTOR: "override-actor" },
        omitEnv: ["BD_EVENTS_JOURNAL"],
      });
      expect(received[1]?.headers["x-beads-actor"]).toBe("override-actor");
      expect(received[1]?.headers["x-beads-journal"]).toBeUndefined();
      expect(received[1]?.body.journal).toBe(false);
    } finally {
      await closeServer(server);
    }
  });

  test("retries 429/502/503/504 honoring Retry-After and retries idempotent reads on socket drop", async () => {
    let attempts429 = 0;
    let readSocketDrops = 0;
    let writeSocketDrops = 0;

    const { server, url } = await listenEphemeral(async (req, res) => {
      const body = await readRequestJson(req);
      const args = Array.isArray(body.args) ? (body.args as string[]) : [];

      if (args[0] === "--version") {
        attempts429 += 1;
        if (attempts429 === 1) {
          res.writeHead(429, {
            "content-type": "application/json",
            "retry-after": "0.05",
          });
          res.end(JSON.stringify({ error: "rate limited" }));
          return;
        }
        if (attempts429 === 2) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "upstream warming" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ exitCode: 0, stdout: "bd version 1.3.4\n" }));
        return;
      }

      if (args[0] === "show") {
        readSocketDrops += 1;
        if (readSocketDrops === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              id: "bd-1",
              title: "Recovered read",
              status: "open",
              priority: 2,
            },
          }),
        );
        return;
      }

      if (args[0] === "create") {
        writeSocketDrops += 1;
        req.socket.destroy();
        return;
      }

      res.writeHead(404).end();
    });

    try {
      const transport = new ServerTransport({
        url,
        actor: "retry-tester",
        maxRetries: 3,
        retryBaseMs: 20,
        retryMaxMs: 100,
      });

      const v = await transport.version();
      expect(v.patch).toBe(4);
      expect(attempts429).toBe(3);

      const issue = await transport.show("bd-1");
      expect(issue.title).toBe("Recovered read");
      expect(readSocketDrops).toBe(2);

      // Non-idempotent writes must NOT retry mid-flight TCP socket drops.
      await expect(
        transport.create({ title: "Must not duplicate" }),
      ).rejects.toBeInstanceOf(BdTransportError);
      expect(writeSocketDrops).toBe(1);
    } finally {
      await closeServer(server);
    }
  });

  test("enforces per-request timeouts, AbortSignal cancellation, and oversized body rejection", async () => {
    const { server, url } = await listenEphemeral(async (req, res) => {
      const body = await readRequestJson(req);
      const args = Array.isArray(body.args) ? (body.args as string[]) : [];
      const mode = args[1] ?? "";

      if (mode === "hang") {
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end("{}");
        }, 500);
        return;
      }

      if (mode === "retry-abort") {
        res.writeHead(429, { "retry-after": "5" });
        res.end(JSON.stringify({ error: "slow down" }));
        return;
      }

      if (mode === "oversized-declared") {
        const big = "x".repeat(4_096);
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-length": String(Buffer.byteLength(big)),
        });
        res.end(big);
        return;
      }

      if (mode === "oversized-streamed") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("a".repeat(600));
        res.write("b".repeat(600));
        res.end();
        return;
      }

      res.writeHead(200).end("{}");
    });

    try {
      const shortTimeout = new ServerTransport({
        url,
        actor: "bounds-tester",
        timeoutMs: 80,
        maxRetries: 0,
      });
      await expect(shortTimeout.run(["show", "hang"])).rejects.toThrow(
        /timed out after 80ms/,
      );

      const abortable = new ServerTransport({
        url,
        actor: "bounds-tester",
        timeoutMs: 5_000,
        maxRetries: 2,
      });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 40);
      const started = Date.now();
      await expect(
        abortable.run(["show", "retry-abort"], { signal: controller.signal }),
      ).rejects.toThrow(/aborted/);
      expect(Date.now() - started).toBeLessThan(1_000);

      const capped = new ServerTransport({
        url,
        actor: "bounds-tester",
        maxResponseBytes: 1_024,
      });
      await expect(capped.run(["show", "oversized-declared"])).rejects.toThrow(
        /exceeds maxResponseBytes/,
      );
      await expect(capped.run(["show", "oversized-streamed"])).rejects.toThrow(
        /exceeded maxResponseBytes/,
      );
    } finally {
      await closeServer(server);
    }
  });

  test("maps HTTP 400/409/410/423/503 and RPC exit codes into the BdError hierarchy", async () => {
    let frozenHits = 0;
    const { server, url } = await listenEphemeral(async (req, res) => {
      const body = await readRequestJson(req);
      const args = Array.isArray(body.args) ? (body.args as string[]) : [];
      const key = `${args[0] ?? ""}:${args[1] ?? ""}`;

      switch (key) {
        case "update:frozen-423":
          frozenHits += 1;
          res.writeHead(423, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ code: "frozen", error: "migration active" }),
          );
          return;
        case "update:frozen-503":
          frozenHits += 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              exitCode: 14,
              stderr: "Error: workspace frozen",
            }),
          );
          return;
        case "create:bad-arg":
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid priority" }));
          return;
        case "update:claim-409":
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "claim_race",
              error: "already claimed by agent-2",
            }),
          );
          return;
        case "update:guard-409":
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "lost_guard",
              error: "assignee mismatch",
            }),
          );
          return;
        case "update:guard-rpc13":
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              exitCode: 13,
              stdout: "",
              stderr: "Error: precondition failed",
            }),
          );
          return;
        case "heartbeat:lost-409":
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "claim is no longer held by actor",
            }),
          );
          return;
        case "show:corrupt-json":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("not valid json");
          return;
        case "show:down-503":
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "gateway unavailable" }));
          return;
        default:
          res.writeHead(410, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "events_journal_truncated",
              floor: 42,
              head: 99,
            }),
          );
      }
    });

    try {
      const transport = new ServerTransport({
        url,
        actor: "err-tester",
        maxRetries: 1,
        retryBaseMs: 10,
      });

      await expect(
        transport.run(["create", "bad\0nul"]),
      ).rejects.toBeInstanceOf(BdArgumentError);

      await expect(
        transport.run(["update", "frozen-423"]),
      ).rejects.toBeInstanceOf(BdFrozenError);
      await expect(
        transport.run(["update", "frozen-503"]),
      ).rejects.toBeInstanceOf(BdFrozenError);
      // Frozen responses must not burn retry loops.
      expect(frozenHits).toBe(2);

      await expect(transport.run(["create", "bad-arg"])).rejects.toBeInstanceOf(
        BdArgumentError,
      );

      await expect(
        transport.update("claim-409", { claim: true }),
      ).rejects.toBeInstanceOf(BdClaimRaceError);

      await expect(
        transport.update("guard-409", { ifAssignee: "me", status: "open" }),
      ).rejects.toBeInstanceOf(BdLostGuardError);

      await expect(
        transport.update("guard-rpc13", { ifAssignee: "me", status: "open" }),
      ).rejects.toBeInstanceOf(BdLostGuardError);

      await expect(transport.heartbeat("lost-409")).rejects.toBeInstanceOf(
        BdNotHolderError,
      );

      await expect(transport.show("corrupt-json")).rejects.toBeInstanceOf(
        BdCorruptOutputError,
      );

      await expect(transport.run(["show", "down-503"])).rejects.toBeInstanceOf(
        BdTransportError,
      );

      await expect(
        transport.run(["events", "tail", "--since", "5"]),
      ).rejects.toBeInstanceOf(BdJournalTruncatedError);
    } finally {
      await closeServer(server);
    }
  });

  test("tails NDJSON and SSE event streams via /v1/events including truncation and disabled states", async () => {
    let mode: "ndjson" | "sse" | "sse-truncated" | "disabled" = "ndjson";

    const { server, url } = await listenEphemeral((req, res) => {
      if (!req.url?.startsWith("/v1/events")) {
        res.writeHead(404).end();
        return;
      }
      if (mode === "ndjson") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(
          [
            JSON.stringify({
              seq: 1,
              ts: "2026-12-30T10:00:00Z",
              op: "create",
              issue_id: "bd-10",
              actor: "alice",
              issue: { id: "bd-10", title: "Hello" },
            }),
            JSON.stringify({
              seq: 2,
              ts: "2026-12-30T10:00:01Z",
              op: "update",
              issue_id: "bd-10",
              actor: "alice",
              issue: { id: "bd-10", title: "Hello world" },
            }),
          ].join("\n") + "\n",
        );
        return;
      }
      if (mode === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keepalive\n\n");
        res.write(
          [
            "event: record",
            'data: {"seq":3,"ts":"2026-12-30T10:00:02Z",',
            'data: "op":"close","issue_id":"bd-10","actor":"bob","issue":{"id":"bd-10"}}',
            "",
            "",
          ].join("\n"),
        );
        res.end();
        return;
      }
      if (mode === "sse-truncated") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'event: truncated\ndata: {"code":"events_journal_truncated","floor":15,"head":20}\n\n',
        );
        return;
      }
      res.writeHead(204, { "x-beads-journal": "disabled" });
      res.end();
    });

    try {
      const transport = new ServerTransport({ url, actor: "stream-reader" });

      const ndjsonPage = await transport.tailEvents("0");
      expect(ndjsonPage).toEqual({
        kind: "records",
        cursor: "2",
        events: [
          {
            seq: 1,
            ts: "2026-12-30T10:00:00Z",
            op: "create",
            issueId: "bd-10",
            actor: "alice",
            issue: { id: "bd-10", title: "Hello" },
          },
          {
            seq: 2,
            ts: "2026-12-30T10:00:01Z",
            op: "update",
            issueId: "bd-10",
            actor: "alice",
            issue: { id: "bd-10", title: "Hello world" },
          },
        ],
      });

      mode = "sse";
      const ssePage = await transport.tailEvents("2");
      expect(ssePage.kind).toBe("records");
      if (ssePage.kind === "records") {
        expect(ssePage.cursor).toBe("3");
        expect(ssePage.events).toHaveLength(1);
        expect(ssePage.events[0]?.op).toBe("close");
      }

      mode = "sse-truncated";
      const truncPage = await transport.tailEvents("2");
      expect(truncPage).toEqual({
        kind: "truncated",
        floor: 15,
        head: 20,
      });

      mode = "disabled";
      const disabledTransport = new ServerTransport({
        url,
        actor: "stream-reader-2",
      });
      const disabledPage = await disabledTransport.tailEvents("0");
      expect(disabledPage).toEqual({ kind: "disabled" });
    } finally {
      await closeServer(server);
    }
  });
});

describe("ServerTransport end-to-end with beads() over a real tracker authority server", () => {
  let fixture: BdFixture;
  let server: Server;
  let serverUrl: string;

  beforeAll(async () => {
    fixture = await createBdFixture();
    const authority =
      fixture.engine === "br"
        ? new BdTransport({
            dir: fixture.dir,
            actor: "authority",
            engine: "br",
            brBin: fixture.bdPath,
            journal: true,
          })
        : new BdTransport({
            dir: fixture.dir,
            actor: "authority",
            engine: "bd",
            bin: fixture.bdPath,
            journal: true,
          });

    const started = await listenEphemeral(async (req, res) => {
      if (req.headers.authorization !== "Bearer fleet-secret") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/v1/capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            engine: fixture.engine,
            version: `${fixture.version.major}.${fixture.version.minor}.${fixture.version.patch}`,
            supportsEventsJournal: true,
            supportsServe: true,
            supportsWatch: false,
            supportsRepliesToDep: true,
            supportsMetadataMerge: true,
            supportsGuardedClaim: true,
          }),
        );
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/v1/events") {
        const since = reqUrl.searchParams.get("since") ?? "0";
        let page: Awaited<ReturnType<typeof authority.tailEvents>>;
        try {
          page = await authority.tailEvents(since);
        } catch (error) {
          if (!res.headersSent) {
            res.writeHead(503, { "content-type": "application/json" });
          }
          if (!res.writableEnded) {
            res.end(
              JSON.stringify({
                error:
                  error instanceof Error
                    ? error.message
                    : "authority unavailable",
              }),
            );
          }
          return;
        }
        if (page.kind === "disabled") {
          res.writeHead(204, { "x-beads-journal": "disabled" }).end();
          return;
        }
        if (page.kind === "truncated") {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "events_journal_truncated",
              floor: page.floor,
              head: page.head,
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const ndjson = page.events
          .map((ev) =>
            JSON.stringify({
              seq: ev.seq,
              ts: ev.ts,
              op: ev.op,
              issue_id: ev.issueId,
              actor: ev.actor,
              issue: ev.issue,
            }),
          )
          .join("\n");
        res.end(ndjson === "" ? "" : `${ndjson}\n`);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/v1/run") {
        const body = await readRequestJson(req);
        const args = Array.isArray(body.args) ? (body.args as string[]) : [];
        const actor = typeof body.actor === "string" ? body.actor : "authority";
        const journal = body.journal === true;
        try {
          if (
            args[0] === "batch" &&
            args[1] === "-f" &&
            args[2] === "-" &&
            typeof body.stdin === "string"
          ) {
            const { mkdtempSync, rmSync, writeFileSync } =
              await import("node:fs");
            const { join } = await import("node:path");
            const tmp = mkdtempSync(join(fixture.root, "srv-batch-"));
            const batchFile = join(tmp, "ops.bd");
            writeFileSync(batchFile, body.stdin, { mode: 0o600 });
            try {
              const out = await authority.run(
                ["batch", "-f", batchFile, "--json"],
                {
                  extraEnv: {
                    BEADS_ACTOR: actor,
                    ...(journal ? { BD_EVENTS_JOURNAL: "1" } : {}),
                  },
                  ...(journal ? {} : { omitEnv: ["BD_EVENTS_JOURNAL"] }),
                },
              );
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  exitCode: 0,
                  stdout: out.raw,
                  data: out.data,
                }),
              );
            } finally {
              rmSync(tmp, { recursive: true, force: true });
            }
            return;
          }

          const out = await authority.run(args, {
            extraEnv: {
              BEADS_ACTOR: actor,
              ...(journal ? { BD_EVENTS_JOURNAL: "1" } : {}),
            },
            ...(journal ? {} : { omitEnv: ["BD_EVENTS_JOURNAL"] }),
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              exitCode: 0,
              stdout: out.raw,
              data: out.data,
            }),
          );
        } catch (error) {
          const bd = error as {
            exitCode?: number | null;
            stdout?: string;
            stderr?: string;
            message?: string;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              exitCode: typeof bd.exitCode === "number" ? bd.exitCode : 1,
              stdout: bd.stdout ?? "",
              stderr: bd.stderr || bd.message || "error",
            }),
          );
        }
        return;
      }

      res.writeHead(404).end();
    });

    server = started.server;
    serverUrl = started.url;
  }, 120_000);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
    fixture?.close();
  }, 30_000);

  test("serves threads, replies, and journaled events without a local tracker dir", async () => {
    const backend = beads({
      server: {
        url: serverUrl,
        token: "fleet-secret",
      },
    });
    const b = board({
      backend,
      authenticate: () => ({
        id: "vercel:user:alice",
        kind: "person" as const,
        handle: "alice",
        name: "alice",
      }),
    });

    try {
      const root = await b.post("fleet/ops", "Hello from stateless worker A");
      expect(root.channel).toBe("fleet/ops");
      expect(root.text).toBe("Hello from stateless worker A");

      const reply = await b.reply(root.id, "Acknowledged from worker B");
      expect(reply.thread).toBe(root.id);

      const thread = await b.thread(root.id);
      expect(thread.message.text).toBe("Hello from stateless worker A");
      expect(thread.replies.map((m) => m.text)).toEqual([
        "Acknowledged from worker B",
      ]);

      const feedRes = await b.fetch(
        new Request("http://fleet.board/events?after=0&wait=0"),
      );
      expect(feedRes.status).toBe(200);
      const feedBody = (await feedRes.json()) as { events: unknown[] };
      expect(feedBody.events.length).toBeGreaterThanOrEqual(2);
    } finally {
      await backend.close();
    }
  }, 120_000);
});
