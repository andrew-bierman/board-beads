import { describe, expect, test } from "bun:test";
import { HttpError } from "@vercel/board";
import {
  BdArgumentError,
  BdCorruptOutputError,
  BdSpawnError,
  BdTransportError,
  classifyBdExit,
} from "../bd/errors.ts";
import { bdUnavailable, guardBdRoutes } from "./unavailable.ts";

function answered(error: unknown): HttpError {
  const answer = bdUnavailable(error);
  if (!(answer instanceof HttpError)) throw new Error("expected an HttpError");
  return answer;
}

describe("what a bd failure answers", () => {
  test("a freeze says to wait, not to create a tracker", () => {
    const answer = answered(
      classifyBdExit(["update", "x-1"], 14, "", "Error: workspace is frozen"),
    );
    expect(answer.status).toBe(503);
    expect(answer.code).toBe("tracker_frozen");
    expect(answer.message).not.toContain("bd init");
  });

  test("a held lock says to retry, not to create a tracker", () => {
    const answer = answered(
      classifyBdExit(
        ["list"],
        1,
        "",
        "Warning: /t/.beads has permissions 0755\nError: database is locked by another dolt process",
      ),
    );
    expect(answer.code).toBe("unavailable");
    expect(answer.message).toContain("retry");
    expect(answer.message).not.toContain("bd init");
  });

  test("a missing tracker names bd init", () => {
    const answer = answered(
      classifyBdExit(["list"], 1, "", "Error: no beads database found"),
    );
    expect(answer.message).toContain("run `bd init`");
  });

  test("what a post says neither picks the advice nor comes back in it", () => {
    const answer = answered(
      classifyBdExit(
        ["update", "x-1", "--description=it timed out near .beads, spawn it"],
        1,
        "",
        "Error: disk full",
      ),
    );
    expect(answer.message).toContain("disk full");
    expect(answer.message).not.toContain("spawn it");
    expect(answer.message).not.toContain("wedged");
  });

  test("an absent binary names the CLI the tracker needs", () => {
    const spawn = (engine: "bd" | "br"): string =>
      answered(new BdSpawnError({ command: "bd list", engine, message: "x" }))
        .message;
    expect(spawn("bd")).toContain("install bd");
    expect(spawn("br")).toContain("install br");
  });

  test("an unreadable version banner names the range of the engine that printed it", () => {
    for (const engine of ["bd", "br"]) {
      const answer = answered(
        new BdCorruptOutputError({
          command: `${engine} --version`,
          message: "x",
        }),
      );
      expect(answer.message).toContain(`${engine} >=`);
    }
  });

  test("input no command can carry is the caller's to change: 400", () => {
    const answer = answered(
      new BdArgumentError({ command: "bd update x-1", message: "too large" }),
    );
    expect(answer.status).toBe(400);
  });

  test("a guarded table translates bd failures and leaves every other answer alone", async () => {
    const own = new HttpError(409, "claim_lost", "gone");
    const routes = guardBdRoutes({
      bd: async () => {
        throw new BdTransportError({ command: "bd list", message: "broke" });
      },
      typed: async () => {
        throw own;
      },
      value: 3,
    });
    await expect(routes.bd()).rejects.toMatchObject({ status: 503 });
    await expect(routes.typed()).rejects.toBe(own);
    expect(routes.value).toBe(3);
  });
});
