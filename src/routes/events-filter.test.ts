import { describe, expect, test } from "bun:test";
import { FULL_ACCESS } from "@vercel/board/access";
import {
  compileByFilter,
  compileMentionsFilter,
  matchesByFilter,
  matchesMentionsFilter,
  type CallerFilterContext,
} from "./events.ts";

const ctx: CallerFilterContext = {
  actorId: "board:principal:alice",
  handle: "alice",
  access: FULL_ACCESS,
  cards: [
    {
      actor: "board:principal:alice",
      actorId: "board:principal:alice",
      principal: "board:principal:alice",
      profile: null,
      kind: "human",
      handle: "alice",
      name: "Alice",
      avatar: null,
    },
    {
      actor: "board:principal:alice+bot",
      actorId: "board:principal:alice+bot",
      principal: "board:principal:alice",
      profile: "bot",
      kind: "agent",
      handle: "alice/bot",
      name: "Alice Bot",
      avatar: null,
    },
    {
      actor: "board:principal:bob",
      actorId: "board:principal:bob",
      principal: "board:principal:bob",
      profile: null,
      kind: "human",
      handle: "bob",
      name: "Bob",
      avatar: null,
    },
  ],
};

describe("precompiled event/search filters", () => {
  test("compileByFilter matches exact, me, and subtree (under) filters identically to matchesByFilter", () => {
    const me = compileByFilter("me", ctx);
    const aliceBy = {
      actor: "board:principal:alice",
      principal: "board:principal:alice",
      profile: null,
    };
    const botBy = {
      actor: "board:principal:alice+bot",
      principal: "board:principal:alice",
      profile: "bot",
    };
    const bobBy = {
      actor: "board:principal:bob",
      principal: "board:principal:bob",
      profile: null,
    };

    expect(me(aliceBy, "alice")).toBe(
      matchesByFilter("me", aliceBy, "alice", ctx),
    );
    expect(me(aliceBy, "alice")).toBe(true);
    expect(me(bobBy, "bob")).toBe(false);
    expect(me(null, undefined)).toBe(false);

    const underAlice = compileByFilter("alice/", ctx);
    expect(underAlice(aliceBy, "alice")).toBe(true);
    expect(underAlice(botBy, "alice/bot")).toBe(true);
    expect(underAlice(bobBy, "bob")).toBe(false);
    expect(underAlice(null, "alice/sub")).toBe(true);
    expect(underAlice(null, "alice2/sub")).toBe(false);
  });

  test("compileMentionsFilter matches exact, me, and subtree mentions identically to matchesMentionsFilter", () => {
    const me = compileMentionsFilter("@me", ctx);
    expect(me("hey @alice check this")).toBe(
      matchesMentionsFilter("@me", "hey @alice check this", ctx),
    );
    expect(me("hey @alice check this")).toBe(true);
    expect(me("no mentions here")).toBe(false);

    const underAlice = compileMentionsFilter("alice/", ctx);
    expect(underAlice("ping @alice/bot please")).toBe(true);
    expect(underAlice("ping @alice please")).toBe(true);
    expect(underAlice("ping @bob please")).toBe(false);
  });
});
