/**
 * The threads and messages routes: Board's core conversation surface over the
 * tracker, composed from cohesive modules under `src/routes/threads/`:
 *   - `types.ts`: shared store, identity, actor card, and message entry shapes.
 *   - `helpers.ts`: row decoding, validation/error helpers, batched label/meta writes.
 *   - `task-guard.ts`: task root edit/delete write guard.
 *   - `store.ts`: `createBoardStore` (transport, persisted state, actor map, batch reads).
 *   - `channels.ts`: `discovery`, `me`, `channels`, `createChannel`, `renameChannel`, `actors`.
 *   - `messages.ts`: `channelMessages`, `threads`, `message`, `posted`, `post`,
 *     `edit`, `delete`, `react`, and `label`.
 */
import type { ProtocolMethods } from "@vercel/board";
import { guardBdRoutes } from "./unavailable.ts";
import { createChannelRoutes } from "./threads/channels.ts";
import { createMessageRoutes } from "./threads/messages.ts";
import type { BoardStore, ThreadsHooks } from "./threads/types.ts";

export { createBoardStore } from "./threads/store.ts";
export type {
  ActorCard,
  BoardStore,
  BoardStoreOptions,
  IssueRow,
  MessageEntry,
  ThreadsHooks,
} from "./threads/types.ts";

/**
 * The threads and messages routes, as one table the backend registry spreads
 * in. Sibling groups (the event feed, tasks, watchers, sync records) land as
 * their own tables beside this one.
 */
export function threadsRoutes(
  store: BoardStore,
  hooks: ThreadsHooks = {},
): Partial<ProtocolMethods> {
  return guardBdRoutes({
    ...createChannelRoutes(store, hooks),
    ...createMessageRoutes(store, hooks),
  });
}
