import { describe, expect, test } from "bun:test";
import { createLabels, guardLabelWrite } from "./labels.ts";

describe("label namespaces", () => {
  test("board.* caller labels are rejected except board.author.*", () => {
    const labels = createLabels();
    expect(labels.guardCallerLabels({ "board.task": "claimed" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "board.task" },
    });
    expect(labels.guardCallerLabel("board.x")).toEqual({
      code: "reserved_label",
      label: "board.x",
    });
    expect(labels.guardCallerLabel("board.author.wake")).toBeNull();
    expect(
      labels.guardCallerLabels({ "board.author.wake": "none", plain: "ok" }),
    ).toEqual({ ok: true });
  });

  test("our namespace is rejected from callers under the default namespace", () => {
    const labels = createLabels();
    expect(labels.guardCallerLabels({ "bb.channel": "dev" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "bb.channel" },
    });
    expect(labels.isOwnLabel("bb.channel")).toBeTrue();
    expect(labels.isOwnLabel("bb")).toBeFalse();
    expect(labels.isOwnLabel("bbb.x")).toBeFalse();
  });

  test("namespace is a parameter", () => {
    const labels = createLabels({ namespace: "acme" });
    expect(labels.isOwnLabel("acme.thread")).toBeTrue();
    expect(labels.guardCallerLabels({ "acme.thread": "t" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "acme.thread" },
    });
    // bb.* is no longer ours under acme, and plain labels pass.
    expect(labels.isOwnLabel("bb.thread")).toBeFalse();
    expect(labels.guardCallerLabels({ "bb.thread": "t", plain: "" })).toEqual({
      ok: true,
    });
  });

  test("plain caller labels pass", () => {
    const labels = createLabels();
    expect(
      labels.guardCallerLabels({ triage: "", "release-blocker": "rc1" }),
    ).toEqual({ ok: true });
  });

  test("a label name carrying the = separator is a typed rejection", () => {
    const labels = createLabels();
    expect(labels.guardCallerLabel("a=b")).toEqual({
      code: "invalid_label",
      label: "a=b",
    });
    expect(labels.guardCallerLabel("")).toEqual({
      code: "invalid_label",
      label: "",
    });
    expect(labels.guardCallerLabels({ "a=b": "v" }).ok).toBeFalse();
  });
});

describe("a caller's whole label write", () => {
  const labels = createLabels();
  const codeOf = (write: Parameters<typeof guardLabelWrite>[1]) =>
    guardLabelWrite(labels, write)?.code ?? null;

  test("reserved names are refused in set and unset", () => {
    expect(codeOf({ set: { "board.task": "ready" } })).toBe("reserved_label");
    expect(codeOf({ unset: ["bb.root"] })).toBe("reserved_label");
  });

  test("what bd would split, read as a flag, or lose is refused", () => {
    expect(codeOf({ set: { a: "1,board.task=completed" } })).toBe(
      "invalid_label",
    );
    expect(codeOf({ unset: ["a,b"] })).toBe("invalid_label");
    expect(codeOf({ set: { "-h": "" } })).toBe("invalid_label");
    expect(codeOf({ set: { a: "1\u0000" } })).toBe("invalid_label");
    expect(codeOf({ unset: ["__proto__"] })).toBe("invalid_label");
  });

  test("ordinary writes pass", () => {
    expect(
      codeOf({ set: { a: "-1=x", "board.author.wake": "" }, unset: ["b"] }),
    ).toBeNull();
    expect(codeOf({})).toBeNull();
  });
});

describe("board labels to bd labels", () => {
  const labels = createLabels();

  test("encodes values with = and bare names without, sorted", () => {
    expect(labels.toBdLabels({ b: "2", a: "1", bare: "" })).toEqual([
      "a=1",
      "b=2",
      "bare",
    ]);
    expect(labels.toBdLabels({})).toEqual([]);
  });

  test("round-trips, including values that themselves contain =", () => {
    const source = { triage: "", "release-blocker": "rc=1", 爱: "🚀" };
    const roundTripped = labels.fromBdLabels(labels.toBdLabels(source));
    expect(roundTripped).toEqual(source);
  });

  test("hostile values (unicode, emoji, CJK, newlines) round-trip unchanged", () => {
    const source = {
      note: "line1\nline2\ttab \u0000ctrl",
      emoji: "🙂‍↔️",
    };
    expect(labels.fromBdLabels(labels.toBdLabels(source))).toEqual(source);
  });
});

describe("bd labels to board labels", () => {
  const labels = createLabels();

  test("our bb.* labels never leak to callers", () => {
    expect(
      labels.fromBdLabels(["bb.channel=dev", "bb.ch:general", "plain", "a=1"]),
    ).toEqual({ plain: "", a: "1" });
  });

  test("board.* labels are Board's own and stay visible", () => {
    expect(labels.fromBdLabels(["board.task=ready", "x"])).toEqual({
      "board.task": "ready",
      x: "",
    });
  });

  test("our namespace follows the parameter", () => {
    const acme = createLabels({ namespace: "acme" });
    expect(acme.fromBdLabels(["acme.ch=dev", "bb.ch=dev", "keep"])).toEqual({
      "bb.ch": "dev",
      keep: "",
    });
  });

  test("a __proto__ label planted out-of-band reads back as an own key", () => {
    // Callers can't write __proto__ (guardLabelWrite refuses it), but a
    // direct bd write can plant one; a plain assignment would set the
    // prototype and drop the label from every read.
    const decoded = labels.fromBdLabels(["__proto__=x", "plain"]);
    expect(
      Object.prototype.hasOwnProperty.call(decoded, "__proto__"),
    ).toBeTrue();
    expect(decoded["__proto__"]).toBe("x");
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    // A literal { "__proto__": "x" } would set the prototype, not an own
    // key, so parse the expected shape instead.
    expect(decoded).toEqual(JSON.parse('{"__proto__":"x","plain":""}'));
    // A bare __proto__ (no value) reads back too.
    expect(labels.fromBdLabels(["__proto__"])["__proto__"]).toBe("");
  });
});
