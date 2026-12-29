import { afterEach, describe, expect, test } from "bun:test";
import { boardAt } from "./connect.ts";

const originalUrl = process.env.BOARD_URL;

afterEach(() => {
  if (originalUrl === undefined) delete process.env.BOARD_URL;
  else process.env.BOARD_URL = originalUrl;
});

describe("boardAt", () => {
  test("temporarily sets BOARD_URL and restores the prior value", () => {
    delete process.env.BOARD_URL;
    const b1 = boardAt("http://127.0.0.1:4321");
    expect(b1).toBeDefined();
    expect(process.env.BOARD_URL).toBeUndefined();

    process.env.BOARD_URL = "http://127.0.0.1:9999";
    const b2 = boardAt("http://127.0.0.1:4322");
    expect(b2).toBeDefined();
    expect(process.env.BOARD_URL).toBe("http://127.0.0.1:9999");
  });
});
