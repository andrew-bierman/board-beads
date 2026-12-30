/**
 * Precompiled caller context and event filters (`by`, `mentions`, `channel`,
 * `re`, `from`, `text`, `label`, `all`) for `src/routes/events.ts`.
 */
import type { BoardEventView, Caller, MessageView } from "@vercel/board";
import { FULL_ACCESS, parseCan, type Access } from "@vercel/board/access";
import {
  actorParts,
  leads,
  mentionTerm,
  mentionsIn,
  nameOrUnder,
  underPrefix,
} from "../../model/profiles.ts";
import type { ActorCard } from "../threads.ts";
import type { EventsInput } from "../events.ts";

/** The thread key an event's payload carries; every emitted type has one. */
export function payloadThread(event: BoardEventView): string | undefined {
  if (event.type === "message.posted") return event.payload.thread;
  if (event.type === "message.edited") return event.payload.thread;
  if (event.type === "message.deleted") return event.payload.thread;
  if (event.type === "reaction.added") return event.payload.thread;
  if (event.type === "reaction.removed") return event.payload.thread;
  if (event.type === "labels.changed") return event.payload.thread;
  return undefined;
}

/** The writer an event's payload carries, or null for the types without one. */
export function payloadBy(event: BoardEventView): MessageView["by"] | null {
  if (event.type === "message.posted") return event.payload.by;
  if (event.type === "message.edited") return event.payload.by;
  if (event.type === "message.deleted") return event.payload.by;
  if (event.type === "reaction.added") return event.payload.by;
  if (event.type === "reaction.removed") return event.payload.by;
  if (event.type === "labels.changed") return event.payload.by;
  return null;
}

export interface CallerFilterContext {
  actorId: string;
  handle: string;
  access: Access;
  cards: readonly ActorCard[];
}

export function callerContextOf(
  caller: Caller,
  cards: readonly ActorCard[],
): CallerFilterContext {
  if ("identity" in caller) {
    return {
      actorId: caller.identity.author.actor,
      handle: caller.identity.actor.handle,
      access: caller.identity.principal.access,
      cards,
    };
  }
  const actorId =
    caller.self === null ? "board:client" : `board:client:${caller.self}`;
  const access =
    caller.can === undefined
      ? FULL_ACCESS
      : FULL_ACCESS.narrow(parseCan(caller.can));
  return {
    actorId,
    handle: caller.self ?? "client",
    access,
    cards,
  };
}

/** Whether the query's filters need actor directory cards for handle/ID expansion. */
export function inputNeedsActorCards(input: EventsInput): boolean {
  return (
    input.by !== undefined ||
    (input.mentions !== undefined && input.mentions !== "")
  );
}

function resolveActorsByName(
  name: string,
  cards: readonly ActorCard[],
): ActorCard[] {
  const lower = name.toLowerCase();
  const byId = cards.filter(
    (card) => card.actorId === name || card.actor === name,
  );
  if (byId.length > 0) return byId;
  return cards.filter((card) => card.handle.toLowerCase() === lower);
}

export function compileByFilter(
  raw: string,
  ctx: CallerFilterContext,
): (by: MessageView["by"] | null, handle: string | undefined) => boolean {
  if (raw === "me") {
    const actorId = ctx.actorId;
    return (by) => {
      if (by === null) return false;
      const canonical =
        by.profile !== null && by.principal !== ""
          ? `${by.principal}+${by.profile}`
          : by.principal || by.actor;
      return by.actor === actorId || canonical === actorId;
    };
  }
  const { name, under } = nameOrUnder(raw);
  const matchedCards = resolveActorsByName(name, ctx.cards);
  const actorIds = new Set<string>([name]);
  const principals = new Set<string>();
  const prefixes: string[] = [];
  for (const card of matchedCards) {
    const id = card.actorId ?? card.actor;
    actorIds.add(id);
    actorIds.add(card.actor);
    if (under) {
      if (actorParts(id).profile === null) principals.add(id);
      const pref = underPrefix(id);
      if (pref !== null) prefixes.push(pref);
    }
  }
  if (under && name.includes(":")) {
    if (actorParts(name).profile === null) principals.add(name);
    const pref = underPrefix(name);
    if (pref !== null) prefixes.push(pref);
  }
  const target = name.toLowerCase();
  const targetPrefix = under ? `${target}/` : "";
  return (by, handle) => {
    if (by !== null) {
      const canonical =
        by.profile !== null && by.principal !== ""
          ? `${by.principal}+${by.profile}`
          : by.principal !== ""
            ? by.principal
            : by.actor;
      if (actorIds.has(by.actor) || actorIds.has(canonical)) return true;
      if (under) {
        if (principals.has(by.principal)) return true;
        for (let i = 0; i < prefixes.length; i += 1) {
          if (leads(prefixes[i]!, canonical)) return true;
        }
      }
    }
    if (handle !== undefined) {
      const lower = handle.toLowerCase();
      if (lower === target) return true;
      if (under && lower.startsWith(targetPrefix)) return true;
    }
    return false;
  };
}

export function matchesByFilter(
  raw: string,
  by: MessageView["by"] | null,
  handle: string | undefined,
  ctx: CallerFilterContext,
): boolean {
  return compileByFilter(raw, ctx)(by, handle);
}

export function compileMentionsFilter(
  raw: string,
  ctx: CallerFilterContext,
): (text: string) => boolean {
  const cleaned = raw.replace(/^@/, "");
  if (cleaned === "me") {
    const terms = [ctx.actorId];
    if (ctx.handle !== "") terms.push(mentionTerm(ctx.handle));
    const needle = { terms, prefixes: [] as string[] };
    return (text) => mentionsIn(text, needle);
  }
  const { name, under } = nameOrUnder(cleaned);
  const terms = new Set<string>();
  const prefixes = new Set<string>();
  const add = (term: string): void => {
    terms.add(term);
    if (!under) return;
    const prefix = term.includes(":") ? underPrefix(term) : `${term}/`;
    if (prefix !== null) prefixes.add(prefix);
  };
  add(mentionTerm(name));
  if (ctx.access.readsAll) {
    for (const card of resolveActorsByName(name, ctx.cards)) {
      const id = card.actorId ?? card.actor;
      add(id);
      if (card.actor !== id) add(card.actor);
      add(mentionTerm(card.handle));
    }
  }
  const needle = { terms: [...terms], prefixes: [...prefixes] };
  return (text) => mentionsIn(text, needle);
}

export function matchesMentionsFilter(
  raw: string,
  text: string,
  ctx: CallerFilterContext,
): boolean {
  return compileMentionsFilter(raw, ctx)(text);
}

export function hasMessageFilter(input: EventsInput): boolean {
  return (
    input.channel !== undefined ||
    input.re !== undefined ||
    input.by !== undefined ||
    (input.mentions !== undefined && input.mentions !== "") ||
    input.from !== undefined ||
    (input.text !== undefined && input.text !== "") ||
    (input.label !== undefined && input.label.length > 0)
  );
}

export type CompiledEventMatcher = (
  event: BoardEventView,
  priorLabels?: MessageView["labels"],
) => boolean;

export function compileEventFilter(
  input: EventsInput,
  ctx: CallerFilterContext,
): CompiledEventMatcher {
  const anyMessageFilter = hasMessageFilter(input);
  const channelFilter = input.channel;
  const channelBase =
    channelFilter !== undefined && channelFilter.endsWith("/")
      ? channelFilter.slice(0, -1)
      : null;
  const byMatcher =
    input.by !== undefined ? compileByFilter(input.by, ctx) : null;
  const mentionsMatcher =
    input.mentions !== undefined && input.mentions !== ""
      ? compileMentionsFilter(input.mentions, ctx)
      : null;
  const textLower =
    input.text !== undefined && input.text !== ""
      ? input.text.toLowerCase()
      : null;
  const labelFilter = input.label;
  const reFilter = input.re;
  const fromFilter = input.from;

  return (event, priorLabels) => {
    if (event.type === "channel.renamed") {
      return (
        input.all === true &&
        !anyMessageFilter &&
        ctx.access.readable(event.payload.from) &&
        ctx.access.readable(event.payload.to)
      );
    }
    const message = event.message;
    if (
      message === undefined
        ? !ctx.access.readsAll
        : !ctx.access.readable(message.channel)
    ) {
      return false;
    }
    if (channelFilter !== undefined) {
      if (message === undefined) return false;
      if (channelBase !== null) {
        if (
          message.channel !== channelBase &&
          !message.channel.startsWith(channelFilter)
        ) {
          return false;
        }
      } else if (message.channel !== channelFilter) {
        return false;
      }
    }
    if (reFilter !== undefined && payloadThread(event) !== reFilter) {
      return false;
    }
    if (byMatcher !== null) {
      const by = payloadBy(event);
      if (!byMatcher(by, message?.author?.handle)) return false;
    }
    if (mentionsMatcher !== null) {
      if (message === undefined) return false;
      if (!mentionsMatcher(message.text)) return false;
    }
    if (fromFilter !== undefined) {
      if (message === undefined) return false;
      const matched =
        fromFilter === "board"
          ? message.from === null
          : message.from === fromFilter;
      if (!matched) return false;
    }
    if (textLower !== null) {
      if (message === undefined) return false;
      if (!message.text.toLowerCase().includes(textLower)) return false;
    }
    if (labelFilter !== undefined) {
      // Matched before the event or after it: a `board.task=ready` feed shows
      // the claim whose message left `ready`, and the readying whose message
      // arrived at it. A task state's event carries both, its prior labels
      // beside its message's own.
      const matched = (labels: MessageView["labels"] | undefined): boolean => {
        if (labels === undefined) return false;
        for (const [key, values] of labelFilter) {
          const carried = labels[key];
          if (values === null) {
            if (carried === undefined) return false;
          } else if (!values.some((value) => carried === value)) {
            return false;
          }
        }
        return true;
      };
      if (!matched(message?.labels) && !matched(priorLabels)) return false;
    }
    return true;
  };
}
