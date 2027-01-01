/**
 * Text an agent wrote, as a person is shown it before saying yes (docs/blood-git-logins.md, 8):
 * each character that would hide what the text is, or where it goes, is shown as `⟨U+XXXX⟩` in
 * place, and each byte that is not UTF-8 as `⟨0xXX⟩`. The same rule as `pkg/tools`'s `visible`,
 * checked against the same cases (`pkg/tools/testdata/marks.json`), so `mend answer` and the
 * console can't differ.
 */

/** Whether code point `c` is one a person can't see, or that changes how what follows reads. */
export const hidden = (c: number): boolean =>
  (c < 0x20 && c !== 0x0a) ||
  c === 0x7f ||
  (c >= 0x80 && c <= 0x9f) ||
  // Direction: embeddings and overrides, isolates, and the marks.
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069) ||
  c === 0x061c ||
  // Lines and paragraphs that end where no newline is.
  c === 0x2028 ||
  c === 0x2029 ||
  // No width: spaces, joiners, marks, the word joiner, invisible operators and the deprecated
  // format characters, interlinear annotation, the BOM.
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x2060 && c <= 0x206f) ||
  (c >= 0xfff9 && c <= 0xfffb) ||
  c === 0x00ad ||
  c === 0x034f ||
  c === 0x180e ||
  c === 0xfeff ||
  // Blank to look at: the Hangul fillers and the empty Braille pattern.
  c === 0x115f ||
  c === 0x1160 ||
  c === 0x3164 ||
  c === 0xffa0 ||
  c === 0x2800 ||
  // Selectors that change nothing a person reads: Mongolian's, musical formatting, and the
  // variation selectors. U+FE0F is `marked`'s own case: it follows ordinary emoji.
  (c >= 0x180b && c <= 0x180d) ||
  c === 0x180f ||
  (c >= 0x1d173 && c <= 0x1d17a) ||
  (c >= 0xfe00 && c <= 0xfe0f) ||
  (c >= 0xe0100 && c <= 0xe01ef) ||
  // Tags, which carry text no one sees.
  (c >= 0xe0000 && c <= 0xe007f);

/** The emoji presentation selector. */
const EMOJI_SELECTOR = 0xfe0f;

/**
 * Whether code point `c`, after `before` (a code point, or null: the text's start or a byte that
 * isn't UTF-8), is marked. U+FE0F is left as it is only right after a character that isn't itself
 * hidden, so a run of them can't carry text.
 */
const marked = (c: number, before: number | null): boolean => (c === EMOJI_SELECTOR ? before === null || hidden(before) : hidden(c));

/**
 * The code point at `i` and its length, or length 0 where the bytes there are not UTF-8
 * (overlong, a surrogate, past U+10FFFF, or cut off): `pkg/tools`'s `decode_at`.
 */
const decodeAt = (b: Uint8Array, i: number): readonly [number, number] => {
  const b0 = b[i] ?? 0;
  if (b0 < 0x80) return [b0, 1];
  let n: number;
  let min: number;
  let c: number;
  if (b0 >= 0xc2 && b0 <= 0xdf) [n, min, c] = [2, 0x80, b0 & 0x1f];
  else if (b0 >= 0xe0 && b0 <= 0xef) [n, min, c] = [3, 0x800, b0 & 0x0f];
  else if (b0 >= 0xf0 && b0 <= 0xf4) [n, min, c] = [4, 0x10000, b0 & 0x07];
  else return [0, 0];
  if (i + n > b.length) return [0, 0];
  for (let k = 1; k < n; k += 1) {
    const x = b[i + k] ?? 0;
    if ((x & 0xc0) !== 0x80) return [0, 0];
    c = (c << 6) | (x & 0x3f);
  }
  if (c < min || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) return [0, 0];
  return [c, n];
};

const hex = (v: number, digits: number): string => v.toString(16).toUpperCase().padStart(digits, "0");

/** A run of text as it is shown: as the agent wrote it, or one mark the rule made. */
export interface Part {
  readonly text: string;
  readonly mark: boolean;
  /** For a mark of a character, the character itself, which a copy of the text gives back; none for a byte. */
  readonly raw?: string;
}

/**
 * Bytes as a person is shown them, in parts: each hidden character a mark `⟨U+XXXX⟩`, each byte
 * that is not UTF-8 a mark `⟨0xXX⟩`, the rest text. A page sets the marks apart by `mark`, never by
 * their look, so a mark the agent typed out stays text.
 */
export const visibleParts = (b: Uint8Array, keep: (c: number, last: boolean) => boolean = () => false): ReadonlyArray<Part> => {
  const parts: Part[] = [];
  let text = "";
  const mark = (m: string, raw: string) => {
    if (text !== "") parts.push({ text, mark: false });
    text = "";
    parts.push(raw === "" ? { text: m, mark: true } : { text: m, mark: true, raw });
  };
  let before: number | null = null;
  for (let i = 0; i < b.length; ) {
    const [c, n] = decodeAt(b, i);
    if (n === 0) {
      mark(`⟨0x${hex(b[i] ?? 0, 2)}⟩`, "");
      before = null;
      i += 1;
      continue;
    }
    if (marked(c, before) && !keep(c, i + n === b.length)) mark(`⟨U+${hex(c, 4)}⟩`, String.fromCodePoint(c));
    else text += String.fromCodePoint(c);
    before = c;
    i += n;
  }
  if (text !== "") parts.push({ text, mark: false });
  return parts;
};

/** Bytes with each hidden character marked `⟨U+XXXX⟩` and each byte that is not UTF-8 `⟨0xXX⟩`. */
export const visibleBytes = (b: Uint8Array): string =>
  visibleParts(b)
    .map((p) => p.text)
    .join("");

/** Whether bytes hold a character `visibleBytes` marks, or bytes that are not UTF-8. */
export const hasHiddenBytes = (b: Uint8Array): boolean => {
  let before: number | null = null;
  for (let i = 0; i < b.length; ) {
    const [c, n] = decodeAt(b, i);
    if (n === 0 || marked(c, before)) return true;
    before = c;
    i += n;
  }
  return false;
};

/** Bytes from their hex, as the server writes a name that isn't UTF-8 (`path_hex`). */
export const bytesOfHex = (h: string): Uint8Array => {
  const out = new Uint8Array(Math.floor(h.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const encoder = new TextEncoder();

/** Text as a person is shown it: its UTF-8 marked. */
export const visible = (text: string): string => visibleBytes(encoder.encode(text));

export const hasHidden = (text: string): boolean => hasHiddenBytes(encoder.encode(text));

/** Text in parts, as `visibleParts`. */
export const textParts = (text: string): ReadonlyArray<Part> => visibleParts(encoder.encode(text));

/**
 * A line of code in parts, as a diff shows it: the same marks, less a tab, which code is full of,
 * and a carriage return that ends the line, as a file with Windows line endings has on each.
 */
export const lineParts = (line: string): ReadonlyArray<Part> => visibleParts(encoder.encode(line), (c, last) => c === 0x09 || (c === 0x0d && last));

/** A file's name in parts: from its bytes when they aren't UTF-8 (`path_hex`), else its text. */
export const pathParts = (path: string, pathHex?: string): ReadonlyArray<Part> => (pathHex !== undefined && pathHex !== "" ? visibleParts(bytesOfHex(pathHex)) : textParts(path));

/** A file's name as it is shown: from its bytes when they aren't UTF-8 (`path_hex`), else its text. */
export const pathShown = (path: string, pathHex?: string): string => (pathHex !== undefined && pathHex !== "" ? visibleBytes(bytesOfHex(pathHex)) : visible(path));

export const pathHidden = (path: string, pathHex?: string): boolean => (pathHex !== undefined && pathHex !== "" ? hasHiddenBytes(bytesOfHex(pathHex)) : hasHidden(path));
