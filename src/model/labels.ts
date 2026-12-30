import type {
  BoardLabels,
  LabelGuardResult,
  LabelRefusal,
  LabelsApi,
} from "./types.ts";

/**
 * Board's own reserved label prefix. Keys under `AUTHOR_LABEL_PREFIX`
 * (`board.author.`) are a message's author's; every other `board.*` key is
 * reserved for the board itself (such as `board.task`). Fixed, not
 * parameterized: it is Board's rule, not ours.
 */
export const RESERVED_LABEL_PREFIX = "board.";

/**
 * Author-owned label prefix: a post sets them, and a label write sets or
 * unsets them only as whoever may edit the message.
 */
export const AUTHOR_LABEL_PREFIX = "board.author.";

/** Whether a label key is author-owned (`board.author.*`). */
export function isAuthorLabel(name: string): boolean {
  return name.startsWith(AUTHOR_LABEL_PREFIX);
}

/**
 * The bd-label encoding: `name=value`, split on the first `=`. Bijective for any value
 * (values may contain `=`); a name containing `=` or an empty name can't encode, so the
 * guard refuses them as `invalid_label` before a write is attempted.
 */
export function createLabels(options?: { namespace?: string }): LabelsApi {
  const namespace = options?.namespace ?? "bb";
  const ownPrefix = `${namespace}.`;
  const ownPrefixHasEq = ownPrefix.includes("=");

  const isOwnLabel = (name: string): boolean => name.startsWith(ownPrefix);

  const guardCallerLabel = (name: string): LabelRefusal | null => {
    if (name.startsWith(RESERVED_LABEL_PREFIX) && !isAuthorLabel(name)) {
      return { code: "reserved_label", label: name };
    }
    if (isOwnLabel(name)) {
      return { code: "reserved_label", label: name };
    }
    if (name.length === 0 || name.includes("=")) {
      return { code: "invalid_label", label: name };
    }
    return null;
  };

  const guardCallerLabels = (labels: BoardLabels): LabelGuardResult => {
    const keys = Object.keys(labels);
    if (keys.length === 0) return { ok: true };
    if (keys.length > 1) keys.sort();
    for (const name of keys) {
      const refusal = guardCallerLabel(name);
      if (refusal) return { ok: false, error: refusal };
    }
    return { ok: true };
  };

  const toBdLabels = (labels: BoardLabels): string[] => {
    const keys = Object.keys(labels);
    if (keys.length === 0) return [];
    if (keys.length > 1) keys.sort();
    const out = new Array<string>(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const name = keys[i]!;
      const value = labels[name];
      out[i] = value === undefined || value === "" ? name : `${name}=${value}`;
    }
    return out;
  };

  const fromBdLabels = (bdLabels: readonly string[]): BoardLabels => {
    const labels: Record<string, string> = {};
    for (let i = 0; i < bdLabels.length; i += 1) {
      const bdLabel = bdLabels[i]!;
      // Fast-path skip internal namespace labels (e.g. `bb.channel=...`, `bb.seq=...`)
      // before scanning for `=` or slicing name/value substrings.
      if (!ownPrefixHasEq && bdLabel.startsWith(ownPrefix)) continue;
      const eq = bdLabel.indexOf("=");
      const name = eq === -1 ? bdLabel : bdLabel.slice(0, eq);
      if (ownPrefixHasEq && isOwnLabel(name)) continue;
      if (name.length > 0) {
        const value = eq === -1 ? "" : bdLabel.slice(eq + 1);
        // Own-property write only needed for `__proto__`, which otherwise sets
        // the prototype instead of an own key.
        if (name === "__proto__") {
          Object.defineProperty(labels, name, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          labels[name] = value;
        }
      }
    }
    return labels;
  };

  return {
    namespace,
    isOwnLabel,
    guardCallerLabel,
    guardCallerLabels,
    toBdLabels,
    fromBdLabels,
  };
}

const INVALID_LABEL_CHARS = /^-|[,\p{Cc}]/u;

/**
 * A caller's whole label write, checked before any of it lands: reserved and
 * unencodable names as `guardCallerLabel` refuses them, and what bd can't be
 * handed. bd splits label arguments on commas, so one in a name or a value
 * would write a second label (a reserved one, even), and a leading `-` reads
 * as a flag. `__proto__` can't be read back as a label key.
 */
export function guardLabelWrite(
  labels: LabelsApi,
  write: { set?: BoardLabels; unset?: readonly string[] },
): LabelRefusal | null {
  const check = (name: string, value: string): LabelRefusal | null => {
    const refusal = labels.guardCallerLabel(name);
    if (refusal !== null) return refusal;
    const encoded = value === "" ? name : `${name}=${value}`;
    return name === "__proto__" || INVALID_LABEL_CHARS.test(encoded)
      ? { code: "invalid_label", label: encoded }
      : null;
  };
  if (write.set !== undefined) {
    for (const name in write.set) {
      if (!Object.hasOwn(write.set, name)) continue;
      const refusal = check(name, write.set[name]!);
      if (refusal !== null) return refusal;
    }
  }
  if (write.unset !== undefined) {
    for (let i = 0; i < write.unset.length; i += 1) {
      const refusal = check(write.unset[i]!, "");
      if (refusal !== null) return refusal;
    }
  }
  return null;
}
