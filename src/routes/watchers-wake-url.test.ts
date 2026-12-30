import { afterAll, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { HttpError, type SelfCaller } from "@vercel/board";
import type { BdJournalRecord } from "../bd/transport.ts";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import { createWatcherRoutes } from "./watchers.ts";
import {
  createWakeDispatcher,
  isBlockedWakeIp,
  normalizeWakeByUrlOptions,
  validateWakeUrl,
  verifyWakeSignature,
  type WakeDeliveryError,
} from "./watchers/wake-url.ts";
import type { BoardStore, IssueRow } from "./threads.ts";

const signal = new AbortController().signal;
const CALLER: SelfCaller = { self: "ops", origin: {} };
const TEST_SECRET = "wake-by-url-hmac-secret-test-key";

async function httpErrorOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected HttpError");
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface RecordedWake {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  rawBody: string;
}

async function startWakeServer(
  handler: (
    req: IncomingMessage,
    rawBody: string,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const rawBody = await readRequestBody(req);
        await handler(req, rawBody, res);
      } catch (error) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(error instanceof Error ? error.message : String(error));
        }
      }
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Minimal in-memory BoardStore harness implementing the exact persisted-state
 * and journal contracts `createWatcherRoutes` consumes (no bd subprocesses).
 */
function createInMemoryWatcherStore() {
  const codec = createMetadataCodec();
  const issues = new Map<
    string,
    {
      id: string;
      title: string;
      description: string;
      status: string;
      labels: string[];
      metadata: Record<string, unknown>;
      created_at: string;
      updated_at: string;
      created_by: string;
    }
  >();
  let nextIssueNum = 1;
  let seq = 0;
  const journal: BdJournalRecord[] = [];
  const writeListeners = new Set<() => void>();

  const toRow = (
    item: NonNullable<ReturnType<typeof issues.get>>,
  ): IssueRow => ({
    issue: {
      id: item.id,
      title: item.title,
      description: item.description,
      status: item.status,
      created_at: item.created_at,
      updated_at: item.updated_at,
      created_by: item.created_by,
      metadata: structuredClone(item.metadata),
    },
    labels: [...item.labels],
    seq:
      typeof item.metadata["bb.seq"] === "number" ? item.metadata["bb.seq"] : 0,
    assignee: null,
  });

  const readArg = (
    args: string[],
    i: number,
    flag: string,
  ): { value: string; next: number } | null => {
    const arg = args[i] ?? "";
    if (arg === flag && args[i + 1] !== undefined) {
      return { value: args[i + 1]!, next: i + 1 };
    }
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1), next: i };
    }
    return null;
  };

  const runTransport = async (args: string[]) => {
    const cmd = args[0];
    if (cmd === "create") {
      const id = `bd-${nextIssueNum++}`;
      let title = args[1] ?? "";
      let metadata: Record<string, unknown> = {};
      const labels: string[] = [];
      for (let i = 1; i < args.length; i += 1) {
        const t = readArg(args, i, "--title");
        if (t !== null) {
          title = t.value;
          i = t.next;
          continue;
        }
        const m = readArg(args, i, "--metadata");
        if (m !== null) {
          metadata = JSON.parse(m.value) as Record<string, unknown>;
          i = m.next;
          continue;
        }
        const l = readArg(args, i, "--labels");
        if (l !== null) {
          labels.push(...l.value.split(",").filter(Boolean));
          i = l.next;
          continue;
        }
      }
      const now = new Date().toISOString();
      const item = {
        id,
        title,
        description: "",
        status: "open",
        labels,
        metadata,
        created_at: now,
        updated_at: now,
        created_by: "system",
      };
      issues.set(id, item);
      return {
        data: { id, title, metadata: structuredClone(metadata), labels },
        raw: JSON.stringify({ id }),
      };
    }
    if (cmd === "update") {
      const id = args[1] ?? "";
      const item = issues.get(id);
      if (item === undefined) throw new Error(`missing issue ${id}`);
      for (let i = 2; i < args.length; i += 1) {
        const m = readArg(args, i, "--metadata");
        if (m !== null) {
          const patch = JSON.parse(m.value) as Record<string, unknown>;
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete item.metadata[k];
            else item.metadata[k] = v;
          }
          i = m.next;
        }
      }
      item.updated_at = new Date().toISOString();
      return {
        data: toRow(item).issue,
        raw: JSON.stringify(toRow(item).issue),
      };
    }
    if (cmd === "list" || cmd === "show") {
      if (cmd === "show") {
        const id = args[1] ?? "";
        const item = issues.get(id);
        return {
          data: item === undefined ? [] : [toRow(item).issue],
          raw: "[]",
        };
      }
      let requiredLabel: string | null = null;
      for (let i = 1; i < args.length; i += 1) {
        const l = readArg(args, i, "--label");
        if (l !== null) {
          requiredLabel = l.value;
          i = l.next;
        }
      }
      const matched = [...issues.values()]
        .filter((item) =>
          requiredLabel === null ? true : item.labels.includes(requiredLabel),
        )
        .map((item) => ({ ...toRow(item).issue, labels: [...item.labels] }));
      return { data: matched, raw: JSON.stringify(matched) };
    }
    return { data: [], raw: "[]" };
  };

  const store = {
    codec,
    systemActor: "board-beads",
    ensureReady: async () => undefined,
    gate: {
      run: async <T>(_key: string, fn: () => Promise<T>): Promise<T> => fn(),
    },
    run: (args: string[]) => runTransport(args),
    rows: async (args: string[]) => {
      const res = await runTransport(args);
      const list = Array.isArray(res.data) ? res.data : [];
      return list.map((raw) => {
        const rec = raw as { id: string };
        return toRow(issues.get(rec.id)!);
      });
    },
    authorForSlug: (slug: string) => ({
      by: {
        actor: `board:${slug}`,
        principal: `board:${slug}`,
        profile: null,
      },
      view: {
        kind: "person" as const,
        name: slug,
        handle: slug,
      },
    }),
    transport: {
      engine: "bd" as const,
      run: (args: string[]) => runTransport(args),
      tailEvents: async (cursor: string) => {
        const after = Number(cursor) || 0;
        const events = journal.filter((row) => row.seq > after);
        const head =
          events.length > 0
            ? events[events.length - 1]!.seq
            : Math.max(after, seq);
        return { kind: "records" as const, events, cursor: String(head) };
      },
      onWrite: (listener: () => void) => {
        writeListeners.add(listener);
        return () => {
          writeListeners.delete(listener);
        };
      },
    },
  } as unknown as BoardStore;

  /** Emit a new message directly into the in-memory store & events journal. */
  const postMessage = (
    channel: string,
    text: string,
    fromSlug = "alice",
  ): string => {
    const id = `bd-msg-${nextIssueNum++}`;
    seq += 1;
    const meta = initialMessageMeta({
      channel,
      thread: id,
      client: null,
      noSync: false,
    });
    const encoded = codec.encodeMessage(meta);
    if (!encoded.ok) throw new Error("encode failed");
    const now = new Date().toISOString();
    const metadata: Record<string, unknown> = {
      ...encoded.value,
      "bb.seq": seq,
    };
    const item = {
      id,
      title: text,
      description: text,
      status: "open",
      labels: [`bb.channel=${channel}`],
      metadata,
      created_at: now,
      updated_at: now,
      created_by: fromSlug,
    };
    issues.set(id, item);
    journal.push({
      seq,
      ts: now,
      op: "create",
      issueId: id,
      actor: fromSlug,
      issue: {
        ...item,
        metadata: structuredClone(metadata),
        labels: [...item.labels],
      },
    });
    for (const listener of writeListeners) listener();
    return id;
  };

  return { store, postMessage };
}

describe("wakeByUrl SSRF guard, webhook dispatch, and watcher route integration", () => {
  const closers: (() => Promise<void>)[] = [];

  afterAll(async () => {
    for (const close of closers) {
      await close().catch(() => undefined);
    }
  });

  test("blocks private, loopback, link-local, metadata, multicast, and IPv4-mapped IPv6 addresses", () => {
    const alwaysBlocked = [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "192.0.2.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.5",
      "64:ff9b::10.0.0.1",
      "fe80::1%eth0",
    ];
    for (const ip of alwaysBlocked) {
      expect(isBlockedWakeIp(ip, false)).toBe(true);
      expect(isBlockedWakeIp(ip, true)).toBe(true);
    }

    const loopback = ["127.0.0.1", "127.255.0.1", "::1", "::ffff:127.0.0.1"];
    for (const ip of loopback) {
      expect(isBlockedWakeIp(ip, false)).toBe(true);
      expect(isBlockedWakeIp(ip, true)).toBe(false);
    }

    const publicIps = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for (const ip of publicIps) {
      expect(isBlockedWakeIp(ip, false)).toBe(false);
      expect(isBlockedWakeIp(ip, true)).toBe(false);
    }
  });

  test("validateWakeUrl enforces HTTPS, strips trailing slashes, checks allowedHosts, and blocks DNS SSRF", async () => {
    const strict = normalizeWakeByUrlOptions({
      lookup: async (host) => {
        if (host === "hooks.example.com" || host === "sub.example.com") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        if (host === "dual.example.com") {
          return [
            { address: "93.184.216.34", family: 4 },
            { address: "169.254.169.254", family: 4 },
          ];
        }
        if (host === "private.example.com") {
          return [{ address: "10.0.0.42", family: 4 }];
        }
        throw new Error("ENOTFOUND");
      },
    })!;

    // Valid HTTPS URL normalized without trailing slashes.
    expect(
      await validateWakeUrl("https://hooks.example.com/api/board///", strict),
    ).toBe("https://hooks.example.com/api/board");

    // Rejects http, credentials, query, hash, private IP literals, loopback, and private DNS.
    for (const bad of [
      "http://hooks.example.com/api/board",
      "ftp://hooks.example.com/api/board",
      "https://user:pass@hooks.example.com/api/board",
      "https://hooks.example.com/api/board?token=1",
      "https://hooks.example.com/api/board#frag",
      "https://127.0.0.1:8443/board",
      "http://127.0.0.1:8080/board",
      "https://localhost/board",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata",
      "https://dual.example.com/board",
      "https://private.example.com/board",
      "https://missing.example.com/board",
    ]) {
      const err = await httpErrorOf(validateWakeUrl(bad, strict));
      expect(err.status).toBe(400);
      expect(err.code).toBe("invalid_wake_url");
    }

    // allowLoopback allows loopback http/https while still rejecting non-loopback http & private IPs.
    const withLoopback = normalizeWakeByUrlOptions({
      allowLoopback: true,
      lookup: async (host) => {
        if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
        if (host === "hooks.example.com") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "192.168.1.5", family: 4 }];
      },
    })!;
    expect(
      await validateWakeUrl("http://127.0.0.1:8787/agent/", withLoopback),
    ).toBe("http://127.0.0.1:8787/agent");
    expect(await validateWakeUrl("http://localhost:8787/", withLoopback)).toBe(
      "http://localhost:8787",
    );
    expect(
      (
        await httpErrorOf(
          validateWakeUrl("http://hooks.example.com/agent", withLoopback),
        )
      ).code,
    ).toBe("invalid_wake_url");
    expect(
      (
        await httpErrorOf(
          validateWakeUrl("https://192.168.1.5/agent", withLoopback),
        )
      ).code,
    ).toBe("invalid_wake_url");

    // allowedHosts matches exact hosts and wildcard suffixes only.
    const allowlisted = normalizeWakeByUrlOptions({
      allowedHosts: ["exact.example.org", "*.agents.example.com"],
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    })!;
    expect(
      await validateWakeUrl("https://exact.example.org/hook", allowlisted),
    ).toBe("https://exact.example.org/hook");
    expect(
      await validateWakeUrl("https://a.agents.example.com/hook", allowlisted),
    ).toBe("https://a.agents.example.com/hook");
    expect(
      (
        await httpErrorOf(
          validateWakeUrl("https://agents.example.com/hook", allowlisted),
        )
      ).code,
    ).toBe("invalid_wake_url");
    expect(
      (
        await httpErrorOf(
          validateWakeUrl("https://other.example.com/hook", allowlisted),
        )
      ).code,
    ).toBe("invalid_wake_url");
  });

  test("dispatches signed POST <url>/wake with retries, redirect refusal, timeout, coalescing, and DNS rebinding block", async () => {
    const received: RecordedWake[] = [];
    let mode: "ok" | "flaky503" | "redirect" | "bad400" | "slow" = "ok";
    let attemptsSeen = 0;

    const server = await startWakeServer(async (req, rawBody, res) => {
      attemptsSeen += 1;
      received.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        rawBody,
      });
      if (mode === "flaky503" && attemptsSeen < 3) {
        res.statusCode = 503;
        res.setHeader("retry-after", "0");
        res.end("try again");
        return;
      }
      if (mode === "redirect") {
        res.statusCode = 302;
        res.setHeader("location", "http://169.254.169.254/latest/meta-data");
        res.end();
        return;
      }
      if (mode === "bad400") {
        res.statusCode = 400;
        res.end("bad request");
        return;
      }
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 400));
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end("too late");
        }
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ran: 1 }));
    });
    closers.push(server.close);

    const errors: WakeDeliveryError[] = [];
    const dispatcher = createWakeDispatcher(
      normalizeWakeByUrlOptions({
        allowLoopback: true,
        secret: TEST_SECRET,
        timeoutMs: 120,
        maxAttempts: 3,
        retryBaseMs: 15,
        retryMaxMs: 50,
        onError: (err) => errors.push(err),
      })!,
    );

    // 1. Happy path + HMAC-SHA256 signature verification.
    dispatcher.notify({
      owner: "board:ops",
      url: `${server.origin}/bot`,
      hash: "deadbeef1234",
      matches: 2,
    });
    await dispatcher.idle();
    expect(received).toHaveLength(1);
    const first = received[0]!;
    expect(first.method).toBe("POST");
    expect(first.url).toBe("/bot/wake");
    expect(first.headers["x-board-watchers"]).toBe("deadbeef1234");
    expect(first.headers["x-board-owner"]).toBe("board:ops");
    expect(JSON.parse(first.rawBody)).toEqual({
      owner: "board:ops",
      hash: "deadbeef1234",
      matches: 2,
    });
    expect(verifyWakeSignature(first.rawBody, first.headers, TEST_SECRET)).toBe(
      true,
    );
    expect(
      verifyWakeSignature(`${first.rawBody} `, first.headers, TEST_SECRET),
    ).toBe(false);
    expect(
      verifyWakeSignature(first.rawBody, first.headers, "wrong-secret"),
    ).toBe(false);
    expect(
      verifyWakeSignature(first.rawBody, first.headers, TEST_SECRET, {
        nowMs: Date.now() + 10 * 60_000,
      }),
    ).toBe(false);

    // 2. Transient 503 retries up to attempt 3 and succeeds without reporting an error.
    received.length = 0;
    attemptsSeen = 0;
    mode = "flaky503";
    dispatcher.notify({
      owner: "board:ops",
      url: `${server.origin}/bot`,
      hash: "hash-2",
      matches: 1,
    });
    await dispatcher.idle();
    expect(attemptsSeen).toBe(3);
    expect(errors).toHaveLength(0);

    // 3. 3xx redirects are never followed and do not retry.
    received.length = 0;
    attemptsSeen = 0;
    mode = "redirect";
    dispatcher.notify({
      owner: "board:ops",
      url: `${server.origin}/bot`,
      hash: "hash-3",
      matches: 1,
    });
    await dispatcher.idle();
    expect(attemptsSeen).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.status).toBe(302);

    // 4. Non-retryable 400 stops after 1 attempt.
    errors.length = 0;
    attemptsSeen = 0;
    mode = "bad400";
    dispatcher.notify({
      owner: "board:ops",
      url: `${server.origin}/bot`,
      hash: "hash-4",
      matches: 1,
    });
    await dispatcher.idle();
    expect(attemptsSeen).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.status).toBe(400);

    // 5. Per-attempt timeout bounds slow endpoints and retries maxAttempts times.
    errors.length = 0;
    attemptsSeen = 0;
    mode = "slow";
    dispatcher.notify({
      owner: "board:ops",
      url: `${server.origin}/bot`,
      hash: "hash-5",
      matches: 1,
    });
    await dispatcher.idle();
    expect(attemptsSeen).toBe(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.attempts).toBe(3);

    // 6. Burst notifications coalesce into at most one follow-up delivery per owner.
    errors.length = 0;
    received.length = 0;
    attemptsSeen = 0;
    mode = "ok";
    for (let i = 0; i < 5; i += 1) {
      dispatcher.notify({
        owner: "board:ops",
        url: `${server.origin}/bot`,
        hash: "burst-hash",
        matches: 1,
      });
    }
    await dispatcher.idle();
    expect(received.length).toBeLessThanOrEqual(2);
    const totalMatches = received.reduce(
      (sum, req) =>
        sum + (JSON.parse(req.rawBody) as { matches: number }).matches,
      0,
    );
    expect(totalMatches).toBe(5);
    dispatcher.stop();

    // 7. DNS rebinding between registration and dispatch is blocked before fetch().
    let rebindPhase = 0;
    const rebindErrors: WakeDeliveryError[] = [];
    const rebindDispatcher = createWakeDispatcher(
      normalizeWakeByUrlOptions({
        lookup: async () =>
          rebindPhase === 0
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }],
        onError: (err) => rebindErrors.push(err),
      })!,
    );
    const validated = await rebindDispatcher.validateUrl(
      "https://rebind.example.com/hook/",
    );
    expect(validated).toBe("https://rebind.example.com/hook");
    rebindPhase = 1;
    rebindDispatcher.notify({
      owner: "board:ops",
      url: validated,
      hash: "h",
      matches: 1,
    });
    await rebindDispatcher.idle();
    expect(rebindErrors).toHaveLength(1);
    expect(rebindErrors[0]?.attempts).toBe(0);
    expect(rebindErrors[0]?.message).toContain("blocked address");
    rebindDispatcher.stop();
  });

  test("createWatcherRoutes preserves default 501s, persists opt-in url across restarts, wakes on match, and preserves pull fallback", async () => {
    // Default (wakeByUrl omitted) keeps both 501s intact.
    const defaultHarness = createInMemoryWatcherStore();
    const defaultRoutes = createWatcherRoutes({
      store: defaultHarness.store,
      cadenceMs: 50,
    });
    try {
      await defaultRoutes.ready();
      const pathErr = await httpErrorOf(
        defaultRoutes.routes.register(
          CALLER,
          { path: "/api/board", watch: { a: { tail: "ops" } } },
          signal,
        ),
      );
      expect(pathErr.status).toBe(501);
      expect(pathErr.code).toBe("no_wake_by_path");

      const urlErr = await httpErrorOf(
        defaultRoutes.routes.register(
          CALLER,
          {
            url: "https://hooks.example.com/board",
            watch: { a: { tail: "ops" } },
          },
          signal,
        ),
      );
      expect(urlErr.status).toBe(501);
      expect(urlErr.code).toBe("no_wake_by_url");
    } finally {
      defaultRoutes.stop();
    }

    // Opt-in wakeByUrl server.
    const wakes: RecordedWake[] = [];
    let failWebhooks = false;
    let resolveNextWake: ((req: RecordedWake) => void) | null = null;
    const waitForWake = (): Promise<RecordedWake> =>
      new Promise<RecordedWake>((resolve) => {
        resolveNextWake = resolve;
      });

    const wakeServer = await startWakeServer((req, rawBody, res) => {
      const entry: RecordedWake = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        rawBody,
      };
      wakes.push(entry);
      const notify = resolveNextWake;
      resolveNextWake = null;
      notify?.(entry);
      if (failWebhooks) {
        res.statusCode = 500;
        res.end("down");
        return;
      }
      res.statusCode = 200;
      res.end("ok");
    });
    closers.push(wakeServer.close);

    const harness = createInMemoryWatcherStore();
    const deliveryErrors: WakeDeliveryError[] = [];
    const wakeOpts = {
      allowLoopback: true,
      secret: TEST_SECRET,
      maxAttempts: 1,
      timeoutMs: 1_000,
      onError: (err: WakeDeliveryError) => deliveryErrors.push(err),
    };

    const first = createWatcherRoutes({
      store: harness.store,
      cadenceMs: 50,
      wakeByUrl: wakeOpts,
    });
    let registeredHash = "";
    try {
      await first.ready();
      // wake_by_path still answers 501 even when wakeByUrl is enabled.
      const pathStill501 = await httpErrorOf(
        first.routes.register(
          CALLER,
          { path: "/api/board", watch: { a: { tail: "ops" } } },
          signal,
        ),
      );
      expect(pathStill501.status).toBe(501);
      expect(pathStill501.code).toBe("no_wake_by_path");

      // Register with wake URL (trailing slash normalized & persisted).
      const reg = await first.routes.register(
        CALLER,
        {
          url: `${wakeServer.origin}/receiver/`,
          watch: { alert: { tail: "alerts" } },
        },
        signal,
      );
      expect(reg.url).toBe(`${wakeServer.origin}/receiver`);
      registeredHash = reg.hash;

      const listed = await first.routes.watchers(CALLER, {}, signal);
      expect(listed.watchers).toHaveLength(1);
      expect(listed.watchers[0]?.url).toBe(`${wakeServer.origin}/receiver`);

      // Matching post triggers signed POST <url>/wake.
      const wakePromise = waitForWake();
      harness.postMessage("alerts", "disk usage high");
      const receivedWake = await wakePromise;
      expect(receivedWake.method).toBe("POST");
      expect(receivedWake.url).toBe("/receiver/wake");
      expect(receivedWake.headers["x-board-watchers"]).toBe(registeredHash);
      expect(
        verifyWakeSignature(
          receivedWake.rawBody,
          receivedWake.headers,
          TEST_SECRET,
        ),
      ).toBe(true);

      // Pull & ack works normally after wake.
      const pulled = await first.routes.matches(CALLER, { limit: 10 }, signal);
      expect(pulled.matches).toHaveLength(1);
      expect(pulled.matches[0]?.watcher).toBe("alert");
      await first.routes.ack(
        CALLER,
        { id: pulled.matches[0]!.id, lease: pulled.matches[0]!.lease },
        signal,
      );
    } finally {
      first.stop();
    }

    // Restart over the same persisted store retains url and pull fallback when webhook returns 500.
    failWebhooks = true;
    const second = createWatcherRoutes({
      store: harness.store,
      cadenceMs: 50,
      wakeByUrl: wakeOpts,
    });
    try {
      await second.ready();
      const listedAfterRestart = await second.routes.watchers(
        CALLER,
        {},
        signal,
      );
      expect(listedAfterRestart.watchers).toHaveLength(1);
      expect(listedAfterRestart.watchers[0]?.url).toBe(
        `${wakeServer.origin}/receiver`,
      );

      const failedWakePromise = waitForWake();
      harness.postMessage("alerts", "second alert during webhook outage");
      await failedWakePromise;

      // Even though the webhook answered 500, pull matches()/ack() still delivers the persisted match.
      const pulledFallback = await second.routes.matches(
        CALLER,
        { limit: 10, wait: 1 },
        signal,
      );
      expect(pulledFallback.matches).toHaveLength(1);
      expect(pulledFallback.matches[0]?.event.message?.text).toBe(
        "second alert during webhook outage",
      );
      await second.routes.ack(
        CALLER,
        {
          id: pulledFallback.matches[0]!.id,
          lease: pulledFallback.matches[0]!.lease,
        },
        signal,
      );

      // Re-registering without url switches back to pull-only (url: null).
      const pullOnly = await second.routes.register(
        CALLER,
        { watch: { alert: { tail: "alerts" } } },
        signal,
      );
      expect(pullOnly.url).toBeNull();
    } finally {
      second.stop();
    }
  });
});
