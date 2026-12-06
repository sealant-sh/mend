import { Schema } from "effect";

import type { GitSection } from "./manifest.ts";

// ─── Dir objects ────────────────────────────────────────────────────────────

export const DirEntryKind = Schema.Literals(["file", "symlink", "dir", "hardlink-group"]);
export type DirEntryKind = typeof DirEntryKind.Type;

/**
 * One entry of a directory listing. `mtime` is nanoseconds since the epoch, an i64 (sealantd
 * `tree.rs` `DirEntry.mtime`): decoded from a dir object's bytes it is a `bigint` holding the
 * integer exactly as written (`decodeDirObject`) — a double cannot hold today's nanosecond
 * counts — and written back the same digits (`encodeDirObject`). A `number` is nanoseconds too
 * (an entry built in memory); an RFC 3339 string is accepted as a time. `chunks` for files,
 * `target` for symlinks and hardlink groups (the group's canonical path, relative to the class
 * root), `child` for directories.
 *
 * `name` and `target` are keys (sealantd `tree.rs`, "Names that are not UTF-8"): a name that is
 * not UTF-8, or holds a character of `U+10FF80..=U+10FFFF`, is escaped byte by byte into that
 * range, and the entry carries the bytes themselves, hex, in `raw_name` (`raw_target` for a
 * symlink's text). A reader lays down the bytes (`nameBytesOf`, `symlinkTargetBytesOf`), never
 * the escaped key.
 */
export const DirEntry = Schema.Struct({
  name: Schema.String,
  kind: DirEntryKind,
  mode: Schema.Int,
  size: Schema.Int,
  mtime: Schema.Union([Schema.BigInt, Schema.Number, Schema.String]),
  chunks: Schema.optionalKey(Schema.Array(Schema.String)),
  target: Schema.optionalKey(Schema.String),
  child: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  /** The file (or its SQLite group) changed under every read sealantd made of it (`tree.rs`). */
  torn: Schema.optionalKey(Schema.Boolean),
  raw_name: Schema.optionalKey(Schema.String),
  raw_target: Schema.optionalKey(Schema.String),
});
export type DirEntry = typeof DirEntry.Type;

/** A dir object is its entries, sorted by name. */
export const DirObject = Schema.Array(DirEntry);
export type DirObject = typeof DirObject.Type;

/**
 * On the wire a dir object is `{"entries": [...]}` — sealantd's `tree::DirObject` (serde of a
 * struct with one field), the form every executor-written tree has (observed: the daemon's
 * materialiser rejects a bare array with "expected struct DirObject with 1 element"). The bare
 * array is still read, so nothing Mend wrote before this reading is unreadable.
 *
 * sealantd ADR-0015 §Capture format describes the dir object as the bare sorted array; the
 * daemon writes the wrapped form and Mend writes what the daemon reads. That section is the
 * text to amend — the format on the wire does not change.
 */
export const DirObjectWire = Schema.Union([
  Schema.Struct({ entries: Schema.Array(DirEntry) }),
  Schema.Array(DirEntry),
]);

/** `JSON.rawJSON` (ES2025, Node 21+), which TypeScript's lib does not type yet. */
interface JsonWithRawText {
  readonly rawJSON: (text: string) => unknown;
}
const writesRawText = (json: JSON): json is JSON & JsonWithRawText =>
  "rawJSON" in json && typeof Reflect.get(json, "rawJSON") === "function";

/** `JSON.stringify`, with every `bigint` written as its digits (an i64 nanosecond mtime). */
export const stringifyExact = (value: unknown): string => {
  const json = JSON;
  if (!writesRawText(json)) throw new Error("dir objects need JSON.rawJSON (Node 21 or later)");
  return JSON.stringify(value, (_key: string, field: unknown) =>
    typeof field === "bigint" ? json.rawJSON(field.toString()) : field,
  );
};

/** The bytes of a dir object as the daemon writes and reads them; a `bigint` goes out as its digits. */
export const encodeDirObject = (entries: DirObject): Uint8Array =>
  new Uint8Array(Buffer.from(stringifyExact({ entries }), "utf8"));

// ─── Names that are not UTF-8 ───────────────────────────────────────────────

/**
 * sealantd's key encoding (`tree.rs` `key_of` / `bytes_of`): a file name, a path or a symlink's
 * text is bytes; JSON strings are Unicode. The bytes read as UTF-8 when they are UTF-8 and hold no
 * character of the escape range `U+10FF80..=U+10FFFF`; otherwise every byte of an invalid
 * sequence, and every byte of an escape-range character, becomes the character `U+10FF00 + byte`.
 * The mapping is a bijection, `/` is never escaped, so a path keys component by component.
 */
const ESCAPE_BASE = 0x10_ff00;
const ESCAPE_FIRST = 0x10_ff80;

/** Length of the well-formed UTF-8 sequence starting at `at`, or 0 (Rust's `from_utf8` rules). */
const utf8SequenceAt = (bytes: Uint8Array, at: number): number => {
  const b0 = bytes[at] ?? -1;
  const inRange = (offset: number, low: number, high: number) => {
    const b = bytes[at + offset] ?? -1;
    return b >= low && b <= high;
  };
  const tail = (from: number, to: number) => {
    for (let offset = from; offset <= to; offset += 1) {
      if (!inRange(offset, 0x80, 0xbf)) return false;
    }
    return true;
  };
  if (b0 >= 0 && b0 < 0x80) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) return tail(1, 1) ? 2 : 0;
  if (b0 === 0xe0) return inRange(1, 0xa0, 0xbf) && tail(2, 2) ? 3 : 0;
  if ((b0 >= 0xe1 && b0 <= 0xec) || b0 === 0xee || b0 === 0xef) return tail(1, 2) ? 3 : 0;
  if (b0 === 0xed) return inRange(1, 0x80, 0x9f) && tail(2, 2) ? 3 : 0;
  if (b0 === 0xf0) return inRange(1, 0x90, 0xbf) && tail(2, 3) ? 4 : 0;
  if (b0 >= 0xf1 && b0 <= 0xf3) return tail(1, 3) ? 4 : 0;
  if (b0 === 0xf4) return inRange(1, 0x80, 0x8f) && tail(2, 3) ? 4 : 0;
  return 0;
};

/** The key of a byte string: sealantd `key_of`. */
export const keyOfBytes = (bytes: Uint8Array): string => {
  // Most names are UTF-8 without a character of the escape range: they are their own key. Bytes
  // that round-trip through the decoder are well-formed UTF-8 by the same rules as below.
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  if (!isEscapedKey(text) && Buffer.from(text, "utf8").equals(bytes)) return text;
  let out = "";
  let at = 0;
  while (at < bytes.length) {
    const length = utf8SequenceAt(bytes, at);
    if (length === 0) {
      out += String.fromCodePoint(ESCAPE_BASE + (bytes[at] ?? 0));
      at += 1;
      continue;
    }
    const sequence = bytes.subarray(at, at + length);
    const char = Buffer.from(sequence).toString("utf8");
    if ((char.codePointAt(0) ?? 0) >= ESCAPE_FIRST) {
      for (const byte of sequence) out += String.fromCodePoint(ESCAPE_BASE + byte);
    } else {
      out += char;
    }
    at += length;
  }
  return out;
};

/** The bytes a key stands for: sealantd `bytes_of`, the inverse of `keyOfBytes`. */
export const bytesOfKey = (key: string): Buffer => {
  // A key without a character of the escape range is its own UTF-8 (a lone surrogate encodes
  // as U+FFFD either way).
  if (!isEscapedKey(key)) return Buffer.from(key, "utf8");
  const out: Array<number> = [];
  for (const char of key) {
    const point = char.codePointAt(0) ?? 0;
    if (point >= ESCAPE_FIRST) out.push(point - ESCAPE_BASE);
    else out.push(...Buffer.from(char, "utf8"));
  }
  return Buffer.from(out);
};

/** Whether a key holds a character of the escape range: its bytes are not the key's UTF-8. */
export const isEscapedKey = (key: string): boolean => {
  for (const char of key) if ((char.codePointAt(0) ?? 0) >= ESCAPE_FIRST) return true;
  return false;
};

/**
 * Whether a git section names a ref, a symbolic ref or `HEAD` by an escaped key (sealantd
 * `gitpack.rs`: ref names and symbolic targets are keys of their bytes): a reader that does not
 * decode them writes the escaped text as the ref's name.
 */
export const gitSectionHoldsRawNames = (section: GitSection): boolean =>
  isEscapedKey(section.head) ||
  Object.keys(section.refs).some(isEscapedKey) ||
  Object.entries(section.symrefs ?? {}).some(
    ([name, target]) => isEscapedKey(name) || isEscapedKey(target),
  );

/** `raw_name` / `raw_target` for a key: the hex of its bytes when the key was escaped. */
export const rawOfKey = (key: string): string | undefined =>
  isEscapedKey(key) ? bytesOfKey(key).toString("hex") : undefined;

const HEX_BYTES = /^(?:[0-9a-fA-F]{2})*$/;

/**
 * The bytes a key and its raw field stand for: `raw` when present (hex, and it must be the bytes
 * the key encodes — sealantd's metadata reader refuses a disagreeing pair the same way); the
 * decoded key otherwise. Null when the raw field is not hex, the two disagree, or the key is not
 * one sealantd writes (a key that does not round-trip, such as one holding a lone surrogate).
 */
export const bytesOfPair = (key: string, raw: string | undefined): Buffer | null => {
  const bytes =
    raw === undefined ? bytesOfKey(key) : HEX_BYTES.test(raw) ? Buffer.from(raw, "hex") : null;
  if (bytes === null) return null;
  return keyOfBytes(bytes) === key ? bytes : null;
};

export const SLASH = 0x2f;
const isSafeNameBytes = (name: Uint8Array) =>
  name.length > 0 &&
  !name.includes(SLASH) &&
  !name.includes(0) &&
  !(name.length === 1 && name[0] === 0x2e) &&
  !(name.length === 2 && name[0] === 0x2e && name[1] === 0x2e);

/** A dir entry's name as it is on disk; null when it is not one safe name. */
export const nameBytesOf = (entry: DirEntry): Buffer | null => {
  const bytes = bytesOfPair(entry.name, entry.raw_name);
  return bytes !== null && isSafeNameBytes(bytes) ? bytes : null;
};

/** A symlink's text as it is on disk; null without a target, or when it is malformed. */
export const symlinkTargetBytesOf = (entry: DirEntry): Buffer | null => {
  if (entry.target === undefined) return null;
  const bytes = bytesOfPair(entry.target, entry.raw_target);
  return bytes !== null && bytes.length > 0 && !bytes.includes(0) ? bytes : null;
};

/**
 * A class-root-relative path (a hardlink group's `target`, a key) as the bytes of each segment;
 * null when it could leave the root or names nothing: absolute, empty, an empty, `.` or `..`
 * segment, or a segment that is not a key sealantd writes.
 */
export const pathSegmentBytes = (relPath: string): ReadonlyArray<Buffer> | null => {
  if (relPath === "" || relPath.startsWith("/")) return null;
  const out: Array<Buffer> = [];
  for (const segment of relPath.split("/")) {
    const bytes = bytesOfPair(segment, undefined);
    if (bytes === null || !isSafeNameBytes(bytes)) return null;
    out.push(bytes);
  }
  return out;
};
