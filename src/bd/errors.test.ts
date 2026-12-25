import { describe, expect, test } from "bun:test";
import {
  BdClaimRaceError,
  BdFrozenError,
  BdJournalTruncatedError,
  BdLostGuardError,
  BdNotHolderError,
  BdTransportError,
  classifyBdExit,
  commandLabel,
  unwrapEnvelope,
} from "./errors.ts";

/** bd's failure answers, as bd 1.3.4 prints them. */
const envelope = (data: unknown): string =>
  JSON.stringify({ data, schema_version: 1 }, null, 2);

describe("classifyBdExit", () => {
  const cases: {
    name: string;
    args: string[];
    code: number;
    stdout?: string;
    stderr?: string;
    is: new (...args: never[]) => Error;
  }[] = [
    {
      name: "exit 13 is a lost guard",
      args: ["update", "x-1", "--if-assignee", "bob"],
      code: 13,
      is: BdLostGuardError,
    },
    {
      name: "exit 14 is a freeze",
      args: ["update", "x-1"],
      code: 14,
      is: BdFrozenError,
    },
    {
      name: "a claim another actor holds is a race",
      args: ["update", "x-1", "--claim"],
      code: 1,
      stderr: "Error updating x-1: issue already claimed by alice",
      is: BdClaimRaceError,
    },
    {
      name: "a claim on an open issue someone is assigned is a race",
      args: ["update", "x-1", "--claim"],
      code: 1,
      stderr:
        'Error updating x-1: issue already claimed: already assigned to "alice" — coordinate with the holder',
      is: BdClaimRaceError,
    },
    {
      name: "an unclaim of another actor's hold is a race",
      args: ["unclaim", "x-1"],
      code: 1,
      stderr:
        "Error unclaiming x-1: issue claimed by a different actor: x-1 is held by alice",
      is: BdClaimRaceError,
    },
    {
      name: "a guarded unclaim whose guard failed is a lost guard",
      args: ["unclaim", "x-1", "--if-assignee", "bob"],
      code: 1,
      stderr:
        'Error unclaiming x-1: assignee mismatch: x-1 is held by "alice", expected "bob"',
      is: BdLostGuardError,
    },
    {
      name: "a heartbeat on another actor's claim is a loss",
      args: ["heartbeat", "x-1"],
      code: 1,
      stdout: envelope({
        error: "heartbeat x-1: issue already claimed by alice",
      }),
      is: BdNotHolderError,
    },
    {
      name: "a heartbeat on an unclaimed issue is a loss",
      args: ["heartbeat", "x-1"],
      code: 1,
      stdout: envelope({
        error: "heartbeat x-1: issue not claimable: x-1 status open",
      }),
      is: BdNotHolderError,
    },
    {
      name: "a truncated journal answers its window",
      args: ["events", "tail"],
      code: 1,
      stdout: JSON.stringify({
        code: "events_journal_truncated",
        floor: 3,
        head: 4,
      }),
      is: BdJournalTruncatedError,
    },
    {
      name: "a truncation without a floor is a plain failure",
      args: ["events", "tail"],
      code: 1,
      stdout: JSON.stringify({ code: "events_journal_truncated" }),
      is: BdTransportError,
    },
    {
      name: "anything else is a plain failure",
      args: ["show", "x-1"],
      code: 7,
      is: BdTransportError,
    },
  ];
  for (const row of cases) {
    test(row.name, () => {
      const error = classifyBdExit(
        row.args,
        row.code,
        row.stdout ?? "",
        row.stderr ?? "",
      );
      expect(error.constructor).toBe(row.is);
      expect(error.exitCode).toBe(row.code);
    });
  }

  test("an issue id that reads like a lease word doesn't make a failed heartbeat a loss", () => {
    for (const id of ["release-1", "claims-2"]) {
      const error = classifyBdExit(
        ["heartbeat", id, "--json"],
        1,
        envelope({ error: `heartbeat ${id}: failed to open database` }),
        "",
      );
      expect(error.constructor).toBe(BdTransportError);
    }
  });

  test("the message says what bd said and never what the call carried", () => {
    const error = classifyBdExit(
      ["update", "x-1", "--description=my secret text", '--metadata={"k":1}'],
      1,
      "",
      "Warning: /t/.beads has permissions 0755\nError updating x-1: disk full\n",
    );
    expect(error.message).toBe(
      "bd update x-1 failed with exit code 1: Error updating x-1: disk full",
    );
    expect(error.command).toContain("my secret text");

    const json = classifyBdExit(
      ["show", "x-1", "--json"],
      1,
      envelope({ error: "no issues found" }),
      "warning: beads.role not configured\n",
    );
    expect(json.message).toEndWith(": no issues found");
  });
});

describe("commandLabel", () => {
  test("names the verb and the issue, and nothing else", () => {
    expect(commandLabel(["label", "add", "x-1", "secret"])).toBe(
      "bd label add x-1",
    );
    expect(commandLabel(["create", "secret"])).toBe("bd create");
    expect(commandLabel(["list", "--label", "secret"])).toBe("bd list");
    expect(commandLabel(["comment", "x-1", "secret"])).toBe("bd comment x-1");
    expect(commandLabel([])).toBe("bd");
  });
});

describe("unwrapEnvelope", () => {
  test("answers the envelope's data, bare JSON of either shape, and undefined for the rest", () => {
    expect(unwrapEnvelope('{"data":[1],"schema_version":1}')).toMatchObject({
      data: [1],
      envelope: true,
    });
    expect(unwrapEnvelope('{"id":"x"}').data).toEqual({ id: "x" });
    expect(unwrapEnvelope('[{"id":"x"}]\n').data).toEqual([{ id: "x" }]);
    expect(unwrapEnvelope("✓ Closed x").data).toBeUndefined();
    expect(unwrapEnvelope('{"data":[').data).toBeUndefined();
    expect(unwrapEnvelope("").data).toBeUndefined();
  });
});
