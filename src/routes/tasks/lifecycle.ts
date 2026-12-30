import type { ProtocolMethods } from "@vercel/board";
import type { TaskContext } from "./context.ts";
import { createTaskClaimRoutes } from "./lifecycle/claims.ts";
import { createTaskMutationRoutes } from "./lifecycle/mutations.ts";
import { createLifecycleKeys } from "./lifecycle/shared.ts";
import { createTaskTransitionRoutes } from "./lifecycle/transitions.ts";

export function createTaskLifecycleRoutes(
  ctx: TaskContext,
): Pick<
  ProtocolMethods,
  | "claimReadyTask"
  | "claimTask"
  | "renewTask"
  | "releaseTask"
  | "completeTask"
  | "failTask"
  | "blockTask"
  | "unblockTask"
  | "reopenTask"
  | "assignTask"
  | "setTaskNeeds"
  | "cancelTask"
> {
  const keys = createLifecycleKeys(ctx);
  return {
    ...createTaskClaimRoutes(ctx, keys),
    ...createTaskTransitionRoutes(ctx, keys),
    ...createTaskMutationRoutes(ctx, keys),
  };
}
