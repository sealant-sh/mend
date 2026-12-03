/**
 * What Mend keeps of an item's text once it outgrows `ITEM_TEXT_LIMIT`: its first
 * `ITEM_TEXT_HEAD` characters, this marker, and the most recent rest. A command's output streams
 * into one item, and Codex alone sends up to 10,000 deltas a command: kept whole, one item grew
 * past the 10 MiB a conversation stream's frame may hold and stopped every live update of the
 * session for good (SLNT-1478).
 */
export const ITEM_TEXT_GAP =
  "\n\n[… Mend left out the middle of this output: it was too long to keep. The start and the most recent part are shown. …]\n\n";

/**
 * The most characters an item's text holds. Each UTF-16 unit encodes to at most 6 bytes in JSON
 * (`\u001b`), so a full item stays near 3 MiB on the wire, well inside the 10 MiB frame.
 */
export const ITEM_TEXT_LIMIT = 512 * 1024;

/** The characters of an item's start kept in front of the gap. */
export const ITEM_TEXT_HEAD = 64 * 1024;

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * `text` within `ITEM_TEXT_LIMIT`: unchanged when it fits; else its start, `ITEM_TEXT_GAP` and its
 * end. Applying it again after more text is appended keeps the same start and one gap, so an
 * adapter can append each delta to the kept text and cap again, with memory bounded. A cut never
 * splits a surrogate pair.
 */
export const capItemText = (text: string): string => {
  if (text.length <= ITEM_TEXT_LIMIT) return text;
  // Text capped before holds its gap right after its start: one character earlier when that
  // start ended before a surrogate pair.
  const gapAt = [ITEM_TEXT_HEAD, ITEM_TEXT_HEAD - 1].find((at) =>
    text.startsWith(ITEM_TEXT_GAP, at),
  );
  const headEnd =
    gapAt ??
    (isLowSurrogate(text.charCodeAt(ITEM_TEXT_HEAD)) ? ITEM_TEXT_HEAD - 1 : ITEM_TEXT_HEAD);
  const afterHead = gapAt === undefined ? headEnd : headEnd + ITEM_TEXT_GAP.length;
  const tailLength = ITEM_TEXT_LIMIT - headEnd - ITEM_TEXT_GAP.length;
  let tailStart = Math.max(afterHead, text.length - tailLength);
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return `${text.slice(0, headEnd)}${ITEM_TEXT_GAP}${text.slice(tailStart)}`;
};
