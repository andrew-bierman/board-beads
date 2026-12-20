import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  board,
  BoardError,
  HttpError,
  type Backend,
  type Board,
  type SelfCaller,
} from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";
import {
  ATTACHMENT_BYTES_MAX,
  defaultAttachmentsDir,
  memoryBlobStore,
} from "./files.ts";

/**
 * The file routes against the real entry path: a fixture tracker, the whole
 * beads() backend behind board(), and the default filesystem store under the
 * fixture's own directory. Mounting twice over one fixture dir is a restart.
 */

async function errorOf(promise: Promise<unknown>): Promise<BoardError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BoardError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with a protocol error");
}

async function httpErrorOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with an HttpError");
}

const signal = new AbortController().signal;
const own: SelfCaller = { self: null, origin: {} };
/** Another principal, narrowed to a channel the test's files land in only when shared. */
const outsider: SelfCaller = {
  self: "outsider",
  can: "elsewhere=read,post",
  origin: {},
};

const text = async (
  bytes: Uint8Array | ReadableStream<Uint8Array>,
): Promise<string> =>
  bytes instanceof Uint8Array
    ? new TextDecoder().decode(bytes)
    : new Response(bytes).text();

describe("file routes (real bd, real filesystem, mounted through board())", () => {
  let fixture: BdFixture;
  let backend: Backend;
  let team: Board;

  afterAll(() => {
    fixture?.close();
  });

  test("takes a file, posts it, and gives it back from disk", async () => {
    fixture = await createBdFixture();
    backend = beads({ dir: fixture.dir, timeoutMs: 120_000 });
    team = board({ backend });
    const bytes = new TextEncoder().encode("hello, file\n");
    const file = await team.upload({
      data: bytes,
      name: "notes/hello.txt",
      type: "text/plain; charset=utf-8",
    });
    // The name is its last segment, the type without parameters, the size the bytes'.
    expect(file).toMatchObject({
      name: "hello.txt",
      type: "text/plain",
      size: bytes.byteLength,
    });
    expect(file.id).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const posted = await team.post("files", {
      text: "a file",
      attachments: [file.id],
    });
    expect(posted.attachments).toEqual([file]);
    const read = await team.thread(posted.id);
    expect(read.message.attachments).toEqual([file]);

    const response = await team.download(file.id);
    expect(await response.text()).toBe("hello, file\n");

    // The bytes and their record sit under the tracker, ignored for git.
    const root = defaultAttachmentsDir(fixture.dir);
    expect(
      readFileSync(join(root, "board", "attachments", file.id), "utf8"),
    ).toBe("hello, file\n");
    const record = JSON.parse(
      readFileSync(
        join(root, "board", "attachments", `${file.id}.json`),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(record.uploadedBy).toBe("board:client");
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("*");
  }, 180_000);

  test("a post may be only files, but not nothing", async () => {
    const file = await team.upload({
      data: new TextEncoder().encode("x"),
      name: "only.txt",
    });
    const posted = await team.post("files", { text: "", attachments: [file] });
    expect(posted.text).toBe("");
    expect(posted.attachments.map((one) => one.id)).toEqual([file.id]);
  }, 120_000);

  test("refuses dotfile names, empty files, and files over the limit", async () => {
    const dotfile = await errorOf(
      team.upload({ data: new TextEncoder().encode("x"), name: ".env" }),
    );
    expect(dotfile.status).toBe(400);
    expect(dotfile.code).toBe("invalid_attachment");

    const empty = await httpErrorOf(
      backend.upload(
        own,
        { data: new Uint8Array(0), name: "empty.txt", type: null },
        signal,
      ),
    );
    expect(empty.status).toBe(400);

    const big = await httpErrorOf(
      backend.upload(
        own,
        {
          data: new Uint8Array(ATTACHMENT_BYTES_MAX + 1),
          name: "big.bin",
          type: null,
        },
        signal,
      ),
    );
    expect(big.status).toBe(413);
    expect(big.code).toBe("too_large");
  }, 120_000);

  test("a post naming a file that isn't there is 404, and nothing lands", async () => {
    const missing = await errorOf(
      team.post("files-missing", {
        text: "ghost",
        attachments: ["AAAAAAAAAAAAAAAAAAAAAA"],
      }),
    );
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("attachment_not_found");
    const page = await team
      .channel("files-missing")
      .messages()
      .catch(() => ({ messages: [] }));
    expect(page.messages).toHaveLength(0);
  }, 120_000);

  test("a file reads only to its uploader and to whoever reads a message carrying it", async () => {
    const file = await team.upload({
      data: new TextEncoder().encode("private"),
      name: "private.txt",
    });
    // Not carried yet, and not the outsider's own: as if it didn't exist.
    const before = await httpErrorOf(
      backend.attachment(outsider, { id: file.id }, signal),
    );
    expect(before.status).toBe(404);
    expect(before.code).toBe("attachment_not_found");
    // The outsider can't attach it either.
    const attach = await httpErrorOf(
      backend.post(
        outsider,
        { channel: "elsewhere", text: "mine now", attachments: [file.id] },
        signal,
      ),
    );
    expect(attach.status).toBe(404);

    // Carried into a channel the outsider reads, it reads.
    await team.post("elsewhere", { text: "shared", attachments: [file.id] });
    const after = await backend.attachment(outsider, { id: file.id }, signal);
    expect(after.attachment.id).toBe(file.id);
    expect(await text(after.data)).toBe("private");
  }, 180_000);

  test("a task's root carries its files", async () => {
    const file = await team.upload({
      data: new TextEncoder().encode("task file"),
      name: "task.txt",
    });
    const { task } = await team.tasks.create("files-tasks", {
      text: "a task with a file",
      attachments: [file.id],
    });
    expect(task.attachments.map((one) => one.id)).toEqual([file.id]);
    const read = await team.thread(task.id);
    expect(read.message.attachments.map((one) => one.id)).toEqual([file.id]);
  }, 180_000);

  test("the filesystem store signs no direct uploads", async () => {
    const refused = await httpErrorOf(
      backend.uploadStart(own, { size: 10, name: "x.bin", type: null }, signal),
    );
    expect(refused.status).toBe(501);
    expect(refused.code).toBe("no_direct_uploads");
  });

  test("files and the messages carrying them survive a restart", async () => {
    const file = await team.upload({
      data: new TextEncoder().encode("durable"),
      name: "durable.txt",
    });
    const posted = await team.post("files-restart", {
      text: "kept",
      attachments: [file.id],
    });
    const again = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
    });
    const read = await again.thread(posted.id);
    expect(read.message.attachments).toEqual([file]);
    expect(await (await again.download(file.id)).text()).toBe("durable");
  }, 180_000);

  test("beads({ blob }) keeps bytes in the store it is given", async () => {
    const store = memoryBlobStore();
    const custom = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000, blob: store }),
    });
    const file = await custom.upload({
      data: new TextEncoder().encode("in memory"),
      name: "memory.txt",
    });
    const kept = await store.get(`board/attachments/${file.id}`);
    expect(kept).not.toBeNull();
    expect(
      existsSync(
        join(
          defaultAttachmentsDir(fixture.dir),
          "board",
          "attachments",
          file.id,
        ),
      ),
    ).toBe(false);
    expect(await (await custom.download(file.id)).text()).toBe("in memory");
  }, 120_000);
});
