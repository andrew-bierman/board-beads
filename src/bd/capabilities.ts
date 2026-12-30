/**
 * Non-mutating bind-time capability probing for `bd`, `br`, and HTTP
 * server-authority transports.
 *
 * Inspects optional server capability metadata first (when speaking to a
 * `ServerTransport` whose server exposes `/v1/capabilities`), then inspects
 * read-only CLI `--help` output and version floors without creating throwaway
 * issues or mutating tracker state. Results are cached per transport instance.
 */
import type { BdResult } from "./codec.ts";
import type { Engine } from "./engine.ts";
import {
  compareBdVersions,
  parseBdVersion,
  type BdVersion,
} from "./version.ts";

/** Structured bind-time capability descriptor for a beads engine/server. */
export interface BdCapabilities {
  readonly engine: Engine;
  readonly version: BdVersion;
  readonly supportsEventsJournal: boolean;
  readonly supportsServe: boolean;
  readonly supportsWatch: boolean;
  readonly supportsRepliesToDep: boolean;
  readonly supportsMetadataMerge: boolean;
  readonly supportsGuardedClaim: boolean;
}

/** Optional capability payload reported by a `bd serve` or proxy endpoint. */
export interface ServerCapabilityMetadata {
  readonly engine?: Engine;
  readonly version?: string | BdVersion;
  readonly supportsEventsJournal?: boolean;
  readonly supportsServe?: boolean;
  readonly supportsWatch?: boolean;
  readonly supportsRepliesToDep?: boolean;
  readonly supportsMetadataMerge?: boolean;
  readonly supportsGuardedClaim?: boolean;
}

/** Minimal transport contract required for non-mutating capability probing. */
export interface CapabilityProbeTarget {
  readonly engine: Engine;
  version(): Promise<BdVersion>;
  run(
    args: readonly string[],
    options?: {
      extraEnv?: Readonly<Record<string, string>>;
      omitEnv?: readonly string[];
    },
  ): Promise<BdResult>;
  /**
   * Optional server capability metadata probe (`GET /v1/capabilities`),
   * returning `null` when the remote server does not expose capability metadata.
   */
  serverCapabilities?(): Promise<ServerCapabilityMetadata | null>;
}

/** Raw non-mutating CLI help & server metadata inputs for capability parsing. */
export interface CapabilityParseInput {
  readonly engine: Engine;
  readonly version: BdVersion;
  readonly rootHelp?: string | null;
  readonly updateHelp?: string | null;
  readonly depAddHelp?: string | null;
  readonly eventsHelp?: string | null;
  readonly server?: ServerCapabilityMetadata | null;
}

const BD_BASELINE_VERSION: BdVersion = {
  major: 1,
  minor: 3,
  patch: 4,
  raw: "",
};

const BR_BASELINE_VERSION: BdVersion = {
  major: 0,
  minor: 7,
  patch: 6,
  raw: "",
};

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match an actual CLI subcommand entry in help output (an indented subcommand
 * table row or `bd <subcommand>` usage), avoiding prose false positives such
 * as "preserve", "observe", or "serve as".
 */
function hasSubcommand(help: string, subcommand: string): boolean {
  const escaped = escapeRegExp(subcommand);
  const tableLineRe = new RegExp(`^[ \\t]{1,12}${escaped}(?:[ \\t,]|$)`, "m");
  if (tableLineRe.test(help)) return true;
  const usageRe = new RegExp(`\\bbd[ \\t]+(?:events[ \\t]+)?${escaped}\\b`);
  return usageRe.test(help);
}

/**
 * Match an actual `--<flag>` option token in CLI help output without matching
 * longer hyphenated flag names.
 */
function hasLongFlag(help: string, flagName: string): boolean {
  const escaped = escapeRegExp(flagName);
  const flagRe = new RegExp(`(?:^|[\\s,|])--${escaped}(?:[=\\s,\\]|]|$)`, "m");
  return flagRe.test(help);
}

/**
 * Pure parser deriving a {@link BdCapabilities} descriptor from version,
 * engine, optional `--help` texts, and optional server capability metadata.
 */
export function parseCliCapabilities(
  input: CapabilityParseInput,
): BdCapabilities {
  const server = input.server ?? null;
  const engine: Engine =
    server?.engine === "bd" || server?.engine === "br"
      ? server.engine
      : input.engine;

  let version = input.version;
  if (server?.version !== undefined) {
    if (typeof server.version === "string") {
      const parsed = parseBdVersion(server.version);
      if (parsed !== null) version = parsed;
    } else {
      version = server.version;
    }
  }

  const rootHelp = input.rootHelp ?? null;
  const updateHelp = input.updateHelp ?? null;
  const depAddHelp = input.depAddHelp ?? null;
  const eventsHelp = input.eventsHelp ?? null;

  if (engine === "br") {
    const meetsBrFloor = compareBdVersions(version, BR_BASELINE_VERSION) >= 0;
    const serveFromHelp =
      rootHelp !== null ? hasSubcommand(rootHelp, "serve") : false;
    const watchFromHelp =
      (rootHelp !== null &&
        (hasSubcommand(rootHelp, "watch") || hasLongFlag(rootHelp, "watch"))) ||
      (eventsHelp !== null &&
        (hasSubcommand(eventsHelp, "watch") ||
          hasLongFlag(eventsHelp, "watch") ||
          hasLongFlag(eventsHelp, "follow")));

    return {
      engine,
      version,
      // `BrEngine` maintains the per-replica events journal, replies-to deps,
      // metadata envelope merges, and guarded CAS claims on `br >= 0.7.6`.
      supportsEventsJournal: server?.supportsEventsJournal ?? meetsBrFloor,
      supportsServe: server?.supportsServe ?? serveFromHelp,
      supportsWatch: server?.supportsWatch ?? watchFromHelp,
      supportsRepliesToDep: server?.supportsRepliesToDep ?? meetsBrFloor,
      supportsMetadataMerge: server?.supportsMetadataMerge ?? meetsBrFloor,
      supportsGuardedClaim: server?.supportsGuardedClaim ?? meetsBrFloor,
    };
  }

  const meetsBdFloor = compareBdVersions(version, BD_BASELINE_VERSION) >= 0;

  const eventsFromHelp =
    eventsHelp !== null
      ? hasSubcommand(eventsHelp, "tail") ||
        /\bevents[-_]journal\b|\bBD_EVENTS_JOURNAL\b/.test(eventsHelp)
      : rootHelp !== null
        ? hasSubcommand(rootHelp, "events")
        : null;

  const serveFromHelp =
    rootHelp !== null ? hasSubcommand(rootHelp, "serve") : false;

  const watchFromHelp =
    (rootHelp !== null &&
      (hasSubcommand(rootHelp, "watch") || hasLongFlag(rootHelp, "watch"))) ||
    (eventsHelp !== null &&
      (hasSubcommand(eventsHelp, "watch") ||
        hasLongFlag(eventsHelp, "watch") ||
        hasLongFlag(eventsHelp, "follow")));

  // `bd 1.3.4` supports `dep add --type replies-to` at runtime even when its
  // `dep add --help` banner omits `replies-to` from the help text.
  const repliesFromHelp =
    depAddHelp !== null && /\breplies-to\b/.test(depAddHelp);

  const metadataFromHelp =
    updateHelp !== null ? hasLongFlag(updateHelp, "metadata") : null;

  const guardedClaimFromHelp =
    updateHelp !== null
      ? hasLongFlag(updateHelp, "claim") &&
        hasLongFlag(updateHelp, "if-assignee")
      : null;

  return {
    engine,
    version,
    supportsEventsJournal:
      server?.supportsEventsJournal ??
      (eventsFromHelp !== null ? eventsFromHelp : meetsBdFloor),
    supportsServe: server?.supportsServe ?? serveFromHelp,
    supportsWatch: server?.supportsWatch ?? watchFromHelp,
    supportsRepliesToDep:
      server?.supportsRepliesToDep ?? (repliesFromHelp || meetsBdFloor),
    supportsMetadataMerge:
      server?.supportsMetadataMerge ??
      (metadataFromHelp !== null ? metadataFromHelp : meetsBdFloor),
    supportsGuardedClaim:
      server?.supportsGuardedClaim ??
      (guardedClaimFromHelp !== null ? guardedClaimFromHelp : meetsBdFloor),
  };
}

interface RawProbeSnapshot {
  readonly server: ServerCapabilityMetadata | null;
  readonly rootHelp: string | null;
  readonly updateHelp: string | null;
  readonly depAddHelp: string | null;
  readonly eventsHelp: string | null;
}

interface TransportCapabilityCache {
  rawPromise: Promise<RawProbeSnapshot> | null;
  versionPromise: Promise<BdVersion> | null;
  readonly byVersionKey: Map<string, Promise<BdCapabilities>>;
}

const capabilityCache = new WeakMap<
  CapabilityProbeTarget,
  TransportCapabilityCache
>();

function getCache(target: CapabilityProbeTarget): TransportCapabilityCache {
  let entry = capabilityCache.get(target);
  if (entry === undefined) {
    entry = {
      rawPromise: null,
      versionPromise: null,
      byVersionKey: new Map(),
    };
    capabilityCache.set(target, entry);
  }
  return entry;
}

function versionKeyOf(version: BdVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

function hasCompleteServerBooleans(
  server: ServerCapabilityMetadata | null,
): boolean {
  return (
    server !== null &&
    typeof server.supportsEventsJournal === "boolean" &&
    typeof server.supportsServe === "boolean" &&
    typeof server.supportsWatch === "boolean" &&
    typeof server.supportsRepliesToDep === "boolean" &&
    typeof server.supportsMetadataMerge === "boolean" &&
    typeof server.supportsGuardedClaim === "boolean"
  );
}

async function safeHelp(
  transport: CapabilityProbeTarget,
  args: readonly string[],
): Promise<string | null> {
  try {
    const result = await transport.run(args, {
      omitEnv: ["BD_EVENTS_JOURNAL"],
    });
    return result.raw;
  } catch {
    return null;
  }
}

async function collectRawSnapshot(
  transport: CapabilityProbeTarget,
): Promise<RawProbeSnapshot> {
  let server: ServerCapabilityMetadata | null = null;
  if (typeof transport.serverCapabilities === "function") {
    try {
      server = await transport.serverCapabilities();
    } catch {
      server = null;
    }
  }

  const effectiveEngine =
    server?.engine === "bd" || server?.engine === "br"
      ? server.engine
      : transport.engine;

  // Skip CLI `--help` subprocesses on `br` (whose in-process adapter answers a
  // fixed grammar without `--help`) and whenever server metadata already
  // supplied every capability boolean.
  if (effectiveEngine === "br" || hasCompleteServerBooleans(server)) {
    return {
      server,
      rootHelp: null,
      updateHelp: null,
      depAddHelp: null,
      eventsHelp: null,
    };
  }

  const [rootHelp, updateHelp, depAddHelp, eventsHelp] = await Promise.all([
    safeHelp(transport, ["--help"]),
    safeHelp(transport, ["update", "--help"]),
    safeHelp(transport, ["dep", "add", "--help"]),
    safeHelp(transport, ["events", "--help"]),
  ]);

  return {
    server,
    rootHelp,
    updateHelp,
    depAddHelp,
    eventsHelp,
  };
}

/**
 * Non-mutating bind-time capability probe. Inspects optional server capability
 * metadata and read-only CLI `--help` / version output without mutating tracker
 * state, caching results per transport instance.
 */
export async function probeCapabilities(
  transport: CapabilityProbeTarget,
  version?: BdVersion,
): Promise<BdCapabilities> {
  const cache = getCache(transport);

  let resolvedVersion: BdVersion;
  if (version !== undefined) {
    resolvedVersion = version;
  } else {
    if (cache.versionPromise === null) {
      const pendingVersion = transport.version();
      cache.versionPromise = pendingVersion;
      pendingVersion.catch(() => {
        if (cache.versionPromise === pendingVersion) {
          cache.versionPromise = null;
        }
      });
    }
    resolvedVersion = await cache.versionPromise;
  }

  const key = versionKeyOf(resolvedVersion);
  const existing = cache.byVersionKey.get(key);
  if (existing !== undefined) return existing;

  const compute = (async (): Promise<BdCapabilities> => {
    if (cache.rawPromise === null) {
      const pendingRaw = collectRawSnapshot(transport);
      cache.rawPromise = pendingRaw;
      pendingRaw.catch(() => {
        if (cache.rawPromise === pendingRaw) {
          cache.rawPromise = null;
        }
      });
    }
    const raw = await cache.rawPromise;
    return Object.freeze(
      parseCliCapabilities({
        engine: transport.engine,
        version: resolvedVersion,
        rootHelp: raw.rootHelp,
        updateHelp: raw.updateHelp,
        depAddHelp: raw.depAddHelp,
        eventsHelp: raw.eventsHelp,
        server: raw.server,
      }),
    );
  })();

  cache.byVersionKey.set(key, compute);
  compute.catch(() => {
    if (cache.byVersionKey.get(key) === compute) {
      cache.byVersionKey.delete(key);
    }
  });
  return compute;
}
