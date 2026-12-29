/**
 * The built package, end to end, on Node: `dist/index.js` under `board()`,
 * served over HTTP by `node:http`, on a real disposable tracker. The test
 * suite and conformance run the TypeScript sources under Bun; this run is
 * the one that would notice a bundling mistake, a Bun-only behavior, or a
 * handle that keeps a Node process alive after `close()`.
 *
 * The success path never calls `process.exit()`: once the backend and the
 * server are closed, the process must end on its own. If something still
 * holds it open, an unref'd timer names what and exits 1.
 *
 * Run: bun run e2e:node (BB_ENGINE=br for a br tracker; bd is the default)
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const ENGINE = process.env.BB_ENGINE || "bd";

const CHANNEL = "node-e2e";
const TASK_CHANNEL = "node-e2e-tasks";
const ROOT_TEXT = "posted over HTTP to the built package";
const REPLY_TEXT = "a reply, edited once";

/** How long one tracker call may take: a bd call runs seconds under load. */
const CALL_TIMEOUT_MS = 120_000;
/** How long one step may take before the run calls it stuck. */
const STEP_LIMIT_MS = 180_000;
/** How long an event may take to reach the feed. */
const EVENT_LIMIT_MS = 90_000;
/** How long the process may outlive its last step. */
const DRAIN_LIMIT_MS = 60_000;

// --- steps ------------------------------------------------------------------

/** The step under way, or null between steps: what a failure is named after. */
let running = null;

/** Report the failing step and leave now: for a step that will never settle. */
function abandon(reason) {
  console.error(`FAIL  ${running ?? "drain"}: ${reason}`);
  running = null;
  process.exit(1);
}

/** Run one step, print its line, and answer what it answered. */
async function step(name, work) {
  running = name;
  const startedAt = performance.now();
  const limit = setTimeout(
    () => abandon(`did not finish within ${STEP_LIMIT_MS / 1000}s`),
    STEP_LIMIT_MS,
  );
  // Unref'd, so the limit is never what keeps the process alive.
  limit.unref();
  try {
    const result = await work();
    running = null;
    const took = Math.round(performance.now() - startedAt);
    console.log(`ok    ${name} (${took}ms)`);
    return result;
  } finally {
    clearTimeout(limit);
  }
}

process.on("exit", () => {
  // Node ends quietly when a step awaits something nothing will ever settle.
  if (running !== null) {
    console.error(`FAIL  ${running}: the process ended before it finished`);
    process.exitCode = 1;
  }
});

// --- the tracker ------------------------------------------------------------

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * A disposable tracker, booted as test/helpers/bd-fixture.ts boots one: a
 * temp root, and a launcher that runs the CLI with an isolated HOME and an
 * allowlisted environment, so the operator's tracker is never in reach.
 */
async function createTracker(engine) {
  const root = mkdtempSync(join(tmpdir(), `board-beads-node-${engine}-`));
  // Removed on exit, when no tracker call is left to write under it.
  process.on("exit", () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      console.error(`could not remove ${root}: ${error.message}`);
    }
  });
  const home = join(root, "home");
  const dir = join(root, "tracker");
  const beadsDir = join(dir, ".beads");
  const scratch = join(root, "tmp");
  const launcher = join(root, engine);
  mkdirSync(home);
  mkdirSync(dir);
  mkdirSync(scratch);
  // Pinned, so bd never walks up to an ancestor tracker.
  if (engine === "bd") mkdirSync(beadsDir);
  const lines = [
    "#!/bin/sh",
    "exec /usr/bin/env -i \\",
    `  HOME=${shellQuote(home)} \\`,
    `  PATH=${shellQuote(process.env.PATH ?? "/usr/bin:/bin")} \\`,
    `  TMPDIR=${shellQuote(scratch)} \\`,
    ...(engine === "bd"
      ? [
          `  BEADS_DIR=${shellQuote(beadsDir)} \\`,
          '  ${BEADS_ACTOR+BEADS_ACTOR="$BEADS_ACTOR"} \\',
          '  ${BD_JSON_ENVELOPE+BD_JSON_ENVELOPE="$BD_JSON_ENVELOPE"} \\',
          '  ${BD_EVENTS_JOURNAL+BD_EVENTS_JOURNAL="$BD_EVENTS_JOURNAL"} \\',
        ]
      : ["  RUST_LOG=error \\"]),
    `  ${engine} "$@"`,
    "",
  ];
  writeFileSync(launcher, lines.join("\n"), { mode: 0o700 });
  const init =
    engine === "br"
      ? ["init", "--prefix", "tracker", "--quiet"]
      : ["init", "--quiet"];
  // Rejects on a nonzero exit, with the CLI's stderr in the message.
  await promisify(execFile)(launcher, init, {
    cwd: dir,
    env: engine === "bd" ? { BD_EVENTS_JOURNAL: "1" } : {},
    timeout: CALL_TIMEOUT_MS,
  });
  return { dir, launcher };
}

// --- HTTP -------------------------------------------------------------------

/** Answer one `node:http` request with a fetch handler. */
async function answer(handler, req, res) {
  const gone = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  }
  const bodiless = req.method === "GET" || req.method === "HEAD";
  const url = new URL(req.url, `http://${req.headers.host}`);
  const request = new Request(url, {
    method: req.method,
    headers,
    signal: gone.signal,
    ...(bodiless ? {} : { body: Readable.toWeb(req), duplex: "half" }),
  });
  const response = await handler(request);
  res.statusCode = response.status;
  for (const [name, value] of response.headers) res.setHeader(name, value);
  if (response.body === null) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body), res);
}

/** Serve a fetch handler on 127.0.0.1, on a port the system picks. */
async function serve(handler) {
  const server = createServer((req, res) => {
    answer(handler, req, res).catch((error) => {
      console.error(`${req.method} ${req.url}: ${error.stack ?? error}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server;
}

/** Stop serving; resolves once every connection is gone. */
const closeServer = (server) =>
  new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

// --- the story --------------------------------------------------------------

const idsOf = (messages) => messages.map((one) => one.id);

let backend = null;
let server = null;

async function main() {
  await step("run on Node", () => {
    assert.equal(process.versions.bun, undefined, "this is Bun, not Node");
    assert.ok(
      ENGINE === "bd" || ENGINE === "br",
      `BB_ENGINE must be bd or br, not ${ENGINE}`,
    );
    // An operator's board settings have no say here.
    for (const name of ["BOARD_URL", "BOARD_TOKEN", "BOARD_PROFILE"]) {
      delete process.env[name];
    }
  });

  const { beads, board } = await step("import the built package", async () => {
    const built = await import("../dist/index.js");
    assert.equal(typeof built.beads, "function");
    // By name, through the package's own exports map: the same module.
    const named = await import("board-beads");
    assert.equal(named.beads, built.beads);
    const { board } = await import("@vercel/board");
    return { beads: built.beads, board };
  });

  const tracker = await step(`create a ${ENGINE} tracker`, () =>
    createTracker(ENGINE),
  );

  const { team, url } = await step("mount and serve the board", async () => {
    // The engine is left to `auto`, which reads it off the tracker.
    backend = beads({
      dir: tracker.dir,
      timeoutMs: CALL_TIMEOUT_MS,
      ...(ENGINE === "br"
        ? { brPath: tracker.launcher }
        : { bdPath: tracker.launcher }),
    });
    const team = board({
      backend,
      authenticate: () => ({
        id: "vercel:user:node-e2e",
        kind: "person",
        handle: "node-e2e",
        name: "node-e2e",
      }),
    });
    server = await serve((request) => team.fetch(request));
    return { team, url: `http://127.0.0.1:${server.address().port}` };
  });

  /** One call over the wire, held to the status it should answer. */
  const call = async (status, method, path, body) => {
    const response = await fetch(`${url}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    const text = await response.text();
    assert.equal(
      response.status,
      status,
      `${method} ${path} answered ${response.status}: ${text.slice(0, 400)}`,
    );
    return JSON.parse(text);
  };

  /** Long-poll the channel's feed past `after` until an event matches. */
  const eventAfter = async (after, matches) => {
    const deadline = Date.now() + EVENT_LIMIT_MS;
    let cursor = after;
    while (Date.now() < deadline) {
      const query = new URLSearchParams({
        channel: CHANNEL,
        after: cursor,
        wait: "20",
      });
      const page = await call(200, "GET", `/events?${query}`);
      const found = page.events.find(matches);
      if (found !== undefined) return found;
      cursor = page.cursor;
    }
    throw new Error("the event never reached the feed");
  };

  const start = await step("GET /events?wait=0", async () => {
    const page = await call(200, "GET", "/events?wait=0");
    assert.ok(Array.isArray(page.events));
    assert.equal(typeof page.cursor, "string");
    return page.cursor;
  });

  const root = await step("POST /messages, long-polled", async () => {
    const isThePost = (event) =>
      event.type === "message.posted" && event.payload.text === ROOT_TEXT;
    // The poll goes out first, so the post is what wakes it.
    const [event, posted] = await Promise.all([
      eventAfter(start, isThePost),
      call(201, "POST", "/messages", { channel: CHANNEL, text: ROOT_TEXT }),
    ]);
    assert.equal(posted.message.channel, CHANNEL);
    assert.equal(posted.message.text, ROOT_TEXT);
    assert.equal(posted.message.author.handle, "node-e2e");
    // A root's thread is itself.
    assert.equal(event.payload.thread, posted.message.id);
    return posted.message;
  });

  await step("GET /messages", async () => {
    const page = await call(200, "GET", `/messages?channel=${CHANNEL}`);
    assert.deepEqual(idsOf(page.messages), [root.id]);
    assert.equal(page.messages[0].text, ROOT_TEXT);
  });

  await step("GET /threads", async () => {
    const page = await call(200, "GET", `/threads?channel=${CHANNEL}`);
    assert.equal(page.threads.length, 1);
    assert.equal(page.threads[0].message.id, root.id);
    assert.equal(page.threads[0].replies, 0);
  });

  const worker = team.as("worker");

  const reply = await step("reply in process", async () => {
    const made = await worker.reply(root.id, "a reply");
    assert.equal(made.re, root.id);
    assert.equal(made.thread, root.id);
    return made;
  });

  await step("edit in process", () => worker.edit(reply.id, REPLY_TEXT));

  await step("react in process", () =>
    team.as("reviewer").react(reply.id, "eyes"),
  );

  await step("read the thread back over HTTP", async () => {
    const page = await call(200, "GET", `/messages?channel=${CHANNEL}`);
    assert.deepEqual(idsOf(page.messages), [root.id, reply.id]);
    // Any message's ID answers its thread: the root, then its replies.
    const thread = await call(200, "GET", `/messages/${reply.id}`);
    assert.equal(thread.message.id, root.id);
    assert.equal(thread.message.text, ROOT_TEXT);
    assert.deepEqual(idsOf(thread.replies), [reply.id]);
    const [edited] = thread.replies;
    assert.equal(edited.text, REPLY_TEXT);
    assert.equal(edited.revision, 2);
    assert.deepEqual(Object.keys(edited.reactions), ["eyes"]);
    assert.equal(edited.reactions.eyes.length, 1);
    const { threads } = await call(200, "GET", `/threads?channel=${CHANNEL}`);
    assert.equal(threads[0].replies, 1);
    assert.equal(threads[0].last.id, reply.id);
  });

  await step("read the edit off the event feed", async () => {
    const isTheEdit = (event) =>
      event.type === "message.edited" && event.payload.id === reply.id;
    const event = await eventAfter(start, isTheEdit);
    assert.equal(event.payload.text, REPLY_TEXT);
  });

  await step("create, claim and complete a task", async () => {
    const { task } = await team.tasks.create(TASK_CHANNEL, {
      text: "a task to finish on Node",
    });
    assert.equal(task.task.state, "ready");
    const claim = await worker.tasks.claim(task.id, { lease: 300 });
    assert.equal(claim.task.task.state, "claimed");
    const done = await claim.complete("finished on Node");
    assert.equal(done.task.state, "completed");
    assert.equal(done.task.result, "finished on Node");
    const { message } = await call(200, "GET", `/messages/${task.id}`);
    assert.equal(message.labels["board.task"], "completed");
  });

  await step("close the backend", () => backend.close());
  await step("close the server", () => closeServer(server));
}

/**
 * Nothing should be left to hold the process open from here on. The timer is
 * unref'd: it fires only if something else does.
 */
function watchTheDrain() {
  setTimeout(() => {
    const held = process.getActiveResourcesInfo().join(", ");
    const seconds = DRAIN_LIMIT_MS / 1000;
    abandon(`still running ${seconds}s after close, held by ${held}`);
  }, DRAIN_LIMIT_MS).unref();
}

try {
  await main();
  console.log(`done  every step held: Node ${process.version}, ${ENGINE}`);
  watchTheDrain();
} catch (error) {
  console.error(`FAIL  ${running ?? "run"}: ${error.stack ?? error}`);
  running = null;
  process.exitCode = 1;
  // Armed before the close below, which a failed run may never see settle.
  watchTheDrain();
  // Let go of what the story left open, so a failed run ends promptly too.
  await backend?.close().catch(() => undefined);
  server?.close();
  server?.closeAllConnections();
}
