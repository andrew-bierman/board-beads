import { describe, expect, test } from "bun:test";
import {
  actorAbove,
  actorParts,
  decodeActorCursor,
  encodeActorCursor,
  isOrUnder,
  isProfileName,
  leads,
  mentionTerm,
  mentionTerms,
  mentionsIn,
  nameOrUnder,
  nameUnderOwner,
  pageActors,
  profileAbove,
  profileShownName,
  underPrefix,
  wroteAsAuthor,
} from "./profiles.ts";

describe("profile paths and hierarchy", () => {
  test("validates single-segment and nested profile paths", () => {
    expect(isProfileName("claude")).toBeTrue();
    expect(isProfileName("claude/812")).toBeTrue();
    expect(isProfileName("ink/w-7k3p2q/msg_0e6d3fc9_1")).toBeTrue();
    expect(isProfileName("812")).toBeFalse();
    expect(isProfileName("claude/run_")).toBeFalse();
    expect(isProfileName("")).toBeFalse();
    expect(isProfileName("a".repeat(129))).toBeFalse();
  });

  test("resolves parent profiles and ancestor actors", () => {
    expect(actorParts("vercel:user:u1")).toEqual({
      principal: "vercel:user:u1",
      profile: null,
    });
    expect(actorParts("vercel:user:u1+claude/812")).toEqual({
      principal: "vercel:user:u1",
      profile: "claude/812",
    });
    expect(profileAbove("claude")).toBeNull();
    expect(profileAbove("claude/812")).toBe("claude");
    expect(profileAbove("claude/812/sub")).toBe("claude/812");
    expect(profileAbove("slack:user:U1")).toBeNull();
    expect(actorAbove("vercel:user:u1+claude/812")).toBe(
      "vercel:user:u1+claude",
    );
    expect(actorAbove("vercel:user:u1+claude")).toBeNull();
    expect(profileShownName("Claude/812")).toBe("Claude");
  });

  test("underPrefix, leads, and isOrUnder exclude platform users under profiles", () => {
    expect(underPrefix("vercel:user:u1")).toBe("vercel:user:u1+");
    expect(underPrefix("vercel:user:u1+claude")).toBe("vercel:user:u1+claude/");
    expect(underPrefix("vercel:user:u1+slack:user:U1")).toBeNull();

    expect(isOrUnder("vercel:user:u1", "vercel:user:u1+claude/812")).toBeTrue();
    expect(
      isOrUnder("vercel:user:u1+claude", "vercel:user:u1+claude/812"),
    ).toBeTrue();
    expect(
      isOrUnder("vercel:user:u1+claude/812", "vercel:user:u1+claude"),
    ).toBeFalse();
    expect(
      leads("vercel:user:u1+claude/", "vercel:user:u1+claude/slack:U1"),
    ).toBeFalse();
  });

  test("nameOrUnder and nameUnderOwner", () => {
    expect(nameOrUnder("julian/claude")).toEqual({
      name: "julian/claude",
      under: false,
    });
    expect(nameOrUnder("julian/claude/")).toEqual({
      name: "julian/claude",
      under: true,
    });
    expect(nameUnderOwner("julian/claude")).toBe("claude");
    expect(nameUnderOwner("julian/claude/812")).toBeNull();
    expect(nameUnderOwner("julian")).toBeNull();
  });

  test("wroteAsAuthor enforces downward-only profile ownership", () => {
    const principal = {
      actorId: "vercel:user:u1",
      principalId: "vercel:user:u1",
      profile: null,
    };
    const above = {
      actorId: "vercel:user:u1+claude",
      principalId: "vercel:user:u1",
      profile: "claude",
    };
    const under = {
      actorId: "vercel:user:u1+claude/812",
      principalId: "vercel:user:u1",
      profile: "claude/812",
    };
    const sibling = {
      actorId: "vercel:user:u1+codex",
      principalId: "vercel:user:u1",
      profile: "codex",
    };

    const byUpper = {
      actor: "slug-upper",
      principal: "vercel:user:u1",
      profile: "claude",
    };
    const byLower = {
      actor: "slug-lower",
      principal: "vercel:user:u1",
      profile: "claude/812",
    };

    expect(wroteAsAuthor(byUpper, principal)).toBeTrue();
    expect(wroteAsAuthor(byLower, principal)).toBeTrue();
    expect(wroteAsAuthor(byUpper, above)).toBeTrue();
    expect(wroteAsAuthor(byLower, above)).toBeTrue();
    expect(wroteAsAuthor(byLower, under)).toBeTrue();
    expect(wroteAsAuthor(byUpper, under)).toBeFalse();
    expect(wroteAsAuthor(byUpper, sibling)).toBeFalse();
    expect(wroteAsAuthor(byLower, sibling)).toBeFalse();
  });
});

describe("mention extraction and matching", () => {
  test("extracts exact actor IDs and typed handles outside code", () => {
    expect(
      mentionTerms(
        "hi @[board:client+bot] and @Ada/Claude, not `@ignored` or ```\n@fenced\n```",
      ),
    ).toEqual(["board:client+bot", "ada/claude"]);
  });

  test("matches exact terms and trailing-slash prefixes without matching sync keys", () => {
    expect(mentionTerm("Ada/Claude")).toBe("ada/claude");
    expect(mentionTerm("board:client+Bot")).toBe("board:client+Bot");
    expect(
      mentionsIn("look @[board:client+bot1]", {
        terms: ["board:client"],
        prefixes: ["board:client+"],
      }),
    ).toBeTrue();
    expect(
      mentionsIn("look @[board:client+bot1]", {
        terms: ["board:client"],
        prefixes: [],
      }),
    ).toBeFalse();
    expect(
      mentionsIn("look @[board:client+agent/slack:U1]", {
        terms: [],
        prefixes: ["board:client+agent/"],
      }),
    ).toBeFalse();
  });
});

describe("actor directory pagination and filtering", () => {
  const directory = [
    { id: "vercel:user:u1", handle: "julian" },
    { id: "vercel:user:u1+claude", handle: "julian/claude" },
    { id: "vercel:user:u1+claude/812", handle: "julian/claude/812" },
    { id: "vercel:user:u2", handle: "ada" },
    { id: "vercel:user:u2+claude", handle: "ada/claude" },
  ];

  test("pages by handle, hiding nested profiles unless prefix passes parent /", () => {
    const p1 = pageActors(directory, { limit: 2 });
    expect(p1.ok).toBeTrue();
    if (!p1.ok) return;
    expect(p1.actors.map((a) => a.handle)).toEqual(["ada", "ada/claude"]);
    expect(p1.next).not.toBeNull();

    const p2 = pageActors(directory, { limit: 2, after: p1.next ?? undefined });
    expect(p2.ok).toBeTrue();
    if (!p2.ok) return;
    expect(p2.actors.map((a) => a.handle)).toEqual(["julian", "julian/claude"]);
    expect(p2.next).toBeNull();

    const under = pageActors(directory, {
      prefix: "julian/claude/",
      limit: 10,
    });
    expect(under.ok).toBeTrue();
    if (!under.ok) return;
    expect(under.actors.map((a) => a.id)).toEqual([
      "vercel:user:u1+claude/812",
    ]);

    const beside = pageActors(directory, {
      prefix: "julian/claude",
      limit: 10,
    });
    expect(beside.ok).toBeTrue();
    if (!beside.ok) return;
    expect(beside.actors.map((a) => a.id)).toEqual(["vercel:user:u1+claude"]);
  });

  test("filters by id, handle (case-insensitive), and bare name", () => {
    const byId = pageActors(directory, {
      id: ["vercel:user:u1+claude/812"],
      limit: 10,
    });
    expect(byId.ok && byId.actors.map((a) => a.id)).toEqual([
      "vercel:user:u1+claude/812",
    ]);

    const byHandle = pageActors(directory, {
      handle: ["JULIAN/CLAUDE/812"],
      limit: 10,
    });
    expect(byHandle.ok && byHandle.actors.map((a) => a.id)).toEqual([
      "vercel:user:u1+claude/812",
    ]);

    const byBare = pageActors(directory, { bare: ["CLAUDE"], limit: 10 });
    expect(byBare.ok && byBare.actors.map((a) => a.handle)).toEqual([
      "ada/claude",
      "julian/claude",
    ]);
  });

  test("cursor round-trips and unknown cursor answers invalid_cursor", () => {
    expect(decodeActorCursor(encodeActorCursor("vercel:user:u1+claude"))).toBe(
      "vercel:user:u1+claude",
    );
    expect(pageActors(directory, { after: "not-a-cursor", limit: 10 })).toEqual(
      { ok: false, code: "invalid_cursor" },
    );
  });
});
