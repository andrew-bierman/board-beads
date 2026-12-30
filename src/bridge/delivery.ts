import {
  BoardError,
  type ActorView,
  type Board,
  type BoardEventView,
  type MessageView,
} from "@vercel/board";
import { RESERVED_LABEL_PREFIX } from "../model/labels.ts";
import { ATTACHMENTS_PER_MESSAGE_MAX } from "../routes/files.ts";
import type { BridgeSide } from "./bridge.ts";
import { Unbridgeable, permanent, type BoundedLru } from "./cache.ts";

export type Delivery = "delivered" | "duplicate" | "superseded";

export interface Side {
  name: BridgeSide;
  board: Board;
}

export interface Lane {
  from: Side;
  to: Side;
  /** The channel on the sending board. */
  channel: string;
  cursorKey: string;
}

export interface BridgeDeliveryDeps {
  readonly key: string;
  readonly peerChannel: (from: Side, channel: string) => string | null;
  readonly threadRoots: BoundedLru<string>;
  readonly counterparts: BoundedLru<{ message: string; thread: string }>;
  readonly receiptedThreads: BoundedLru<true>;
}

const EMPTY_FILES: { ids: string[]; notes: string[] } = { ids: [], notes: [] };

/**
 * Classifies an event before acquiring the cross-lane serialization lock so
 * echoes and non-bridged events never stall active deliveries on other lanes.
 */
export function classifyPreLock(
  event: BoardEventView,
  key: string,
): "echo" | "skip" | "process" {
  switch (event.type) {
    case "message.posted":
      if (event.payload.from === key) return "echo";
      if (
        event.payload.noSync ||
        event.message === undefined ||
        event.message.deleted
      ) {
        return "skip";
      }
      return "process";
    case "message.edited":
    case "message.deleted":
    case "reaction.added":
    case "reaction.removed":
      if (event.payload.from === key) return "echo";
      return event.message === undefined ? "skip" : "process";
    default:
      return "skip";
  }
}

/** Strips reserved board labels in a single pass; returns null when none remain. */
export function filterBridgeLabels(
  labels: Readonly<Record<string, string>>,
): Record<string, string> | null {
  let out: Record<string, string> | null = null;
  for (const name in labels) {
    if (
      !Object.hasOwn(labels, name) ||
      name.startsWith(RESERVED_LABEL_PREFIX)
    ) {
      continue;
    }
    if (out === null) out = {};
    out[name] = labels[name] as string;
  }
  return out;
}

export interface BridgeDelivery {
  carry(lane: Lane, event: BoardEventView): Promise<Delivery | "echo" | null>;
}

export function createBridgeDelivery(deps: BridgeDeliveryDeps): BridgeDelivery {
  const { key, peerChannel, threadRoots, counterparts, receiptedThreads } =
    deps;

  /** A thread as the other board names it: by its root, under the sender's name. */
  const threadId = (from: Side, root: string): string =>
    `${key}:${from.name}:${root}`;

  /** A platform user of the bridge's key, standing for whoever wrote on the other board. */
  const authorOf = (
    id: string | undefined,
    actor: ActorView | null | undefined,
  ) => ({
    id: `${key}:user:${id ?? "unknown"}`,
    handle: actor?.handle ?? "unknown",
    name: actor?.name ?? actor?.handle ?? "unknown",
    avatar: actor?.avatar ?? null,
    isBot:
      actor === null || actor === undefined ? true : actor.kind !== "person",
  });

  /** One message by its ID, from the thread around it. */
  async function readMessage(
    board: Board,
    id: string,
  ): Promise<MessageView | null> {
    try {
      const view = await board.thread(id);
      if (view.message.id === id) return view.message;
      return view.replies.find((reply) => reply.id === id) ?? null;
    } catch (error) {
      if (error instanceof BoardError && error.status === 404) return null;
      throw error;
    }
  }

  /** The message on `to` that stands for `message` on `from`, if there is one. */
  async function counterpart(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<{ message: string; thread: string } | null> {
    const cacheKey = `${from.name}:${message.id}`;
    const cached = counterparts.get(cacheKey);
    if (cached !== undefined) return cached;
    const found = await to.board.syncFind({
      thread: threadId(from, message.re ?? message.id),
      message: message.id,
    });
    if (found.message === null || found.thread === null) return null;
    const resolved = { message: found.message, thread: found.thread };
    counterparts.set(cacheKey, resolved);
    return resolved;
  }

  async function resolveCopyRoot(
    to: Side,
    from: Side,
    root: string,
    knownBoardThread?: string,
  ): Promise<string | null> {
    const rootCacheKey = `${from.name}:${root}`;
    const cachedRoot = threadRoots.get(rootCacheKey);
    if (cachedRoot !== undefined) return cachedRoot;

    let boardThread = knownBoardThread ?? null;
    if (boardThread === null) {
      const found = await to.board.syncFind({ thread: threadId(from, root) });
      boardThread = found.thread;
    }
    if (boardThread === null) return null;

    const copyRoot = (await to.board.syncThread(boardThread)).root;
    threadRoots.set(rootCacheKey, copyRoot);
    return copyRoot;
  }

  /** Files a message carries, copied in parallel; what can't go becomes a note. */
  async function carryFiles(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<{ ids: string[]; notes: string[] }> {
    const { attachments } = message;
    if (attachments.length === 0) return EMPTY_FILES;

    const carryCount = Math.min(
      attachments.length,
      ATTACHMENTS_PER_MESSAGE_MAX,
    );
    const slice =
      carryCount === attachments.length
        ? attachments
        : attachments.slice(0, carryCount);
    const results = await Promise.all(
      slice.map(async (file): Promise<{ id?: string; note?: string }> => {
        try {
          const response = await from.board.download(file.id);
          const data = new Uint8Array(await response.arrayBuffer());
          const stored = await to.board.upload({
            data,
            name: file.name,
            type: file.type,
          });
          return { id: stored.id };
        } catch (error) {
          // A board that's briefly away gets the whole message again, file and all.
          if (!permanent(error)) throw error;
          return { note: `[file: ${file.name}]` };
        }
      }),
    );

    const ids: string[] = [];
    const notes: string[] = [];
    for (const res of results) {
      if (res.id !== undefined) ids.push(res.id);
      if (res.note !== undefined) notes.push(res.note);
    }
    for (let i = carryCount; i < attachments.length; i += 1) {
      notes.push(`[file: ${attachments[i]?.name ?? ""}]`);
    }
    return { ids, notes };
  }

  /** Records the copy on the sending board, where `vb sync` shows it. Safe to repeat. */
  async function receipt(
    from: Side,
    to: Side,
    message: MessageView,
    copy: string,
    copyRoot: string,
    isFreshImport = false,
  ): Promise<void> {
    const root = message.re ?? message.id;
    const target = threadId(to, copyRoot);
    const threadTargetKey = `${from.name}:${root}|${target}`;
    if (!receiptedThreads.get(threadTargetKey)) {
      await from.board.syncReceipt({
        kind: "thread",
        message: message.id,
        target,
        targetKind: "thread",
        cause: "request",
      });
      receiptedThreads.set(threadTargetKey, true);
    }
    let needMessageReceipt = isFreshImport;
    if (!needMessageReceipt) {
      const copies = await from.board.syncCopies([message.id]);
      needMessageReceipt = copies[message.id]?.[target] === undefined;
    }
    if (needMessageReceipt) {
      await from.board.syncReceipt({
        kind: "message",
        message: message.id,
        target,
        external: { thread: target, message: copy },
      });
    }
    threadRoots.set(`${from.name}:${root}`, copyRoot);
    threadRoots.set(`${to.name}:${copyRoot}`, root);
    counterparts.set(`${from.name}:${message.id}`, {
      message: copy,
      thread: copyRoot,
    });
    counterparts.set(`${to.name}:${copy}`, {
      message: message.id,
      thread: root,
    });
  }

  async function deliverPost(
    from: Side,
    to: Side,
    message: MessageView,
  ): Promise<Delivery> {
    const root = message.re ?? message.id;
    const thread = threadId(from, root);

    const known = await counterpart(from, to, message);
    if (known !== null) {
      const copyRoot =
        (await resolveCopyRoot(to, from, root, known.thread)) ?? known.thread;
      await receipt(from, to, message, known.message, copyRoot, false);
      return "duplicate";
    }

    const channel = peerChannel(from, message.channel);
    if (channel === null) {
      throw new Unbridgeable(`${message.channel} isn't a bridged channel`);
    }

    let re: string | undefined;
    if (message.re !== null) {
      let resolvedRoot = await resolveCopyRoot(to, from, root);
      if (resolvedRoot === null) {
        // A reply whose root never crossed (the bridge began after it): carry the root first.
        const rootMessage = await readMessage(from.board, message.re);
        if (rootMessage === null || rootMessage.deleted) {
          throw new Unbridgeable(`the thread's root ${message.re} is gone`);
        }
        await deliverPost(from, to, rootMessage);
        resolvedRoot = await resolveCopyRoot(to, from, root);
        if (resolvedRoot === null) {
          throw new Unbridgeable(`the thread's root ${message.re} didn't land`);
        }
      }
      re = resolvedRoot;
    }

    const { ids, notes } = await carryFiles(from, to, message);
    const text =
      notes.length === 0
        ? message.text
        : message.text
          ? `${message.text}\n${notes.join("\n")}`
          : notes.join("\n");
    const labels = filterBridgeLabels(message.labels);
    const imported = await to.board.syncImport({
      op: "post",
      from: key,
      author: authorOf(message.by.actor, message.author),
      ...(re === undefined ? { channel } : { re }),
      text: text === "" && ids.length === 0 ? "(empty)" : text,
      ...(labels !== null ? { labels } : {}),
      ...(ids.length > 0 ? { attachments: ids } : {}),
      origin: {
        channel: `${key}:${from.name}`,
        thread,
        subthread: null,
        message: message.id,
        context: null,
      },
      id: `${key}:${from.name}:${message.id}`,
    });
    if (imported.message === null) {
      throw new Unbridgeable(
        `the ${to.name} board kept the post off: ${(imported.dropped ?? []).join("; ") || "no reason given"}`,
      );
    }
    const copyRoot = re ?? imported.message;
    threadRoots.set(`${from.name}:${root}`, copyRoot);
    counterparts.set(`${from.name}:${message.id}`, {
      message: imported.message,
      thread: copyRoot,
    });
    await receipt(from, to, message, imported.message, copyRoot, true);
    return "delivered";
  }

  function carried(
    from: Side,
    message: MessageView,
    actor: BoardEventView["actor"],
  ) {
    return {
      from: key,
      author: authorOf(actor?.id, actor),
      origin: {
        thread: threadId(from, message.re ?? message.id),
        message: message.id,
      },
    };
  }

  async function deliverEdit(
    from: Side,
    to: Side,
    message: MessageView,
    editedAt: string,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    const current = await readMessage(to.board, twin.message);
    if (current === null || current.deleted) return "duplicate";
    if (current.text === message.text) return "duplicate";
    // Concurrent edits settle on the later one; a tie goes to the remote board.
    if (current.editedAt !== null) {
      const theirs = Date.parse(current.editedAt);
      const ours = Date.parse(editedAt);
      if (from.name === "local" ? theirs >= ours : theirs > ours) {
        return "superseded";
      }
    }
    await to.board.syncImport({
      op: "edit",
      ...carried(from, message, actor),
      text: message.text,
    });
    return "delivered";
  }

  async function deliverDelete(
    from: Side,
    to: Side,
    message: MessageView,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    const current = await readMessage(to.board, twin.message);
    if (current === null || current.deleted) {
      counterparts.delete(`${from.name}:${message.id}`);
      counterparts.delete(`${to.name}:${twin.message}`);
      return "duplicate";
    }
    await to.board.syncImport({
      op: "delete",
      ...carried(from, message, actor),
    });
    counterparts.delete(`${from.name}:${message.id}`);
    counterparts.delete(`${to.name}:${twin.message}`);
    return "delivered";
  }

  async function deliverReaction(
    from: Side,
    to: Side,
    message: MessageView,
    emoji: string,
    removed: boolean,
    actor: BoardEventView["actor"],
  ): Promise<Delivery | null> {
    const twin = await counterpart(from, to, message);
    if (twin === null) return null;
    await to.board.syncImport({
      op: "react",
      ...carried(from, message, actor),
      emoji,
      ...(removed ? { remove: true } : {}),
    });
    return "delivered";
  }

  /** What an event does on the other board, or null when it isn't the bridge's to carry. */
  async function carry(
    lane: Lane,
    event: BoardEventView,
  ): Promise<Delivery | "echo" | null> {
    const { from, to } = lane;
    switch (event.type) {
      case "message.posted": {
        if (event.payload.from === key) return "echo";
        if (event.payload.noSync || event.message === undefined) return null;
        if (event.message.deleted) return null;
        return deliverPost(from, to, event.message);
      }
      case "message.edited": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverEdit(
          from,
          to,
          event.message,
          event.createdAt,
          event.actor,
        );
      }
      case "message.deleted": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverDelete(from, to, event.message, event.actor);
      }
      case "reaction.added":
      case "reaction.removed": {
        if (event.payload.from === key) return "echo";
        if (event.message === undefined) return null;
        return deliverReaction(
          from,
          to,
          event.message,
          event.payload.emoji,
          event.type === "reaction.removed",
          event.actor,
        );
      }
      default:
        return null;
    }
  }

  return { carry };
}
