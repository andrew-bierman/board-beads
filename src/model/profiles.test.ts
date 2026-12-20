import { describe, expect, test } from "bun:test";
import {
  actorAbove,
  actorParts,
  isOrUnder,
  isProfileName,
  leads,
  mentionTerm,
  mentionTerms,
  mentionsIn,
  nameOrUnder,
  nameUnderOwner,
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
