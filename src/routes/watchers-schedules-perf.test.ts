import { describe, expect, test } from "bun:test";
import type { BoardEventView, MessageView } from "@vercel/board";
import { compileTail, tailMatches, words } from "./watchers/tails.ts";

function samplePostedEvent(
  overrides: Partial<MessageView> = {},
): BoardEventView {
  const message: MessageView = {
    id: "bd-msg-2",
    channel: "eng/infra",
    text: "Deploying @[board:client:ops+deploy] fix for latency!",
    re: "bd-root-1",
    replyTo: null,
    thread: "bd-root-1",
    labels: { env: "prod" },
    reactions: {},
    by: {
      actor: "board:client:alice+ci",
      principal: "board:client:alice",
      profile: "ci",
    },
    noSync: false,
    origin: null,
    from: null,
    createdAt: "2026-12-30T00:00:00.000Z",
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    blocks: [],
    version: 1,
    revision: 1,
    author: {
      kind: "agent",
      handle: "Alice/CI",
      name: "Alice CI",
      avatar: null,
    },
    ...overrides,
  };
  return {
    type: "message.posted",
    cursor: "42",
    message,
    payload: {
      id: message.id,
      thread: message.thread,
      channel: message.channel,
      text: message.text,
      by: message.by,
    },
  } as unknown as BoardEventView;
}

describe("watchers/tails pre-compiled matching", () => {
  test("words tokenizes quoted arguments and backslash escapes cleanly", () => {
    expect(
      words(`eng/ --text "deploy \\"now\\"" --label env=prod|stage`),
    ).toEqual(["eng/", "--text", 'deploy "now"', "--label", "env=prod|stage"]);
  });

  test("pre-compiled channel prefix, --by, --mentions, --text, --label, and --source match accurately", () => {
    const tail = compileTail(
      "eng/ --re #bd-root-1 --by @alice/ --mentions @board:client:ops/ --text LATENCY --label env=prod|stage --label team=core --source board",
    );
    const event = samplePostedEvent();
    expect(tailMatches(tail, event, { team: "core" })).toBe(true);
    expect(tailMatches(tail, event, { team: "other" })).toBe(false);
    expect(tailMatches(compileTail("sales/"), event, { team: "core" })).toBe(
      false,
    );
    expect(
      tailMatches(
        compileTail("eng --text latency"),
        samplePostedEvent({ channel: "eng" }),
        {},
      ),
    ).toBe(true);
    expect(
      tailMatches(
        compileTail("eng/ --text latency"),
        samplePostedEvent({ channel: "eng" }),
        {},
      ),
    ).toBe(true);
  });

  test("compileTail rejects --mentions me and unknown flags at register time", () => {
    expect(() => compileTail("--mentions @me")).toThrow(/has no "me"/);
    expect(() => compileTail("--bogus 1")).toThrow(/--bogus isn't a filter/);
  });
});
