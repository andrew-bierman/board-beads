/**
 * Label spelling for br. br accepts only letters, digits, `-`, `_`, and `:`
 * in a label, while this backend's labels carry `.` and `=` (`bb.state=inbox`,
 * `board.task=ready`). The br engine stores each label in a reversible
 * spelling that br accepts and turns it back on every read, so the routes
 * see exactly the labels bd would have kept.
 *
 * The spelling: letters, digits, `-`, and `:` stand as they are; every other
 * byte of the label's UTF-8 — `_` itself included — is `_` and two lowercase
 * hex digits. Because `_` never stands for itself, decoding is unambiguous,
 * and a label that needs no escaping is stored unchanged.
 */

const PLAIN = /^[A-Za-z0-9:-]$/;

/** The longest label br stores. */
export const BR_LABEL_MAX = 50;

/**
 * Whether a bd label's br spelling fits in a br label. One that doesn't (a
 * deep channel, a long value) is kept beside the issue's metadata instead.
 */
export function fitsBrLabel(label: string): boolean {
  return encodeBrLabel(label).length <= BR_LABEL_MAX;
}

/** The br spelling of a bd label. */
export function encodeBrLabel(label: string): string {
  let out = "";
  for (const char of label) {
    if (PLAIN.test(char)) {
      out += char;
      continue;
    }
    for (const byte of new TextEncoder().encode(char)) {
      out += `_${byte.toString(16).padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * The bd label a br label spells. A label that isn't a valid spelling (one
 * written by hand with a bare `_`, say) is answered as it is, so a foreign
 * label is never lost or misread as one of ours.
 */
export function decodeBrLabel(stored: string): string {
  if (!stored.includes("_")) return stored;
  const bytes: number[] = [];
  for (let i = 0; i < stored.length;) {
    const char = stored[i]!;
    if (char === "_") {
      const hex = stored.slice(i + 1, i + 3);
      if (!/^[0-9a-f]{2}$/.test(hex)) return stored;
      bytes.push(Number.parseInt(hex, 16));
      i += 3;
      continue;
    }
    bytes.push(char.charCodeAt(0));
    i += 1;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(bytes),
    );
  } catch {
    return stored;
  }
}
