/**
 * The journal consumer: tails bd's events journal through the transport's
 * typed read, translates journal rows into Board event shapes through the
 * model layer, and maintains the seq checkpoint that the events feed and
 * the wake subscribers advance on.
 */
export {
  type AuthorLookup,
  type BdReadTransport,
  type EnrichmentDeps,
  type EventPoller,
  type EventPollerDeps,
  type EventTranslator,
  type HistoryEntry,
  type JournalSignal,
  type JournalWarning,
  type MessageHistory,
  type MoveLedger,
  type PollerStatus,
  type RowOutcome,
  type TranslatedEvent,
  type TranslatorDeps,
} from "./poller/types.ts";
export { createMessageLoader } from "./poller/snapshot.ts";
export { createMessageHistory, createMoveLedger } from "./poller/history.ts";
export {
  changeSource,
  createEventTranslator,
  postedEvent,
} from "./poller/translator.ts";
export { createEventPoller } from "./poller/poller.ts";
