import { describe, expect, test } from "bun:test";
import {
  BR_LABEL_MAX,
  decodeBrLabel,
  encodeBrLabel,
  fitsBrLabel,
} from "../bd/br/labels.ts";
import {
  emptyActorAssignments,
  mapPrincipal,
  principalForSlug,
} from "./actors.ts";
import {
  compareThreadBoundary,
  decodeEventCursor,
  decodeOlderCursor,
  encodeOlderCursor,
} from "./cursors.ts";
import { createLabels, guardLabelWrite } from "./labels.ts";
import { deriveTitle, issueToMessage } from "./message.ts";
import {
  applyReaction,
  createMetadataCodec,
  initialMessageMeta,
  METADATA_BYTE_LIMIT,
} from "./metadata.ts";
import {
  encodeActorCursor,
  mentionsIn,
  mentionTerms,
  pageActors,
} from "./profiles.ts";

describe("model hot-path parity", () => {
  test("deriveTitle respects code-point boundaries for emoji and ASCII", () => {
    expect(deriveTitle("   \n\t  ")).toBe("board message");
    expect(deriveTitle("hello   world\nagain")).toBe("hello world again");
    const exact72Ascii = "a".repeat(72);
    expect(deriveTitle(exact72Ascii)).toBe(exact72Ascii);
    expect(deriveTitle("a".repeat(73))).toBe(`${exact72Ascii}…`);

    const exact72Emoji = "😀".repeat(72);
    expect(exact72Emoji.length).toBe(144);
    expect(deriveTitle(exact72Emoji)).toBe(exact72Emoji);
    expect(deriveTitle("😀".repeat(73))).toBe(`${exact72Emoji}…`);
  });

  test("metadata codec enforces UTF-8 byte limit for multi-byte payloads and round-trips", () => {
    const codec = createMetadataCodec({ namespace: "custom" });
    const base = initialMessageMeta({
      channel: "ops",
      thread: "m-1",
      origin: { kind: "test", tags: ["a", "b"] },
      attachments: [
        { id: "f-1", name: "log.txt", type: "text/plain", size: 42 },
      ],
      schedule: { id: "s-1", n: 3 },
      links: [
        {
          url: "https://example.com/1",
          message: "m-0",
          snapshot: {
            author: "alice",
            text: "hi",
            createdAt: "2026-01-01T00:00:00Z",
            files: [
              {
                name: "pic.png",
                url: null,
                attachment: {
                  id: "f-2",
                  name: "pic.png",
                  type: "image/png",
                  size: 100,
                },
              },
            ],
          },
          unavailable: null,
        },
      ],
    });
    const encoded = codec.encodeMessage(base);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = codec.decode(encoded.value);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok || decoded.value.role !== "message") return;
    expect(decoded.value).toEqual(base);

    // Multi-byte UTF-8 string whose .length * 3 exceeds METADATA_BYTE_LIMIT
    // while its actual UTF-8 byte size stays under the limit, then exceeds it.
    const under = initialMessageMeta({
      channel: "ops",
      thread: "m-2",
      origin: "a".repeat(25_000),
    });
    expect(codec.encodeMessage(under).ok).toBe(true);

    const over = initialMessageMeta({
      channel: "ops",
      thread: "m-3",
      origin: "€".repeat(Math.ceil(METADATA_BYTE_LIMIT / 3)),
    });
    const overRes = codec.encodeMessage(over);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.error.code).toBe("metadata_too_large");
      expect(overRes.error.bytes).toBeGreaterThan(METADATA_BYTE_LIMIT);
    }
  });

  test("applyReaction preserves immutability and deletes empty emoji keys", () => {
    const m0 = initialMessageMeta({ channel: "ops", thread: "m-1" });
    const m1 = applyReaction(m0, "thumbsup", "u1");
    expect(m1.version).toBe(2);
    expect(m1.reactions).toEqual({ thumbsup: ["u1"] });
    expect(m0.reactions).toEqual({});

    // Duplicate add is a no-op returning the same reference.
    expect(applyReaction(m1, "thumbsup", "u1")).toBe(m1);

    const m2 = applyReaction(m1, "thumbsup", "u2");
    expect(m2.reactions).toEqual({ thumbsup: ["u1", "u2"] });

    const m3 = applyReaction(m2, "thumbsup", "u1", true);
    expect(m3.reactions).toEqual({ thumbsup: ["u2"] });

    const m4 = applyReaction(m3, "thumbsup", "u2", true);
    expect(m4.reactions).toEqual({});
    expect(Object.hasOwn(m4.reactions, "thumbsup")).toBe(false);
  });

  test("issueToMessage fast-paths blocksOf and preserves real json# blocks and __proto__ labels/reactions", () => {
    const codec = createMetadataCodec();
    const labels = createLabels();
    const meta = initialMessageMeta({ channel: "ops", thread: "m-1" });
    const metaWithReactions = {
      ...meta,
      reactions: {
        empty: [],
        fire: ["u1"],
      },
    };
    const encoded = codec.encodeMessage(metaWithReactions);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const plain = issueToMessage(
      {
        id: "m-1",
        description: "```ts\nconst x = 1;\n```",
        metadata: encoded.value,
      },
      {
        codec,
        labels,
        authorFor: () => null,
        bdLabels: ["bb.seq=1", "color=blue", "__proto__=safe"],
      },
    );
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(plain.value.blocks).toEqual([]);
    expect(plain.value.reactions).toEqual({ fire: ["u1"] });
    expect(plain.value.labels.color).toBe("blue");
    expect(Object.hasOwn(plain.value.labels, "__proto__")).toBe(true);
    expect(plain.value.labels["__proto__"]).toBe("safe");

    const withBlock = issueToMessage(
      {
        id: "m-1",
        description: '```json#git-commit@1\n{"sha":"abc123"}\n```',
        metadata: encoded.value,
      },
      { codec, labels, authorFor: () => null, bdLabels: [] },
    );
    expect(withBlock.ok).toBe(true);
    if (!withBlock.ok) return;
    expect(withBlock.value.blocks).toEqual([
      { schema: "git-commit", version: 1, data: { sha: "abc123" } },
    ]);
  });

  test("mentionTerms, mentionsIn, and pageActors fast-paths match exact protocol semantics", () => {
    expect(mentionTerms("no mentions here")).toEqual([]);
    expect(mentionTerms("`@alice` ```\n@bob\n```")).toEqual([]);
    expect(mentionTerms("hi @Alice and @[vercel:user:u_1+claude]")).toEqual([
      "vercel:user:u_1+claude",
      "alice",
    ]);
    expect(mentionsIn("plain text", { terms: ["alice"], prefixes: [] })).toBe(
      false,
    );
    expect(mentionsIn("hi @alice", { terms: [], prefixes: [] })).toBe(false);
    expect(mentionsIn("hi @alice", { terms: ["alice"], prefixes: [] })).toBe(
      true,
    );

    const actors = [
      { id: "u:2", handle: "bob" },
      { id: "u:1", handle: "alice" },
      { id: "u:3", handle: "carol" },
    ];
    const p1 = pageActors(actors, { limit: 2 });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.actors.map((a) => a.handle)).toEqual(["alice", "bob"]);
    expect(p1.next).toBe(encodeActorCursor("u:2"));

    const p2 = pageActors(actors, { limit: 2, after: p1.next ?? undefined });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.actors.map((a) => a.handle)).toEqual(["carol"]);
    expect(p2.next).toBeNull();

    expect(pageActors(actors, { limit: 2, after: "bad" })).toEqual({
      ok: false,
      code: "invalid_cursor",
    });
  });

  test("labels guards sort deterministically and reject invalid label syntax", () => {
    const labels = createLabels();
    expect(labels.guardCallerLabels({})).toEqual({ ok: true });
    expect(labels.guardCallerLabels({ z: "1", "bb.bad": "2" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "bb.bad" },
    });
    expect(labels.toBdLabels({})).toEqual([]);
    expect(labels.toBdLabels({ b: "2", a: "" })).toEqual(["a", "b=2"]);
    expect(guardLabelWrite(labels, { set: { "-flag": "1" } })).not.toBeNull();
    expect(guardLabelWrite(labels, { set: { ok: "a,b" } })).not.toBeNull();
    expect(
      guardLabelWrite(labels, { set: { ["__proto__"]: "x" } }),
    ).not.toBeNull();

    // Custom namespace containing `=` still filters own labels accurately.
    const eqNs = createLabels({ namespace: "ns=1" });
    expect(eqNs.fromBdLabels(["ns=1.internal=secret", "ns=1=keep"])).toEqual({
      ns: "1=keep",
    });
  });

  test("br label lookup-table codec and fitsBrLabel handle ASCII, UTF-8, and invalid escapes identically", () => {
    const samples = [
      "plain:label-1",
      "bb.channel=general",
      "board.author.wake=always",
      "__proto__=x",
      "emoji=🚀_é_爱",
    ];
    for (const s of samples) {
      const encoded = encodeBrLabel(s);
      expect(decodeBrLabel(encoded)).toBe(s);
      expect(fitsBrLabel(s)).toBe(encoded.length <= BR_LABEL_MAX);
    }
    expect(fitsBrLabel(`${"a".repeat(BR_LABEL_MAX - 12)}🚀`)).toBe(true);
    expect(fitsBrLabel(`${"a".repeat(BR_LABEL_MAX - 11)}🚀`)).toBe(false);
    expect(decodeBrLabel("foreign_trailing_")).toBe("foreign_trailing_");
    expect(decodeBrLabel("foreign_UP")).toBe("foreign_UP");
    expect(decodeBrLabel("bad_c3_28")).toBe("bad_c3_28");
  });

  test("principalForSlug WeakMap index resolves O(1), propagates across mapPrincipal, and self-heals mutations", () => {
    const r1 = mapPrincipal(emptyActorAssignments, "vercel:user:alice");
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const r2 = mapPrincipal(r1.value.assignments, "vercel:user:bob");
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    expect(principalForSlug(r2.value.assignments, r1.value.slug)).toBe(
      "vercel:user:alice",
    );
    expect(principalForSlug(r2.value.assignments, r2.value.slug)).toBe(
      "vercel:user:bob",
    );
    expect(principalForSlug(r2.value.assignments, "missing-slug")).toBeNull();

    // Even if a caller mutates principals in-place keeping the same key count, self-heal resolves accurately.
    const mutable = {
      principals: { a: "slug-a", b: "slug-b" } as Record<string, string>,
    };
    expect(principalForSlug(mutable, "slug-a")).toBe("a");
    mutable.principals.a = "slug-a2";
    expect(principalForSlug(mutable, "slug-a")).toBeNull();
    expect(principalForSlug(mutable, "slug-a2")).toBe("a");
  });

  test("compareThreadBoundary and cursor decoders preserve exact ordering with cached timestamps", () => {
    const boundaries = [
      { updated_at: "2026-12-30T10:00:00.000Z", id: "bd-2" },
      { updated_at: "2026-12-30T10:00:00Z", id: "bd-1" },
      { updated_at: "2026-12-30T09:59:59.999Z", id: "bd-9" },
    ];
    boundaries.sort(compareThreadBoundary);
    expect(boundaries.map((b) => b.id)).toEqual(["bd-9", "bd-1", "bd-2"]);

    const cursor = encodeOlderCursor(boundaries[1]!);
    expect(decodeOlderCursor(cursor)).toEqual({
      ok: true,
      value: boundaries[1]!,
    });
    expect(decodeEventCursor("0")).toEqual({ ok: true, value: 0 });
    expect(decodeEventCursor("42")).toEqual({ ok: true, value: 42 });
    expect(decodeEventCursor("01").ok).toBe(false);
  });
});
