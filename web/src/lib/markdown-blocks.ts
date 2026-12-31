/**
 * A reply cut into its Markdown blocks, at blank lines outside code fences, each keeping its own
 * text whole: joined again they are the reply. A reply that grows changes only its last block, so
 * the blocks before it are read once (main's `markdown-blocks.ts` does the same).
 *
 * A blank line ends a block only when what follows starts a block of its own: a line at the margin
 * that does not carry on a list. An indented line after a blank one is a list item's second
 * paragraph or fence, and the next item of a loose list is the same list: cutting there would read
 * them as code, or as a new list.
 */

const LIST_ITEM = /^\s{0,3}(?:\d{1,9}[.)]|[-*+])\s/;

export const markdownBlocks = (text: string): ReadonlyArray<string> => {
  const lines = text.split(/(?<=\n)/);
  const blocks: string[] = [];
  let current = "";
  let fence: string | null = null;
  let inList = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (marker.charAt(0) === fence.charAt(0) && marker.length >= fence.length) fence = null;
    }
    if (fence === null && LIST_ITEM.test(line)) inList = true;
    current += line;
    if (fence !== null || line.trim() !== "" || current.trim() === "") continue;
    // A blank line outside a fence: the block ends if what comes next starts one of its own.
    const next = lines.slice(i + 1).find((l) => l.trim() !== "");
    if (next === undefined) continue;
    const indented = /^(?: {2,}|\t)/.test(next);
    const listGoesOn = inList && LIST_ITEM.test(next);
    if (indented || listGoesOn) continue;
    blocks.push(current);
    current = "";
    inList = false;
  }
  if (current !== "") blocks.push(current);
  return blocks;
};
