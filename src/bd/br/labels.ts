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

const PLAIN_ASCII = (() => {
  const table = new Uint8Array(128);
  const plain =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:-";
  for (let i = 0; i < plain.length; i += 1) {
    table[plain.charCodeAt(i)] = 1;
  }
  return table;
})();

const HEX_LOWER_ESCAPE = Array.from(
  { length: 256 },
  (_, byte) => `_${byte.toString(16).padStart(2, "0")}`,
);

const ASCII_CHARS = Array.from({ length: 128 }, (_, code) =>
  String.fromCharCode(code),
);

const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function hexNibbleLower(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** The longest label br stores. */
export const BR_LABEL_MAX = 50;

/**
 * Whether a bd label's br spelling fits in a br label. One that doesn't (a
 * deep channel, a long value) is kept beside the issue's metadata instead.
 */
export function fitsBrLabel(label: string): boolean {
  let encodedLen = 0;
  for (let i = 0; i < label.length; i += 1) {
    const code = label.charCodeAt(i);
    if (code < 0x80) {
      encodedLen += PLAIN_ASCII[code] === 1 ? 1 : 3;
    } else if (code < 0x800) {
      encodedLen += 6;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < label.length) {
      const next = label.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        encodedLen += 12;
        i += 1;
      } else {
        encodedLen += 9;
      }
    } else {
      encodedLen += 9;
    }
    if (encodedLen > BR_LABEL_MAX) return false;
  }
  return true;
}

/** The br spelling of a bd label. */
export function encodeBrLabel(label: string): string {
  let firstEscape = -1;
  for (let i = 0; i < label.length; i += 1) {
    const code = label.charCodeAt(i);
    if (code >= 0x80 || PLAIN_ASCII[code] === 0) {
      firstEscape = i;
      break;
    }
  }
  if (firstEscape === -1) return label;

  let out = firstEscape > 0 ? label.slice(0, firstEscape) : "";
  for (let i = firstEscape; i < label.length; i += 1) {
    const code = label.charCodeAt(i);
    if (code < 0x80) {
      out +=
        PLAIN_ASCII[code] === 1 ? ASCII_CHARS[code]! : HEX_LOWER_ESCAPE[code]!;
      continue;
    }
    let ch = label[i]!;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < label.length) {
      const next = label.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        ch = label.slice(i, i + 2);
        i += 1;
      }
    }
    const bytes = UTF8_ENCODER.encode(ch);
    for (let b = 0; b < bytes.length; b += 1) {
      out += HEX_LOWER_ESCAPE[bytes[b]!]!;
    }
  }
  return out;
}

function decodeBrLabelUtf8(stored: string): string {
  const bytes = new Uint8Array(stored.length);
  let write = 0;
  for (let i = 0; i < stored.length;) {
    const code = stored.charCodeAt(i);
    if (code === 0x5f) {
      if (i + 2 >= stored.length) return stored;
      const hi = hexNibbleLower(stored.charCodeAt(i + 1));
      const lo = hexNibbleLower(stored.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) return stored;
      bytes[write] = (hi << 4) | lo;
      write += 1;
      i += 3;
      continue;
    }
    bytes[write] = code;
    write += 1;
    i += 1;
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes.subarray(0, write));
  } catch {
    return stored;
  }
}

/**
 * The bd label a br label spells. A label that isn't a valid spelling (one
 * written by hand with a bare `_`, say) is answered as it is, so a foreign
 * label is never lost or misread as one of ours.
 */
export function decodeBrLabel(stored: string): string {
  const firstUnderscore = stored.indexOf("_");
  if (firstUnderscore === -1) return stored;

  // Fast ASCII path: 99.9% of labels (e.g. `bb_2echannel_3dgeneral`) contain only
  // ASCII chars and ASCII hex escapes (`< 0x80`), requiring zero TypedArray or TextDecoder calls.
  for (let p = 0; p < firstUnderscore; p += 1) {
    if (stored.charCodeAt(p) >= 0x80) return decodeBrLabelUtf8(stored);
  }

  let out = firstUnderscore > 0 ? stored.slice(0, firstUnderscore) : "";
  let plainStart = -1;
  for (let i = firstUnderscore; i < stored.length;) {
    const code = stored.charCodeAt(i);
    if (code === 0x5f) {
      if (plainStart !== -1) {
        out += stored.slice(plainStart, i);
        plainStart = -1;
      }
      if (i + 2 >= stored.length) return stored;
      const hi = hexNibbleLower(stored.charCodeAt(i + 1));
      const lo = hexNibbleLower(stored.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) return stored;
      const byte = (hi << 4) | lo;
      if (byte >= 0x80) return decodeBrLabelUtf8(stored);
      out += ASCII_CHARS[byte]!;
      i += 3;
      continue;
    }
    if (code >= 0x80) return decodeBrLabelUtf8(stored);
    if (plainStart === -1) plainStart = i;
    i += 1;
  }
  if (plainStart !== -1) {
    out += stored.slice(plainStart);
  }
  return out;
}
