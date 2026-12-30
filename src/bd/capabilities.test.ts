import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createBdFixture,
  type BdFixture,
} from "../../test/helpers/bd-fixture.ts";
import {
  parseCliCapabilities,
  probeCapabilities,
  type CapabilityProbeTarget,
} from "./capabilities.ts";
import { ServerTransport } from "./server/transport.ts";
import { BdTransport } from "./transport.ts";
import type { BdVersion } from "./version.ts";

function listenEphemeral(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe("parseCliCapabilities", () => {
  const bd134: BdVersion = {
    major: 1,
    minor: 3,
    patch: 4,
    raw: "bd version 1.3.4",
  };
  const bd120: BdVersion = {
    major: 1,
    minor: 2,
    patch: 0,
    raw: "bd version 1.2.0",
  };

  test("avoids false positives on prose words like preserve, observe, and watchers", () => {
    const parsed = parseCliCapabilities({
      engine: "bd",
      version: bd134,
      rootHelp: [
        "bd - issue tracker designed to preserve context and observe agents",
        "",
        "Available Commands:",
        "  create      Create an issue",
        "  events      Inspect the events journal for watchers",
        "  update      Update an issue",
      ].join("\n"),
      updateHelp: [
        "Flags:",
        "      --claim                 Atomically claim the issue",
        "      --if-assignee string    Guard update on current assignee",
        "      --metadata string       Merge JSON metadata keys",
      ].join("\n"),
      depAddHelp: "Flags:\n      --type string   blocks|parent-child",
      eventsHelp: "Available Commands:\n  tail        Read events since cursor",
    });

    expect(parsed.engine).toBe("bd");
    expect(parsed.supportsServe).toBe(false);
    expect(parsed.supportsWatch).toBe(false);
    expect(parsed.supportsEventsJournal).toBe(true);
    // bd >= 1.3.4 supports replies-to even when omitted from `dep add --help`.
    expect(parsed.supportsRepliesToDep).toBe(true);
    expect(parsed.supportsMetadataMerge).toBe(true);
    expect(parsed.supportsGuardedClaim).toBe(true);
  });

  test("detects serve and watch subcommands/flags when advertised", () => {
    const parsed = parseCliCapabilities({
      engine: "bd",
      version: { major: 1, minor: 5, patch: 0, raw: "bd version 1.5.0" },
      rootHelp: [
        "Available Commands:",
        "  events      Tail or watch the events journal",
        "  serve       Start the HTTP authority server",
      ].join("\n"),
      eventsHelp: [
        "Available Commands:",
        "  tail        Read events",
        "Flags:",
        "      --watch   Stream new events continuously",
      ].join("\n"),
    });

    expect(parsed.supportsServe).toBe(true);
    expect(parsed.supportsWatch).toBe(true);
    expect(parsed.supportsEventsJournal).toBe(true);
  });

  test("falls back to version floors on pre-1.3.4 bd when flags are absent", () => {
    const parsed = parseCliCapabilities({
      engine: "bd",
      version: bd120,
      rootHelp: "Available Commands:\n  create   Create\n  list     List\n",
      updateHelp: "Flags:\n      --status string   Set status\n",
      depAddHelp: "Flags:\n      --type string     blocks\n",
    });

    expect(parsed.supportsEventsJournal).toBe(false);
    expect(parsed.supportsServe).toBe(false);
    expect(parsed.supportsWatch).toBe(false);
    expect(parsed.supportsRepliesToDep).toBe(false);
    expect(parsed.supportsMetadataMerge).toBe(false);
    expect(parsed.supportsGuardedClaim).toBe(false);
  });

  test("applies br engine defaults across supported and pre-floor versions", () => {
    const supported = parseCliCapabilities({
      engine: "br",
      version: { major: 0, minor: 7, patch: 6, raw: "br version 0.7.6" },
    });
    expect(supported).toEqual({
      engine: "br",
      version: { major: 0, minor: 7, patch: 6, raw: "br version 0.7.6" },
      supportsEventsJournal: true,
      supportsServe: false,
      supportsWatch: false,
      supportsRepliesToDep: true,
      supportsMetadataMerge: true,
      supportsGuardedClaim: true,
    });

    const older = parseCliCapabilities({
      engine: "br",
      version: { major: 0, minor: 6, patch: 9, raw: "br version 0.6.9" },
    });
    expect(older.supportsEventsJournal).toBe(false);
    expect(older.supportsRepliesToDep).toBe(false);
    expect(older.supportsMetadataMerge).toBe(false);
    expect(older.supportsGuardedClaim).toBe(false);
  });
});

describe("probeCapabilities against real tracker", () => {
  let fixture: BdFixture;

  beforeAll(async () => {
    fixture = await createBdFixture();
  }, 120_000);

  afterAll(() => {
    fixture?.close();
  }, 30_000);

  test("probes capabilities without mutating tracker issues or events journal", async () => {
    const transport =
      fixture.engine === "br"
        ? new BdTransport({
            dir: fixture.dir,
            actor: "cap-probe",
            engine: "br",
            brBin: fixture.bdPath,
            journal: true,
          })
        : new BdTransport({
            dir: fixture.dir,
            actor: "cap-probe",
            engine: "bd",
            bin: fixture.bdPath,
            journal: true,
          });

    const beforeList = await transport.run(["list", "--all", "--json"], {
      omitEnv: ["BD_EVENTS_JOURNAL"],
    });
    const beforeCount = Array.isArray(beforeList.data)
      ? beforeList.data.length
      : 0;

    const caps = await probeCapabilities(transport);
    expect(caps.engine).toBe(fixture.engine);
    expect(caps.version.major).toBe(fixture.version.major);
    expect(caps.supportsEventsJournal).toBe(true);
    expect(caps.supportsRepliesToDep).toBe(true);
    expect(caps.supportsMetadataMerge).toBe(true);
    expect(caps.supportsGuardedClaim).toBe(true);

    // Repeat call must return the exact cached descriptor instance.
    const second = await probeCapabilities(transport);
    expect(second).toBe(caps);
    const withSameVersion = await probeCapabilities(transport, caps.version);
    expect(withSameVersion).toBe(caps);

    const afterList = await transport.run(["list", "--all", "--json"], {
      omitEnv: ["BD_EVENTS_JOURNAL"],
    });
    const afterCount = Array.isArray(afterList.data)
      ? afterList.data.length
      : 0;
    expect(afterCount).toBe(beforeCount);
  }, 60_000);

  test("caches per transport instance and honors ServerTransport /v1/capabilities metadata", async () => {
    let capabilityHits = 0;
    let runHits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/v1/capabilities") {
        capabilityHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            engine: "bd",
            version: "1.6.2",
            supportsEventsJournal: true,
            supportsServe: true,
            supportsWatch: true,
            supportsRepliesToDep: true,
            supportsMetadataMerge: true,
            supportsGuardedClaim: true,
          }),
        );
        return;
      }
      if (req.url === "/v1/run") {
        runHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            exitCode: 0,
            stdout: "bd version 1.6.2\n",
            stderr: "",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const baseUrl = await listenEphemeral(server);
    try {
      const t1 = new ServerTransport({ url: baseUrl, actor: "node-a" });
      const [c1, c2] = await Promise.all([
        probeCapabilities(t1),
        probeCapabilities(t1),
      ]);
      expect(c1).toBe(c2);
      expect(c1.supportsServe).toBe(true);
      expect(c1.supportsWatch).toBe(true);
      expect(capabilityHits).toBe(1);
      // Only `--version` ran; all `--help` calls were skipped because server
      // metadata supplied every capability boolean.
      expect(runHits).toBe(1);

      const t2 = new ServerTransport({ url: baseUrl, actor: "node-b" });
      const c3 = await probeCapabilities(t2);
      expect(c3).toEqual(c1);
      expect(capabilityHits).toBe(2);
    } finally {
      await closeServer(server);
    }
  });

  test("falls back cleanly when /v1/capabilities returns 404 or a probe initially rejects", async () => {
    let failFirstVersion = true;
    let calls = 0;
    const target: CapabilityProbeTarget = {
      engine: "bd",
      async version() {
        calls += 1;
        if (failFirstVersion) {
          failFirstVersion = false;
          throw new Error("transient startup refusal");
        }
        return { major: 1, minor: 3, patch: 4, raw: "bd version 1.3.4" };
      },
      async run(args) {
        if (args[0] === "--help") {
          return {
            data: undefined,
            raw: "Available Commands:\n  events   Journal\n  serve    HTTP server\n",
          };
        }
        return { data: undefined, raw: "" };
      },
      async serverCapabilities() {
        return null;
      },
    };

    await expect(probeCapabilities(target)).rejects.toThrow(
      "transient startup refusal",
    );
    const recovered = await probeCapabilities(target);
    expect(recovered.supportsServe).toBe(true);
    expect(recovered.supportsRepliesToDep).toBe(true);
    expect(calls).toBe(2);
    await probeCapabilities(target);
    expect(calls).toBe(2);
  });
});
