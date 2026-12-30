/**
 * The br engine: answers the bd invocations this backend makes by running
 * br (beads_rust), so every route works unchanged on a br tracker. It sits
 * inside the transport (`src/bd/`), the one place processes are spawned:
 * the transport hands it bd's argv and gets back what bd would have printed
 * and exited with, so error classification, retries, and decoding stay one
 * code path for both engines.
 */
export {
  BR_LEASE_MS,
  type BrEngineContext,
  type BrExec,
  type BrOutcome,
} from "./adapter/types.ts";
export { bdIssueOf } from "./adapter/envelope.ts";
export { BrEngine } from "./adapter/engine.ts";
