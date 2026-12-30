import type { Caller, Protocol, ProtocolMethods } from "@vercel/board";
import type { BdResult } from "../../bd/transport.ts";
import type { guardLabelWrite } from "../../model/labels.ts";
import type {
  JsonValue,
  LabelsApi,
  MessageLink,
  MessageMeta,
} from "../../model/types.ts";
import type { PersistedStore, RouteCaller } from "../../state/persisted.ts";
import type { AttachmentResolver } from "../files.ts";
import type { BoardStore, MessageEntry } from "../threads.ts";

/** The longest inbox event ID a board takes (the protocol's own bound). */
export const INBOX_EVENT_ID_MAX: number = 300;
/** Inbox page size and queue batch, as the protocol bounds them. */
export const INBOX_LIMIT_DEFAULT = 10;
export const INBOX_LIMIT_MAX = 50;
export const INBOX_BATCH_MAX = 50;
/** An inbox lease, like a match lease: five minutes. */
export const INBOX_LEASE_MS: number = 5 * 60_000;
/** Tries an inbox event gets before it is given up on. */
export const INBOX_TRIES_MAX = 5;
/** The message text bound, as the threads routes hold it. */
export const MESSAGE_TEXT_MAX = 10_000;

export type SyncRouteTable = Pick<
  ProtocolMethods,
  | "syncImport"
  | "syncReceipt"
  | "syncThread"
  | "syncFind"
  | "syncCopies"
  | "inboxPush"
  | "inboxNext"
  | "inboxAck"
  | "inbox"
  | "typing"
  | "readSource"
  | "joinSource"
  | "synced"
  | "linked"
>;

export interface SyncRouteDeps {
  store: BoardStore;
  /** Turns a copied file's attachment ID into the file; without one, links carry no copies. */
  attachments?: AttachmentResolver;
}

export interface SyncRoutes {
  routes: SyncRouteTable;
}

/** A link as an import sends it: a copied file names its attachment by ID. */
export type ImportLink = NonNullable<
  Extract<Protocol["syncImport"]["input"], { op: "links" }>["links"]
>[number];

export interface PlatformUser {
  id: string;
  handle: string;
  name: string;
  avatar: string | null;
  isBot: boolean;
  person?: string;
}

export interface SyncContext {
  readonly store: BoardStore;
  readonly state: PersistedStore;
  readonly labels: LabelsApi;
  storedLinks(
    caller: Caller,
    links: readonly ImportLink[] | undefined,
  ): Promise<MessageLink[]>;
  entryOf(id: string): Promise<MessageEntry | null>;
  readableEntry(who: RouteCaller, id: string): Promise<MessageEntry>;
  addLabels(id: string, toAdd: readonly string[], actor: string): Promise<void>;
  removeLabels(
    id: string,
    toRemove: readonly string[],
    actor: string,
  ): Promise<void>;
  applyLabelChanges(
    id: string,
    toAdd: readonly string[],
    toRemove: readonly string[],
    actor: string,
  ): Promise<void>;
  ensureLabelWrite(write: Parameters<typeof guardLabelWrite>[1]): void;
  currentEntry(id: string): Promise<MessageEntry>;
  writeIssue(
    id: string,
    meta: MessageMeta,
    actor: string,
    text?: string,
    seq?: number,
    title?: string,
  ): Promise<BdResult>;
  createIssue(input: {
    title: string;
    text: string;
    dep?: string | null;
    actor: string;
  }): Promise<string>;
  findByClientId(clientId: string): Promise<string | null>;
  threadOfExternal(externalThread: string): Promise<string | null>;
  messageOfExternal(
    externalThread: string,
    externalMessage: string,
  ): Promise<string | null>;
  repairMapping(id: string, owner: string): Promise<void>;
  targetsOf(boardThread: string): Promise<Record<string, JsonValue>[]>;
  mapPlatformUser(
    who: RouteCaller,
    user: PlatformUser,
    from: string | null,
    onlyIfUnknown?: boolean,
  ): Promise<string>;
  resolveChanged(
    who: RouteCaller,
    body: {
      origin?: { thread: string; message?: string } | null;
      message?: string;
    },
    from: string | null,
  ): Promise<{ id: string; entry?: MessageEntry }>;
}
