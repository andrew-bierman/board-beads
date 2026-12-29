import { describe, expect, test } from "bun:test";
import {
  BR_LABEL_MAX,
  decodeBrLabel,
  encodeBrLabel,
  fitsBrLabel,
} from "./labels.ts";

describe("br label spelling", () => {
  test("keeps plain ASCII labels unchanged", () => {
    expect(encodeBrLabel("board:task-1")).toBe("board:task-1");
    expect(decodeBrLabel("board:task-1")).toBe("board:task-1");
  });

  test("round-trips dots, equals, underscores, and UTF-8", () => {
    const cases = [
      "bb.state=inbox",
      "board.task=ready",
      "has_underscore_and_é_🎉",
      "_",
      "__proto__",
    ];
    for (const label of cases) {
      const encoded = encodeBrLabel(label);
      expect(encoded).toMatch(/^[A-Za-z0-9:_-]+$/);
      expect(decodeBrLabel(encoded)).toBe(label);
    }
  });

  test("preserves foreign labels with invalid _ escapes or invalid UTF-8", () => {
    expect(decodeBrLabel("foreign_label")).toBe("foreign_label");
    expect(decodeBrLabel("trailing_")).toBe("trailing_");
    expect(decodeBrLabel("bad_ZZ_hex")).toBe("bad_ZZ_hex");
    expect(decodeBrLabel("bad_ff_utf8")).toBe("bad_ff_utf8");
  });

  test("checks BR_LABEL_MAX length against encoded spelling", () => {
    const exact = "a".repeat(BR_LABEL_MAX);
    const over = "a".repeat(BR_LABEL_MAX + 1);
    expect(fitsBrLabel(exact)).toBe(true);
    expect(fitsBrLabel(over)).toBe(false);
    // Single dot expands to _2e (3 chars), pushing 48 plain + '.' over 50.
    expect(fitsBrLabel(`${"a".repeat(BR_LABEL_MAX - 2)}.`)).toBe(false);
  });
});
