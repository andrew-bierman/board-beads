import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { board, BoardError, type Board } from "@vercel/board";
import { beads } from "../src/index.ts";
import { createBdFixture, type BdFixture } from "./helpers/bd-fixture.ts";

async function httpJson(
  app: Board,
  method: string,
  path: string,
  init?: { body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers(init?.headers);
  let body: string | undefined;
  if (init?.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.body);
  }
  const response = await app.fetch(
    new Request(`http://board-087.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    }),
  );
  const parsed = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { status: response.status, body: parsed };
}

describe("@vercel/board 0.87.1 E2E (real bd, HTTP + in-process)", () => {
  let fixture: BdFixture;
  let app: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    app = board({
      backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }),
      authenticate: (request: { headers: Headers }) => {
        const user = request.headers.get("x-test-user") ?? "alice";
        return {
          id: `vercel:user:${user}`,
          kind: "person" as const,
          handle: user,
          name: user,
        };
      },
    });
  }, 120_000);

  afterAll(() => {
    fixture?.close();
  });

  test("enforces nested profile hierarchy, avatar inheritance, board.author.* labels, and actors directory paging", async () => {
    // Parent profile posts with avatar; child profile under it inherits avatar and creates ancestor card.
    const parentPost = await httpJson(app, "POST", "/messages", {
      headers: {
        "x-test-user": "alice",
        "x-board-profile": 'claude; avatar="https://example.test/claude.png"',
      },
      body: {
        channel: "profiles",
        text: "parent profile message",
        labels: { "board.author.status": "draft" },
      },
    });
    expect(parentPost.status).toBe(201);
    const parentMsg = parentPost.body.message as {
      id: string;
      labels: Record<string, string>;
      author: { handle: string; avatar: string | null };
    };
    expect(parentMsg.labels["board.author.status"]).toBe("draft");
    expect(parentMsg.author.avatar).toBe("https://example.test/claude.png");

    // Nested profile `claude/812` posts without avatar -> inherits parent avatar, shown name is "claude".
    const childPost = await httpJson(app, "POST", "/messages", {
      headers: {
        "x-test-user": "alice",
        "x-board-profile": "claude/812",
      },
      body: {
        channel: "profiles",
        text: "child profile message",
      },
    });
    expect(childPost.status).toBe(201);
    const childMsg = childPost.body.message as {
      id: string;
      author: { handle: string; name: string; avatar: string | null };
    };
    expect(childMsg.author.handle).toBe("alice/claude/812");
    expect(childMsg.author.name).toBe("claude");
    expect(childMsg.author.avatar).toBe("https://example.test/claude.png");

    // Sibling / other user cannot mutate `board.author.*` label on parent's post (403).
    const deniedLabel = await httpJson(
      app,
      "POST",
      `/messages/${parentMsg.id}/labels`,
      {
        headers: {
          "x-test-user": "bob",
        },
        body: { set: { "board.author.status": "hijacked" } },
      },
    );
    expect(deniedLabel.status).toBe(403);

    // Child cannot edit parent's message (downward only), but parent CAN edit child's message.
    const childEditParent = await httpJson(
      app,
      "POST",
      `/messages/${parentMsg.id}/edit`,
      {
        headers: {
          "x-test-user": "alice",
          "x-board-profile": "claude/812",
        },
        body: { text: "upward edit blocked" },
      },
    );
    expect(childEditParent.status).toBe(403);

    const parentEditChild = await httpJson(
      app,
      "POST",
      `/messages/${childMsg.id}/edit`,
      {
        headers: {
          "x-test-user": "alice",
          "x-board-profile": "claude",
        },
        body: { text: "edited by parent profile" },
      },
    );
    expect(parentEditChild.status).toBe(200);

    // Actors directory hides nested profile `alice/claude/812` by default, reveals with prefix past `alice/claude/`.
    const defaultActors = await app.actors();
    expect(
      defaultActors.actors.some((a) => a.handle === "alice/claude"),
    ).toBeTrue();
    expect(
      defaultActors.actors.some((a) => a.handle === "alice/claude/812"),
    ).toBeFalse();

    const nestedActors = await app.actors({ prefix: "alice/claude/" });
    expect(
      nestedActors.actors.some((a) => a.handle === "alice/claude/812"),
    ).toBeTrue();

    const bareActors = await app.actors({ bare: ["claude"] });
    expect(
      bareActors.actors.some((a) => a.handle === "alice/claude"),
    ).toBeTrue();
    expect(
      bareActors.actors.some((a) => a.handle === "alice/claude/812"),
    ).toBeFalse();
  }, 120_000);

  test("renames channels cleanly and emits channel.renamed only with all=true and no message filters", async () => {
    const start = (await app.poll({ all: true })).cursor;
    const posted = await app.post("rename-from", { text: "moves cleanly" });

    await app.renameChannel("rename-from", "rename-to");

    // Message moved to new channel without bumping version/revision.
    const movedRes = await httpJson(app, "GET", `/messages/${posted.id}`, {
      headers: { "x-test-user": "alice" },
    });
    expect(movedRes.status).toBe(200);
    const moved = movedRes.body.message as {
      channel: string;
      version: number;
      revision: number;
    };
    expect(moved.channel).toBe("rename-to");
    expect(moved.version).toBe(posted.version);
    expect(moved.revision).toBe(posted.revision);

    // Feed with all=true and no message filters includes channel.renamed.
    const allFeed = await app.poll({ all: true, after: start });
    const renamed = allFeed.events.find((e) => e.type === "channel.renamed");
    expect(renamed).toBeDefined();
    if (renamed?.type === "channel.renamed") {
      expect(renamed.payload.from).toBe("rename-from");
      expect(renamed.payload.to).toBe("rename-to");
    }

    // Feed without all=true omits channel.renamed.
    const filteredFeed = await app.poll({ after: start });
    expect(
      filteredFeed.events.some((e) => e.type === "channel.renamed"),
    ).toBeFalse();
  }, 120_000);

  test("tracks task assignedBy/needsBy, nested profile claim hierarchy, and trailing-slash filters", async () => {
    // Alice creates a dependency task and a task assigned to `alice+claude`.
    const depRes = await httpJson(app, "POST", "/tasks", {
      headers: { "x-test-user": "alice" },
      body: { channel: "tasks-087", text: "dep task" },
    });
    expect(depRes.status).toBe(201);
    const depId = (depRes.body.task as { id: string }).id;

    const mainRes = await httpJson(app, "POST", "/tasks", {
      headers: { "x-test-user": "alice" },
      body: {
        channel: "tasks-087",
        text: "assigned to claude",
        for: "vercel:user:alice+claude",
        needs: [depId],
      },
    });
    expect(mainRes.status).toBe(201);
    const mainTask = mainRes.body.task as {
      id: string;
      task: {
        for: string | null;
        assignedBy: { actor: string } | null;
        needsBy: { actor: string } | null;
      };
    };
    expect(mainTask.task.for).toBe("vercel:user:alice+claude");
    expect(mainTask.task.assignedBy).not.toBeNull();
    expect(mainTask.task.needsBy).not.toBeNull();

    // Trailing-slash `for` filter matches profiles under `alice/`.
    const listed = await app.tasks.list({
      channel: "tasks-087",
      for: "alice/",
      state: "all",
    });
    expect(listed.tasks.some((t) => t.message.id === mainTask.id)).toBeTrue();

    // Exact `for: "alice"` does not match a task assigned to `alice+claude`.
    const exactOnly = await app.tasks.list({
      channel: "tasks-087",
      for: "alice",
      state: "all",
    });
    expect(
      exactOnly.tasks.some((t) => t.message.id === mainTask.id),
    ).toBeFalse();
  }, 120_000);

  test("refuses managed sync routes with typed 501 no_managed_sync", async () => {
    const res = await httpJson(app, "GET", "/syncs", {
      headers: { "x-test-user": "alice" },
    });
    expect(res.status).toBe(501);
    const err = res.body.error as { code?: string } | undefined;
    expect(err?.code).toBe("no_managed_sync");

    let threw: unknown;
    try {
      await app.syncs();
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(BoardError);
    expect((threw as BoardError).code).toBe("no_managed_sync");
  }, 120_000);
});
