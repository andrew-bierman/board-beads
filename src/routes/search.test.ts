import { afterAll, describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import {
  type BdFixture,
  createBdFixture,
} from "../../test/helpers/bd-fixture.ts";
import { beads } from "../backend.ts";

/**
 * The `threads` read as a search — text, mentions, author, origin, channel
 * patterns, every channel, paging, and `after` — against a real fixture
 * tracker mounted under `board()`. No mocks.
 */
describe("threads search (real bd, mounted through board())", () => {
  let fixture: BdFixture;
  let team: Board;

  afterAll(() => {
    fixture?.close();
  });

  const ids = (page: { threads: { message: { id: string } }[] }): string[] =>
    page.threads.map((t) => t.message.id);
  const sorted = (values: string[]): string[] => [...values].sort();

  test("boots the fixture and mounts beads({ dir }) under board()", async () => {
    fixture = await createBdFixture();
    team = board({ backend: beads({ dir: fixture.dir, timeoutMs: 120_000 }) });
  }, 180_000);

  test("text matches case-insensitively and literally, as messages read now", async () => {
    const literal = await team.post("srch", "Deploy FAILED at 100% on a_b");
    const lookalike = await team.post("srch", "deploy failed at 1000 on axb");
    await team.reply(lookalike.id, { text: "a reply that says Crème Brûlée" });
    const gone = await team.post("srch", "a message about zebras");
    const found = async (text: string): Promise<string[]> =>
      sorted(ids(await team.threads({ channel: "srch", text })));

    expect(await found("DEPLOY failed")).toEqual(
      sorted([literal.id, lookalike.id]),
    );
    expect(await found("100%")).toEqual([literal.id]);
    expect(await found("a_b")).toEqual([literal.id]);
    expect(await found("crème BRÛLÉE")).toEqual([lookalike.id]);
    expect(await found("zebras")).toEqual([gone.id]);

    await team.edit(lookalike.id, "deploy fixed");
    await team.delete(gone.id);
    expect(await found("1000")).toEqual([]);
    expect(await found("deploy fixed")).toEqual([lookalike.id]);
    expect(await found("zebras")).toEqual([]);
  }, 300_000);

  test("mentions: a name alone, or with a trailing / what is under it", async () => {
    const a = await team.post("ment", "mention A");
    await team.reply(a.id, { text: "@pqm/agent please look at pqk" });
    const b = await team.post("ment", "@pqm hello");
    await team.post("ment", "`@pqm` in code");
    const found = async (
      filters: Parameters<Board["threads"]>[0],
    ): Promise<string[]> =>
      sorted(ids(await team.threads({ channel: "ment", ...filters })));

    expect(await found({ mentions: "pqm" })).toEqual([b.id]);
    expect(await found({ mentions: "pqm/" })).toEqual(sorted([a.id, b.id]));
    expect(await found({ mentions: "pqm/agent" })).toEqual([a.id]);
    expect(await found({ mentions: "pqmx/" })).toEqual([]);
    expect(await found({ mentions: "pqm/", text: "pqk" })).toEqual([a.id]);
    expect(await found({ mentions: "pqm", text: "pqk" })).toEqual([]);
  }, 300_000);

  test("by, from, and labels on the matching message or its root", async () => {
    const root = await team.post("parity", {
      text: "parity root",
      labels: { kind: "parity" },
    });
    const held = await team.reply(root.id, { text: "pqa in a reply" });
    const found = async (
      filters: Parameters<Board["threads"]>[0],
    ): Promise<string[]> =>
      ids(await team.threads({ channel: "parity", text: "pqa", ...filters }));

    expect(await found({ by: held.by.actor })).toEqual([root.id]);
    expect(await found({ by: "me" })).toEqual([root.id]);
    expect(await found({ by: "nobody-here" })).toEqual([]);
    expect(await found({ from: "board" })).toEqual([root.id]);
    expect(await found({ from: "slack" })).toEqual([]);
    expect(await found({ label: ["kind=nope|parity"] })).toEqual([root.id]);
    expect(await found({ label: ["kind=nope"] })).toEqual([]);
  }, 300_000);

  test("a pattern reads every channel under it, and no channel reads them all", async () => {
    const top = await team.post("pat", "pqt at the top");
    const child = await team.post("pat/sub", "pqt under");
    const elsewhere = await team.post("patter", "pqt elsewhere");
    const found = async (
      filters: Parameters<Board["threads"]>[0],
    ): Promise<string[]> =>
      sorted(ids(await team.threads({ text: "pqt", ...filters })));

    expect(await found({ channel: "pat/" })).toEqual(
      sorted([top.id, child.id]),
    );
    expect(await found({ channel: "pat/sub/" })).toEqual([child.id]);
    expect(await found({})).toEqual(sorted([top.id, child.id, elsewhere.id]));
    // A pattern with no text filter lists every thread under it.
    expect(ids(await team.threads({ channel: "pat/" }))).toContain(top.id);
  }, 300_000);

  test("re holds a read to the message it names: a reply alone, a root its thread", async () => {
    const root = await team.post("reread", "a root");
    const x = await team.reply(root.id, { text: "pqr in X" });
    const y = await team.reply(root.id, { text: "other" });
    expect(ids(await team.threads({ re: x.id, text: "pqr" }))).toEqual([
      root.id,
    ]);
    expect(ids(await team.threads({ re: y.id, text: "pqr" }))).toEqual([]);
    expect(ids(await team.threads({ re: root.id, text: "pq" }))).toEqual([
      root.id,
    ]);
  }, 300_000);

  test("pages list each thread once, newest first, through older", async () => {
    const a = await team.post("paging", "paging A");
    await team.reply(a.id, { text: "pqp in A" });
    await team.reply(a.id, { text: "never mind" });
    const b = await team.post("paging", "pqp in B");
    const c = await team.post("paging", "pqp in C");
    await team.reply(b.id, { text: "pqp again" });

    const seen: string[] = [];
    let before: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await team.threads({
        channel: "paging",
        text: "pqp",
        limit: 1,
        ...(before === undefined ? {} : { before }),
      });
      expect(page.threads.length).toBeLessThanOrEqual(1);
      seen.push(...ids(page));
      if (!page.older) break;
      before = page.older;
    }
    // Activity order: B (newest reply), then C, then A.
    expect(seen).toEqual([b.id, c.id, a.id]);
  }, 300_000);

  test("after lists threads active since a message, oldest first, and reads on from its cursor", async () => {
    await team.post("since", "pqf before");
    const a = await team.post("since", "pqf in A");
    const b = await team.post("since", "pqf in B");
    await team.reply(a.id, { text: "unrelated" });
    await team.post("since", "nothing here");

    const first = await team.threads({
      channel: "since",
      text: "pqf",
      after: a.id,
    });
    expect(ids(first)).toEqual([b.id, a.id]);
    expect(
      ids(
        await team.threads({
          channel: "since",
          text: "pqf",
          after: a.id,
          limit: 1,
        }),
      ),
    ).toEqual([b.id]);

    await team.reply(b.id, { text: "unrelated again" });
    const next = await team.threads({
      channel: "since",
      text: "pqf",
      after: first.cursor,
    });
    expect(ids(next)).toEqual([b.id]);
    const last = await team.threads({
      channel: "since",
      text: "pqf",
      after: next.cursor,
    });
    expect(ids(last)).toEqual([]);
  }, 300_000);
});
