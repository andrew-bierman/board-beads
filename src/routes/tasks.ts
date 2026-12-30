/**
 * The tasks routes: Board's task surface mapped onto bd/br claims and leases.
 *
 * Composed from cohesive modules under `src/routes/tasks/`:
 *   - `types.ts`: shared task row/entry/identity/claim/deps shapes and bounds.
 *   - `helpers.ts`: protocol error constructors, identity/row decoders, fencing.
 *   - `context.ts`: shared runtime (lease timers, keep-alives, reads, writes, claim engine).
 *   - `list.ts`: `tasks` listing and zero-N+1 thread summarization.
 *   - `create.ts`: `createTask`, `createTasks` (batched), and `createdTasks`.
 *   - `lifecycle.ts`: claim, renew, release, complete, fail, block, unblock,
 *     reopen, assign, setTaskNeeds, and cancel routes.
 */
import type { ProtocolMethods } from "@vercel/board";
import { guardBdRoutes } from "./unavailable.ts";
import { createTaskContext } from "./tasks/context.ts";
import { createTaskCreateRoutes } from "./tasks/create.ts";
import { createTaskLifecycleRoutes } from "./tasks/lifecycle.ts";
import { createTaskListRoutes } from "./tasks/list.ts";
import type { TaskRoutesDeps } from "./tasks/types.ts";

export type { TaskNewsEvent, TaskRoutesDeps } from "./tasks/types.ts";

/**
 * The tasks routes, as one table the backend registry spreads in. The
 * factory takes the shared store (and, when the event feed's poller is
 * wired, that poller as the claim scans' wake source) and answers the 16
 * protocol task methods keyed as the registry expects.
 */
export function createTaskRoutes(
  deps: TaskRoutesDeps,
): Partial<ProtocolMethods> {
  const ctx = createTaskContext(deps);
  const createRoutes = createTaskCreateRoutes(ctx);
  const routes: Partial<ProtocolMethods> = {
    ...createTaskListRoutes(ctx),
    ...createRoutes,
    ...createTaskLifecycleRoutes(ctx),
  };
  // One write per batch id: a retry racing its first try waits for it.
  const makeTasks = routes.createTasks;
  if (makeTasks !== undefined) {
    routes.createTasks = (caller, input, signal) =>
      input.id === undefined
        ? makeTasks(caller, input, signal)
        : ctx.store.gate.run(`batch:${input.id}`, () =>
            makeTasks(caller, input, signal),
          );
  }
  return guardBdRoutes(routes);
}
