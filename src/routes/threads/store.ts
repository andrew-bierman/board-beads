import { HttpError, type BoardBinding, type MessageView } from "@vercel/board";
import { probeCapabilities } from "../../bd/capabilities.ts";
import {
  ServerTransport,
  type BdTransportClient,
} from "../../bd/server/transport.ts";
import { BdTransport, wholeList } from "../../bd/transport.ts";
import { compareBdVersions } from "../../bd/version.ts";
import {
  deriveActorSlug,
  emptyActorAssignments,
  mapPrincipal,
} from "../../model/actors.ts";
import { createLabels } from "../../model/labels.ts";
import { issueToMessage, probeRepliesTo } from "../../model/message.ts";
import {
  createMetadataCodec,
  createWriteGate,
  type WriteGate,
} from "../../model/metadata.ts";
import {
  actorAbove,
  actorParts,
  profileAbove,
  profileShownName,
} from "../../model/profiles.ts";
import type {
  BdRunResult,
  JsonValue,
  MessageAuthorIdentity,
} from "../../model/types.ts";
import { projectTaskView, taskRecordOf } from "../../tasks/record.ts";
import {
  BD_MIN_VERSION,
  BD_RANGE,
  BR_MIN_VERSION,
  BR_RANGE,
  bdUnavailable,
  unavailable,
} from "../unavailable.ts";
import {
  badRequest,
  bySeq,
  channelLabel,
  createdId,
  decodeRow,
  ensureNamespace,
} from "./helpers.ts";
import { createTaskWriteGuard, textUpdateOf } from "./task-guard.ts";
import type {
  ActorCard,
  BoardStore,
  BoardStoreOptions,
  IssueRow,
  MessageEntry,
  PersistedState,
  RouteIdentity,
} from "./types.ts";

/** Build the store. No I/O here: bd is first contacted on the first route call. */
export function createBoardStore(options: BoardStoreOptions): BoardStore {
  if (options.namespace !== undefined) ensureNamespace(options.namespace);
  const codec = createMetadataCodec({ namespace: options.namespace });
  const labels = createLabels({ namespace: codec.namespace });
  const gate0 = createWriteGate();
  const systemActor = options.systemActor ?? "board-beads";
  const transport: BdTransportClient =
    options.server !== undefined
      ? new ServerTransport({
          ...options.server,
          actor: options.server.actor ?? systemActor,
          journal: options.server.journal ?? true,
          ...(options.timeoutMs !== undefined &&
            options.server.timeoutMs === undefined && {
              timeoutMs: options.timeoutMs,
            }),
        })
      : new BdTransport({
          dir: options.dir ?? "",
          bin: options.bdPath,
          brBin: options.brPath,
          engine: options.engine,
          actor: systemActor,
          journal: true,
          timeoutMs: options.timeoutMs,
        });

  const state: PersistedState = {
    assignments: emptyActorAssignments,
    seq: 0,
    stateIssueId: null,
    repliesTo: false,
  };
  const renameListeners = new Set<
    (event: { from: string; to: string }) => void
  >();
  const postListeners = new Set<
    (event: { message: MessageView; actorId: string; seq: number }) => void
  >();
  let binding: BoardBinding | null = null;
  let ready: Promise<void> | null = null;

  const gating = new Set<string>();
  const gate: WriteGate = {
    get size() {
      return gate0.size;
    },
    run(key, op) {
      return gate0.run(key, async () => {
        gating.add(key);
        try {
          return await op();
        } finally {
          gating.delete(key);
        }
      });
    },
  };

  /** Never-throwing runner shaped for the model's capability probe. */
  const probeRun = async (args: string[]): Promise<BdRunResult> => {
    try {
      const result = await transport.run(args, {
        omitEnv: ["BD_EVENTS_JOURNAL"],
      });
      return { code: 0, stdout: result.raw, stderr: "" };
    } catch (error) {
      const bd = error as {
        exitCode?: number | null;
        stdout?: string;
        stderr?: string;
      };
      return {
        code: typeof bd.exitCode === "number" ? bd.exitCode : 1,
        stdout: bd.stdout ?? "",
        stderr: bd.stderr ?? "",
      };
    }
  };

  /** Decode one row into a message entry, or null (absent, foreign, corrupt). */
  const entryOf = (row: IssueRow | null): MessageEntry | null => {
    if (row === null) return null;
    const decoded = codec.decode(row.issue.metadata);
    if (!decoded.ok || decoded.value.role !== "message") return null;
    return { row, meta: decoded.value };
  };

  const rows = async (
    args: string[],
    opts?: { open?: boolean },
  ): Promise<IssueRow[]> => {
    const result = await transport.run([...wholeList(args, opts), "--json"]);
    const data = result.data;
    const raws = Array.isArray(data)
      ? data
      : data === undefined || data === null
        ? []
        : [data];
    const decoded: IssueRow[] = [];
    for (const raw of raws) {
      const row = decodeRow(codec, raw);
      if (row !== null) decoded.push(row);
    }
    return decoded;
  };

  const loadState = async (): Promise<void> => {
    const found = await rows([
      "list",
      "--has-metadata-key",
      `${codec.namespace}.role`,
    ]);
    for (const row of found) state.seq = Math.max(state.seq, row.seq);
    for (const row of found) {
      const decoded = codec.decode(row.issue.metadata);
      if (!decoded.ok || decoded.value.role !== "backend") continue;
      const raw = row.issue.metadata;
      let seq = 0;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const carried = (raw as Record<string, unknown>)[
          `${codec.namespace}.seq`
        ];
        if (typeof carried === "number" && Number.isSafeInteger(carried)) {
          seq = carried;
        }
      }
      state.assignments = { principals: { ...decoded.value.actors } };
      state.seq = Math.max(state.seq, seq);
      state.stateIssueId = row.issue.id;
      return;
    }
  };

  /** Persist the actor map and sequence counter on the backend's own issue. */
  const saveState = async (): Promise<void> => {
    await gate.run("state", async () => {
      const encoded = codec.encodeBackend({
        role: "backend",
        kind: "actors",
        actors: state.assignments.principals,
      });
      if (!encoded.ok) {
        throw badRequest(
          `backend state too large to persist (${encoded.error.bytes} > ${encoded.error.limit} bytes)`,
        );
      }
      const blob: Record<string, JsonValue> = {
        ...encoded.value,
        [`${codec.namespace}.seq`]: state.seq,
      };
      const withoutJournal = { omitEnv: ["BD_EVENTS_JOURNAL"] } as const;
      if (state.stateIssueId !== null) {
        await transport.run(
          [
            "update",
            state.stateIssueId,
            `--metadata=${JSON.stringify(blob)}`,
            "--json",
          ],
          withoutJournal,
        );
        return;
      }
      const created = await transport.run(
        [
          "create",
          "--title=board-beads backend state",
          "--type=task",
          `--metadata=${JSON.stringify(blob)}`,
          "--json",
        ],
        withoutJournal,
      );
      const id = createdId(created);
      if (id === null) {
        throw new HttpError(
          500,
          "internal",
          "bd create returned no issue id for backend state",
        );
      }
      state.stateIssueId = id;
    });
  };

  const cardRaw = (slug: string): string | null => {
    const value = state.assignments.principals[`card:${slug}`];
    return value === undefined ? null : value;
  };

  const identityOfCard = (card: ActorCard): MessageAuthorIdentity => ({
    by: {
      actor: card.actorId ?? card.actor,
      principal: card.principal,
      profile: card.profile,
    },
    view: {
      kind: card.kind as MessageAuthorIdentity["view"]["kind"],
      handle: card.handle,
      name: card.name,
      avatar: card.avatar,
      ...(card.via !== undefined && { via: card.via }),
      ...(card.platform !== undefined && { platform: card.platform }),
      ...(card.person !== undefined && { person: card.person }),
    },
  });

  const parseCardUncached = (raw: string | null): ActorCard | null => {
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const card = parsed as Record<string, unknown>;
    if (typeof card.actor !== "string" || typeof card.principal !== "string") {
      return null;
    }
    let via: ActorCard["via"];
    if (
      card.via !== null &&
      typeof card.via === "object" &&
      !Array.isArray(card.via) &&
      typeof (card.via as Record<string, unknown>).name === "string"
    ) {
      const environment = (card.via as Record<string, unknown>).environment;
      via = {
        name: (card.via as Record<string, unknown>).name as string,
        environment: typeof environment === "string" ? environment : null,
      };
    }
    return {
      actor: card.actor,
      ...(typeof card.actorId === "string" &&
        card.actorId !== "" && { actorId: card.actorId }),
      principal: card.principal,
      profile: typeof card.profile === "string" ? card.profile : null,
      kind: typeof card.kind === "string" ? card.kind : "agent",
      handle: typeof card.handle === "string" ? card.handle : card.actor,
      name: typeof card.name === "string" ? card.name : card.actor,
      avatar: typeof card.avatar === "string" ? card.avatar : null,
      ...(via !== undefined && { via }),
      ...(typeof card.platform === "string" &&
        card.platform !== "" && { platform: card.platform }),
      ...(typeof card.person === "string" &&
        card.person !== "" && { person: card.person }),
    };
  };

  /**
   * Parsed actor-card cache tied to `state.assignments.principals` identity
   * (replaced immutably on `loadState` and `mapIdentity`), eliminating repeated
   * `JSON.parse` calls on every rendered message, event, and actor query.
   */
  let cachedPrincipalsRef: Readonly<Record<string, string>> | null = null;
  let cachedActorCards: ActorCard[] = [];
  const cachedBySlug = new Map<
    string,
    { raw: string; card: ActorCard; identity: MessageAuthorIdentity }
  >();
  const cachedByRaw = new Map<string, ActorCard | null>();

  const ensureCardCache = (): void => {
    const principals = state.assignments.principals;
    if (cachedPrincipalsRef === principals) return;
    cachedPrincipalsRef = principals;
    cachedActorCards = [];
    cachedBySlug.clear();
    cachedByRaw.clear();
    for (const key in principals) {
      if (!Object.hasOwn(principals, key) || !key.startsWith("card:")) continue;
      const raw = principals[key]!;
      const card = parseCardUncached(raw);
      cachedByRaw.set(raw, card);
      if (card === null) continue;
      cachedActorCards.push(card);
      cachedBySlug.set(key.slice(5), {
        raw,
        card,
        identity: identityOfCard(card),
      });
    }
  };

  const parseCard = (raw: string | null): ActorCard | null => {
    if (raw === null) return null;
    ensureCardCache();
    const cached = cachedByRaw.get(raw);
    if (cached !== undefined) return cached;
    return parseCardUncached(raw);
  };

  const cachedCardForSlug = (slug: string): ActorCard | null => {
    const raw = cardRaw(slug);
    if (raw === null) return null;
    ensureCardCache();
    const hit = cachedBySlug.get(slug);
    if (hit !== undefined && hit.raw === raw) return hit.card;
    const card = parseCardUncached(raw);
    if (card !== null) {
      cachedBySlug.set(slug, { raw, card, identity: identityOfCard(card) });
    }
    return card;
  };

  const taskWriteGuard = createTaskWriteGuard({
    store: () => store,
    codec,
    systemActor,
    gate0,
    gating,
    cardForSlug: cachedCardForSlug,
  });

  const store: BoardStore = {
    transport,
    codec,
    labels,
    gate,
    systemActor,
    bind(given: BoardBinding): void {
      if (binding !== null) {
        throw new Error(
          "board-beads: this backend already serves a board: create one beads() per board()",
        );
      }
      binding = given;
    },
    binding: () => binding,
    ensureReady: async (): Promise<void> => {
      if (ready === null) {
        ready = (async () => {
          if (transport instanceof ServerTransport) {
            const caps = await probeCapabilities(transport);
            const br = caps.engine === "br";
            const floor = br ? BR_MIN_VERSION : BD_MIN_VERSION;
            const ceiling = br ? 1 : 2;
            if (
              compareBdVersions(caps.version, floor) < 0 ||
              caps.version.major >= ceiling
            ) {
              throw unavailable(
                `${caps.engine} ${caps.version.major}.${caps.version.minor}.${caps.version.patch} is outside the documented range (${br ? BR_RANGE : BD_RANGE}): upgrade ${caps.engine}, then rebind`,
              );
            }
            state.repliesTo = caps.supportsRepliesToDep;
          } else {
            const version = await transport.version();
            const br = transport.engine === "br";
            const floor = br ? BR_MIN_VERSION : BD_MIN_VERSION;
            const ceiling = br ? 1 : 2;
            if (
              compareBdVersions(version, floor) < 0 ||
              version.major >= ceiling
            ) {
              throw unavailable(
                `${transport.engine} ${version.major}.${version.minor}.${version.patch} is outside the documented range (${br ? BR_RANGE : BD_RANGE}): upgrade ${transport.engine}, then rebind`,
              );
            }
            state.repliesTo = (await probeRepliesTo(probeRun)).repliesTo;
          }
          await loadState();
        })();
        ready.catch(() => {
          ready = null;
        });
      }
      try {
        await ready;
      } catch (error) {
        throw bdUnavailable(error);
      }
    },
    run: async (args, actor) => {
      const result =
        actor === undefined
          ? await transport.run(args)
          : await transport.run(args, { extraEnv: { BEADS_ACTOR: actor } });
      const description = textUpdateOf(args);
      if (
        description !== null &&
        actor !== undefined &&
        actor !== systemActor
      ) {
        const id = args[1];
        if (typeof id === "string" && id !== "") {
          await taskWriteGuard(id, actor, description).catch(() => undefined);
        }
      }
      return result;
    },
    probeRun,
    rows,
    async rowById(id: string): Promise<IssueRow | null> {
      const found = await rows(["list", "--id", id]);
      return found.find((row) => row.issue.id === id) ?? null;
    },
    async entryById(id: string): Promise<MessageEntry | null> {
      return entryOf(await store.rowById(id));
    },
    async entriesByIds(
      ids: readonly string[],
    ): Promise<Map<string, MessageEntry>> {
      const out = new Map<string, MessageEntry>();
      const unique = [...new Set(ids.filter((id) => id !== ""))];
      if (unique.length === 0) return out;
      // Only accept ids that match the exact requested strings: bd splits on commas.
      const wanted = new Set(unique);
      const found = await rows(["list", "--id", unique.join(",")]);
      for (const row of found) {
        if (!wanted.has(row.issue.id)) continue;
        const entry = entryOf(row);
        if (entry !== null) out.set(row.issue.id, entry);
      }
      return out;
    },
    async channelEntries(channel: string): Promise<MessageEntry[]> {
      const found = await rows(
        codec.namespace === "bb"
          ? ["list", "--label", channelLabel(codec.namespace, channel)]
          : [
              "list",
              "--metadata-field",
              `${codec.namespace}.channel=${channel}`,
            ],
      );
      return found
        .map(entryOf)
        .filter(
          (entry): entry is MessageEntry =>
            entry !== null && entry.meta.channel === channel,
        )
        .sort((a, b) => bySeq(a.row, b.row));
    },
    view: (entry: MessageEntry) => {
      const built = issueToMessage(entry.row.issue, {
        codec,
        labels,
        authorFor: (slug) => store.authorForSlug(slug),
        bdLabels: entry.row.labels,
        decodedMeta: entry.meta,
      });
      if (!built.ok) return built;
      const record = taskRecordOf(codec, entry.row.issue.metadata);
      if (record !== null) {
        const claimActor =
          store.authorForSlug(entry.row.assignee)?.by.actor ??
          entry.row.assignee;
        const task = projectTaskView(entry.meta, record, claimActor);
        if (task !== null) built.value.task = task;
      }
      return built;
    },
    state: () => state,
    actorCards: (): ActorCard[] => {
      ensureCardCache();
      return cachedActorCards.slice();
    },
    parseCard,
    mapIdentity: async (identity: RouteIdentity): Promise<string> => {
      const before = state.assignments;
      const fits = (): boolean => {
        const encoded = codec.encodeBackend({
          role: "backend",
          kind: "actors",
          actors: state.assignments.principals,
        });
        if (!encoded.ok) state.assignments = before;
        return encoded.ok;
      };
      const avatarFromAbove = (actorId: string): string | null => {
        for (
          let above = actorAbove(actorId);
          above !== null;
          above = actorAbove(above)
        ) {
          const slug = state.assignments.principals[above];
          if (slug === undefined) continue;
          const parentCard = cachedCardForSlug(slug);
          if (parentCard?.avatar) return parentCard.avatar;
        }
        return null;
      };
      const ensureAncestors = (under: ActorCard): boolean => {
        const canonicalId = under.actorId ?? under.actor;
        const { profile } = actorParts(canonicalId);
        if (
          under.kind !== "agent" ||
          profile === null ||
          !under.handle.toLowerCase().endsWith(`/${profile}`)
        ) {
          return false;
        }
        let changed = false;
        let handle = under.handle;
        let curProfile: string | null = profile;
        for (
          let aboveId = actorAbove(canonicalId);
          aboveId !== null;
          aboveId = actorAbove(aboveId)
        ) {
          const lastSlash = handle.lastIndexOf("/");
          if (lastSlash === -1) break;
          handle = handle.slice(0, lastSlash);
          curProfile = curProfile !== null ? profileAbove(curProfile) : null;
          if (state.assignments.principals[aboveId] !== undefined) continue;
          const mapped = mapPrincipal(state.assignments, aboveId, {
            reserved: [systemActor],
          });
          if (!mapped.ok) continue;
          const ancestorCard: ActorCard = {
            actor: deriveActorSlug(aboveId),
            actorId: aboveId,
            principal: under.principal,
            profile: curProfile,
            kind: "agent",
            handle,
            name:
              curProfile !== null ? profileShownName(curProfile) : under.name,
            avatar: null,
            ...(under.via !== undefined && { via: under.via }),
          };
          state.assignments = {
            principals: {
              ...mapped.value.assignments.principals,
              [`card:${mapped.value.slug}`]: JSON.stringify(ancestorCard),
            },
          };
          changed = true;
        }
        return changed;
      };

      const baseCard: ActorCard = {
        ...identity.card,
        actorId: identity.card.actorId ?? identity.actorId,
      };
      const resolvedCard: ActorCard =
        baseCard.avatar === null && baseCard.kind === "agent"
          ? {
              ...baseCard,
              avatar: avatarFromAbove(identity.actorId),
            }
          : baseCard;
      const existing = state.assignments.principals[identity.actorId];
      const card = JSON.stringify(resolvedCard);
      if (existing !== undefined) {
        let dirty = false;
        if (cardRaw(existing) !== card) {
          state.assignments = {
            principals: {
              ...state.assignments.principals,
              [`card:${existing}`]: card,
            },
          };
          dirty = true;
        }
        if (ensureAncestors(resolvedCard)) dirty = true;
        if (dirty && fits()) await saveState();
        return existing;
      }
      const mapped = mapPrincipal(state.assignments, identity.actorId, {
        reserved: [systemActor],
      });
      if (!mapped.ok) {
        if (mapped.error.code !== "actor_collision") {
          throw badRequest(
            `the principal ${JSON.stringify(identity.actorId)} can't be an actor`,
            "invalid_request",
          );
        }
        const heldBy = mapped.error.heldBy;
        throw new HttpError(
          409,
          "actor_collision",
          `the actor slug for ${identity.actorId} is already held${heldBy === null ? "" : ` by ${heldBy}`}`,
        );
      }
      state.assignments = {
        principals: {
          ...mapped.value.assignments.principals,
          [`card:${mapped.value.slug}`]: card,
        },
      };
      ensureAncestors(resolvedCard);
      if (!fits()) {
        throw new HttpError(
          507,
          "actor_table_full",
          "this board's actor table is full: it can't take a new actor",
        );
      }
      await saveState();
      return mapped.value.slug;
    },
    authorForSlug: (slug: string | null): MessageAuthorIdentity | null => {
      if (slug === null) return null;
      const raw = cardRaw(slug);
      if (raw === null) return null;
      ensureCardCache();
      const hit = cachedBySlug.get(slug);
      if (hit !== undefined && hit.raw === raw) return hit.identity;
      const card = parseCardUncached(raw);
      if (card === null) return null;
      const identity = identityOfCard(card);
      cachedBySlug.set(slug, { raw, card, identity });
      return identity;
    },
    nextSeq: async (): Promise<number> => {
      state.seq += 1;
      const mine = state.seq;
      await saveState();
      return mine;
    },
    nextSeqBatch: async (count: number): Promise<number> => {
      if (count <= 0) return state.seq + 1;
      const first = state.seq + 1;
      state.seq += count;
      await saveState();
      return first;
    },
    onChannelRenamed: (listener) => {
      renameListeners.add(listener);
      return () => {
        renameListeners.delete(listener);
      };
    },
    onMessagePosted: (listener) => {
      postListeners.add(listener);
      return () => {
        postListeners.delete(listener);
      };
    },
    notifyMessagePosted: (event) => {
      for (const listener of postListeners) listener(event);
    },
  };
  (
    store as BoardStore & {
      _notifyChannelRenamed?: (event: { from: string; to: string }) => void;
    }
  )._notifyChannelRenamed = (event) => {
    for (const listener of renameListeners) listener(event);
  };
  return store;
}
