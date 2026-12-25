import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  board,
  BoardError,
  type Backend,
  type Board,
  type BoardBinding,
} from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { createBoardStore, threadsRoutes } from "./threads.ts";
import { createGrantRoutes } from "./grants.ts";

/**
 * The grants routes against the real entry path: a fixture tracker, a board() mount over the
 * threads and grants routes the backend assembles, driven through the in-process handle (the
 * board's own code) and over HTTP as a person a host verifier names. No mocks anywhere.
 *
 * A mount is one backend process: mounting twice over one fixture dir is a restart, and grants
 * live in bd, so the second mount reads them back.
 */

/** Collect a call's protocol error instead of failing the test on it. */
async function errorOf(promise: Promise<unknown>): Promise<BoardError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BoardError) return error;
    throw error;
  }
  throw new Error("expected the call to fail with a protocol error");
}

/** One backend process over the fixture: threads + grants, people verified by a test header. */
function mount(dir: string): Board {
  const store = createBoardStore({ dir });
  const grants = createGrantRoutes({ store });
  const backend = {
    keeps: true,
    routes: [],
    ...threadsRoutes(store, { renameGrants: grants.renameGrants }),
    ...grants.routes,
    trust: grants.trust,
    bind(binding: BoardBinding) {
      store.bind(binding);
    },
  } as unknown as Backend;
  return board({
    backend,
    authenticate: (request: { headers: Headers }) => {
      const user = request.headers.get("x-test-user");
      if (user === null) return null;
      return {
        id: `vercel:user:${user}`,
        kind: "person" as const,
        handle: user,
        name: user,
      };
    },
  });
}

/** One HTTP call as a person, its status and JSON body. */
async function asPerson(
  app: Board,
  user: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers({ "x-test-user": user });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await app.fetch(
    new Request(`http://grants.test${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  );
  const parsed = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { status: response.status, body: parsed };
}

const project = (environments: string[] = ["preview"]) => ({
  kind: "project" as const,
  project: "prj_grantstest",
  environments,
});

describe("grants routes (real bd)", () => {
  let fixture: BdFixture;
  let app: Board;

  beforeAll(async () => {
    fixture = await createBdFixture();
    app = mount(fixture.dir);
  }, 120_000);

  afterAll(() => {
    fixture?.close();
  });

  test("starts with Board's starting grants; makes, lists, and revokes, with IDs that count up", async () => {
    const start = await app.grants();
    expect(start.map((grant) => grant.id)).toEqual(["g1", "g2", "g3"]);
    expect(start[0]?.principals).toEqual([{ kind: "all-users" }]);
    expect(start[0]?.can).toEqual({ "*": "all" });
    expect(start[0]?.by).toBeNull();

    const { grant } = await app.createGrant({
      principals: [project()],
      can: { "ci/": ["post", "read", "post"] },
    });
    expect(grant.id).toBe("g4");
    expect(grant.principals).toEqual([
      {
        kind: "project",
        projectId: "prj_grantstest",
        name: null,
        environments: ["preview"],
        teamId: null,
      },
    ]);
    // Kept as written, normalized: deduplicated, in permission order.
    expect(grant.can).toEqual({ "ci/": ["read", "post"] });
    expect(grant.by).toBe("board:client");
    expect((await app.grants()).some((one) => one.id === "g4")).toBe(true);

    expect((await app.revokeGrant("g4")).revoked).toBe(true);
    expect((await app.revokeGrant("g4")).revoked).toBe(false);
    expect((await app.grants()).some((one) => one.id === "g4")).toBe(false);

    // A revoked grant's number is never used again.
    const again = await app.createGrant({
      principals: [project()],
      can: { "ci/": ["post"] },
    });
    expect(again.grant.id).toBe("g5");
    await app.revokeGrant("g5");
  }, 120_000);

  test("keeps grants across a restart, a revoked starting grant included", async () => {
    const kept = await app.createGrant({
      principals: [project(["production", "preview"])],
      can: { "kept/": ["read"], "kept/hidden/": [] },
    });
    expect(kept.grant.can).toEqual({ "kept/": ["read"], "kept/hidden/": [] });
    expect((await app.revokeGrant("g3")).revoked).toBe(true);

    const restarted = mount(fixture.dir);
    const listed = await restarted.grants();
    expect(listed.map((one) => one.id)).toEqual(["g1", "g2", kept.grant.id]);
    const project0 = listed.at(-1)?.principals[0];
    expect(project0?.kind === "project" ? project0.environments : null).toEqual(
      ["production", "preview"],
    );
    const next = await restarted.createGrant({
      principals: [{ kind: "everyone" }],
      can: { "kept/elsewhere/": ["read"] },
    });
    expect(Number(next.grant.id.slice(1))).toBeGreaterThan(
      Number(kept.grant.id.slice(1)),
    );
    await restarted.revokeGrant(next.grant.id);
    await restarted.revokeGrant(kept.grant.id);
    // The restarted mount is the board's one writer from here on.
    app = restarted;
  }, 120_000);

  test("makes a batch all or none, in the order given", async () => {
    const before = (await app.grants()).map((one) => one.id);
    const refused = await errorOf(
      app.createGrants([
        { principals: [project()], can: { "batch/ci/": ["read"] } },
        { principals: [project()], can: { "batch/*/ci": ["post"] } },
      ]),
    );
    expect(refused.status).toBe(400);
    expect(refused.code).toBe("invalid_grant");
    expect((await app.grants()).map((one) => one.id)).toEqual(before);

    const { grants } = await app.createGrants([
      { principals: [{ kind: "everyone" }], can: { "batch/": [] } },
      { principals: [project()], can: { "batch/ci/": ["read"] } },
    ]);
    expect(grants.map((one) => one.principals[0]?.kind)).toEqual([
      "everyone",
      "project",
    ]);
    expect(new Set(grants.map((one) => one.id)).size).toBe(2);
    for (const one of [...grants].reverse()) await app.revokeGrant(one.id);
  }, 120_000);

  test("changes a grant by its ID: adds, removes, and refuses what it can't", async () => {
    const { grant } = await app.createGrant({
      principals: [project()],
      can: { "ci/": ["post"] },
    });
    const added = await app.updateGrant(grant.id, {
      add: [{ kind: "github", repository: "acme/ci" }, project(["production"])],
      can: { "ci/": ["read", "post"] },
    });
    expect(added.grant.id).toBe(grant.id);
    expect(added.grant.principals.map((one) => one.kind)).toEqual([
      "project",
      "github",
    ]);
    const merged = added.grant.principals[0];
    expect(merged?.kind === "project" ? merged.environments : null).toEqual([
      "production",
      "preview",
    ]);
    expect(added.grant.can).toEqual({ "ci/": ["read", "post"] });

    const removed = await app.updateGrant(grant.id, {
      remove: [{ kind: "project", project: "prj_grantstest" }],
    });
    expect(removed.grant.principals.map((one) => one.kind)).toEqual(["github"]);
    const notIn = await errorOf(
      app.updateGrant(grant.id, {
        remove: [{ kind: "project", project: "prj_grantstest" }],
      }),
    );
    expect([notIn.status, notIn.code]).toEqual([400, "not_in_grant"]);
    const empty = await errorOf(
      app.updateGrant(grant.id, {
        remove: [{ kind: "github", repository: "acme/ci" }],
      }),
    );
    expect([empty.status, empty.code]).toEqual([400, "grant_empty"]);
    const missing = await errorOf(
      app.updateGrant(`${grant.id}0`, { can: { "ci/": ["read"] } }),
    );
    expect([missing.status, missing.code]).toEqual([404, "grant_not_found"]);
    await app.revokeGrant(grant.id);
  }, 120_000);

  test("takes manage at * to list and explain others, and manage where a grant reaches to change it", async () => {
    const poster = app.as("poster", { can: "*=read,post" });
    expect((await errorOf(poster.grants())).status).toBe(403);
    expect(
      (
        await errorOf(
          poster.createGrant({
            principals: [project()],
            can: { "ci/": ["post"] },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await errorOf(
          poster.explain("ci/thread", { project: "prj_grantstest" }),
        )
      ).status,
    ).toBe(403);
    expect((await poster.explain("ci/thread")).grants).toEqual([]);

    const manager = app.as("manager", {
      can: "*=read,post,react,label,sync;inner/=all",
    });
    const made = await manager.createGrant({
      principals: [project()],
      can: { "inner/": ["read"] },
    });
    const outside = await errorOf(
      manager.createGrant({
        principals: [project()],
        can: { "ci/": ["read"] },
      }),
    );
    expect(outside.status).toBe(403);
    expect(
      (
        await errorOf(
          manager.updateGrant(made.grant.id, { can: { "ci/": ["read"] } }),
        )
      ).status,
    ).toBe(403);
    expect((await manager.revokeGrant(made.grant.id)).revoked).toBe(true);
  }, 120_000);

  test("explains what decides a channel for a named principal", async () => {
    const { grants } = await app.createGrants([
      {
        principals: [project(["production"])],
        can: { "x/": ["read", "post"] },
      },
      { principals: [{ kind: "everyone" }], can: { "x/closed/": [] } },
    ]);
    const shut = await app.explain("x/closed/thread", {
      project: "prj_grantstest",
      environment: "production",
    });
    expect(shut.pattern).toBe("x/closed/");
    expect(shut.over).toContain("x/");
    expect(shut.level).toBe("everyone");
    expect(shut.can).toEqual([]);
    const open = await app.explain("x/thread", {
      project: "prj_grantstest",
      environment: "production",
    });
    expect(open.level).toBe("principal");
    expect(open.grants.map((one) => one.id)).toEqual([grants[0]?.id]);
    expect(open.can).toEqual(["read", "post"]);
    for (const one of [...grants].reverse()) await app.revokeGrant(one.id);
  }, 120_000);

  test("refuses a person a grant they couldn't take back, unless they say lockMeOut", async () => {
    const lock = { principals: [{ kind: "everyone" }], can: { "lock/": [] } };
    const before = (await app.grants()).length;
    const refused = await asPerson(app, "alice", "POST", "/grants", lock);
    expect(refused.status).toBe(409);
    expect((refused.body.error as { code?: string } | undefined)?.code).toBe(
      "grant_lockout",
    );
    expect((await app.grants()).length).toBe(before);

    // A lock with the grant that keeps its maker in passes together.
    const together = await asPerson(app, "alice", "POST", "/grants/batch", {
      grants: [
        lock,
        {
          principals: [{ kind: "user", userId: "alice" }],
          can: { "lock/": "all" },
        },
      ],
    });
    expect(together.status).toBe(200);
    const made = (together.body.grants as { id: string }[]).map(
      (one) => one.id,
    );
    for (const id of [...made].reverse()) await app.revokeGrant(id);

    const anyway = await asPerson(app, "alice", "POST", "/grants", {
      ...lock,
      lockMeOut: true,
    });
    expect(anyway.status).toBe(200);
    await app.revokeGrant((anyway.body.grant as { id: string }).id);
  }, 120_000);

  test("moves a renamed channel's grant lines with it, and refuses a rename onto another grant's path", async () => {
    const { grants } = await app.createGrants([
      {
        principals: [project(["production"])],
        can: { "kept/channel": ["post"] },
      },
      { principals: [project(["preview"])], can: { "kept/": ["read"] } },
      {
        principals: [project(["preview"])],
        can: { "taken/": ["read", "post"] },
      },
    ]);
    const [own, folder] = grants;
    await app.createChannel("kept/channel");
    await app.renameChannel("kept/channel", "moved");
    const cans = async () => {
      const listed = await app.grants();
      return [own, folder].map(
        (made) => listed.find((one) => one.id === made?.id)?.can,
      );
    };
    expect(await cans()).toEqual([
      { moved: ["post"] },
      { "kept/": ["read"], "moved/": ["read"] },
    ]);
    const posts = await app.explain("moved", {
      project: "prj_grantstest",
      environment: "production",
    });
    expect(posts.pattern).toBe("moved");
    expect(posts.can).toEqual(["post"]);

    const refused = await errorOf(app.renameChannel("moved", "taken"));
    expect([refused.status, refused.code]).toEqual([409, "channel_granted"]);

    await app.renameChannel("moved", "kept/channel");
    expect(await cans()).toEqual([
      { "kept/channel": ["post"] },
      { "kept/": ["read"] },
    ]);
    for (const one of [...grants].reverse()) await app.revokeGrant(one.id);
  }, 180_000);

  test("grants that don't decode refuse, and never fall back to the open starting ones", async () => {
    const own = await createBdFixture();
    try {
      const before = mount(own.dir);
      await before.createGrant({
        principals: [project()],
        can: { "ci/": ["post"] },
      });
      const found = await own.run([
        "list",
        "--all",
        "--limit",
        "0",
        "--json",
        "--has-metadata-key",
        "bb.records",
      ]);
      const id = /"id":\s*"([^"]+)"/.exec(found.stdout)?.[1];
      if (id === undefined) throw new Error("no grants issue");
      const wrote = await own.run([
        "update",
        id,
        `--metadata=${JSON.stringify({ "bb.records": "torn" })}`,
        "--json",
      ]);
      expect(wrote.code).toBe(0);

      const answer = await asPerson(mount(own.dir), "ada", "GET", "/grants");
      expect(answer.status).toBeGreaterThanOrEqual(400);
    } finally {
      own.close();
    }
  }, 120_000);

  test("a slow first read never brings back a grant revoked meanwhile", async () => {
    const own = await createBdFixture();
    try {
      const store = createBoardStore({ dir: own.dir, timeoutMs: 120_000 });
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      const grants = createGrantRoutes({
        store: {
          ...store,
          rows: async (args, options) => {
            reads += 1;
            const first = reads === 1;
            const rows = await store.rows(args, options);
            if (first) await held;
            return rows;
          },
        },
      });
      const app = board({
        backend: {
          keeps: true,
          routes: [],
          ...grants.routes,
          trust: grants.trust,
          bind: (binding: BoardBinding) => store.bind(binding),
        } as unknown as Backend,
      });
      const slow = grants.trust.grants();
      while (reads === 0) await new Promise((r) => setTimeout(r, 5));
      expect((await app.revokeGrant("g3", { lockMeOut: true })).revoked).toBe(
        true,
      );
      release();
      await slow;
      const now = await grants.trust.grants();
      expect(now.map((grant) => grant.id)).not.toContain("g3");
    } finally {
      own.close();
    }
  }, 120_000);
});
