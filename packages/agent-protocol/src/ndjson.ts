import { Effect } from "effect";

/**
 * The longest line a decoder keeps by default. The largest line a harness sends is a Codex
 * `thread/read` or `thread/resume` answer carrying a whole thread, and Mend already refuses a
 * Codex rollout over 64 MiB (`CODEX_CARRY_MAX_ROLLOUT_BYTES` in `@mend/sessions`), so no valid
 * line is longer than that.
 */
export const NDJSON_MAX_LINE_BYTES = 64 * 1024 * 1024;

/** Options for {@link createNdjsonDecoder}. */
export interface NdjsonDecoderOptions {
  /** Drop a line longer than this many bytes, newline excluded. Defaults to {@link NDJSON_MAX_LINE_BYTES}. */
  readonly maxLineBytes?: number;
}

/** Incremental NDJSON line decoder that preserves split UTF-8 code points and partial lines. */
export interface NdjsonDecoder {
  /** Add one arbitrary byte frame and return every complete line it finished. */
  readonly push: (bytes: Uint8Array) => ReadonlyArray<string>;
  /** Whether every received byte belongs to a newline-terminated line. */
  readonly atLineBoundary: () => boolean;
  /** Return a final unterminated line, when present. */
  readonly finish: () => ReadonlyArray<string>;
  /**
   * Bytes were lost before the next push: the host skipped output records it no longer has (a
   * journal that rotated them away). The open line is dropped, and what the next pushes bring up
   * to their first newline is kept only when it is a whole JSON object on its own, a record that
   * began on a line start. The half line before the gap is never joined to the half after it.
   */
  readonly gap: () => void;
  /**
   * The byte length of each line dropped for being over the cap since the last call. A dropped
   * line is skipped up to its newline, so the lines after it still decode.
   */
  readonly takeDropped: () => ReadonlyArray<number>;
}

const NEWLINE = 0x0a;

/**
 * Whether a line read after a gap is a whole line. Every line a harness writes is one JSON
 * object, so the tail of one whose start was lost never parses as an object: its closing braces
 * outnumber its opening ones.
 */
const isWholeJsonObject = (line: string): boolean => {
  if (!line.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};

/**
 * Create a stateful decoder for one stdio output stream. Each byte is scanned once, and a line
 * is decoded only when its newline arrives, so a code point split across frames decodes whole
 * (a newline byte never occurs inside a UTF-8 sequence).
 */
export const createNdjsonDecoder = (options: NdjsonDecoderOptions = {}): NdjsonDecoder => {
  const maxLineBytes = options.maxLineBytes ?? NDJSON_MAX_LINE_BYTES;
  const decoder = new TextDecoder();
  // The bytes of the line still open, as the frames that carried them.
  let pending: Array<Uint8Array> = [];
  let pendingBytes = 0;
  // While set, the open line is over the cap: its bytes are counted, not kept.
  let discarding = false;
  let dropped: Array<number> = [];
  let boundary = true;
  // Set by a gap until the next line closes: that line may be the tail of one whose start is gone.
  let afterGap = false;

  const decodeLine = (tail: Uint8Array): string => {
    let bytes = tail;
    if (pending.length > 0) {
      bytes = new Uint8Array(pendingBytes + tail.length);
      let offset = 0;
      for (const part of [...pending, tail]) {
        bytes.set(part, offset);
        offset += part.length;
      }
    }
    pending = [];
    pendingBytes = 0;
    return decoder.decode(bytes).replace(/\r$/, "");
  };

  const closeLine = (tail: Uint8Array, lines: Array<string>): void => {
    const tailOfLost = afterGap;
    afterGap = false;
    if (discarding || pendingBytes + tail.length > maxLineBytes) {
      dropped.push(pendingBytes + tail.length);
      pending = [];
      pendingBytes = 0;
      discarding = false;
      return;
    }
    const line = decodeLine(tail);
    if (line !== "" && (!tailOfLost || isWholeJsonObject(line))) lines.push(line);
  };

  const keepOpen = (rest: Uint8Array): void => {
    if (rest.length === 0) return;
    pendingBytes += rest.length;
    if (discarding) return;
    if (pendingBytes > maxLineBytes) {
      discarding = true;
      pending = [];
      return;
    }
    // Copy: the transport may reuse the frame's buffer once this push returns.
    pending.push(rest.slice());
  };

  return {
    push: (bytes) => {
      if (bytes.length === 0) return [];
      boundary = bytes[bytes.length - 1] === NEWLINE;
      const lines: Array<string> = [];
      let start = 0;
      for (;;) {
        const newline = bytes.indexOf(NEWLINE, start);
        if (newline < 0) break;
        closeLine(bytes.subarray(start, newline), lines);
        start = newline + 1;
      }
      keepOpen(bytes.subarray(start));
      return lines;
    },
    atLineBoundary: () => boundary,
    finish: () => {
      if (pendingBytes === 0) return [];
      const lines: Array<string> = [];
      closeLine(new Uint8Array(0), lines);
      return lines;
    },
    gap: () => {
      pending = [];
      pendingBytes = 0;
      discarding = false;
      boundary = true;
      afterGap = true;
    },
    takeDropped: () => {
      const taken = dropped;
      dropped = [];
      return taken;
    },
  };
};

/** Log a warning for each line the decoder dropped since the last call. */
export const logDroppedNdjsonLines = (
  decoder: NdjsonDecoder,
  harness: string,
): Effect.Effect<void> =>
  Effect.suspend(() =>
    Effect.forEach(
      decoder.takeDropped(),
      (bytes) =>
        Effect.logWarning(`${harness} sent an output line over the line cap; it was dropped.`).pipe(
          Effect.annotateLogs({ harness, droppedBytes: bytes }),
        ),
      { discard: true },
    ),
  );
