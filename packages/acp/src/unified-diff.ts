/** A file change as ACP's `diff` content carries it: the text before, null for a new file, and after. */
export interface DiffSides {
  readonly oldText: string | null;
  readonly newText: string;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Lines git writes before a file's first hunk. */
const HEADER =
  /^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/;

const linesOf = (text: string): ReadonlyArray<string> => {
  const lines = text.split("\n");
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
};

/**
 * One changed file's unified diff as the text before and after, for a tool that draws `diff`
 * content. Each side holds what the hunks show of it, hunk after hunk: the context and removed
 * lines before, the context and added lines after. Codex records a new file's whole content, and a
 * deleted file's, rather than a diff; those come through as they are. Null when the text is not
 * one file's well-formed diff: a hunk whose line counts do not add up, or a line no hunk explains.
 */
export const sidesOfUnifiedDiff = (diff: string, operation: string): DiffSides | null => {
  const lines = linesOf(diff);
  const first = lines.findIndex((line) => HUNK.test(line));
  if (first === -1) {
    if (operation === "add") return { oldText: null, newText: diff };
    if (operation === "delete") return { oldText: diff, newText: "" };
    return null;
  }
  if (!lines.slice(0, first).every((line) => HEADER.test(line))) return null;
  const before: Array<string> = [];
  const after: Array<string> = [];
  let created = true;
  let at = first;
  while (at < lines.length) {
    const header = HUNK.exec(lines[at] ?? "");
    if (header === null) return null;
    let oldLeft = Number(header[2] ?? "1");
    let newLeft = Number(header[4] ?? "1");
    if (header[1] !== "0" || oldLeft !== 0) created = false;
    at += 1;
    while (oldLeft > 0 || newLeft > 0) {
      const line = lines[at];
      if (line === undefined) return null;
      at += 1;
      if (line.startsWith("\\")) continue;
      const mark = line[0];
      const text = line.slice(1);
      if (mark === " " || line === "") {
        before.push(text);
        after.push(text);
        oldLeft -= 1;
        newLeft -= 1;
      } else if (mark === "-") {
        before.push(text);
        oldLeft -= 1;
      } else if (mark === "+") {
        after.push(text);
        newLeft -= 1;
      } else return null;
      if (oldLeft < 0 || newLeft < 0) return null;
    }
    // "\ No newline at end of file" may close a hunk.
    while (lines[at]?.startsWith("\\") === true) at += 1;
  }
  const deleted = operation === "delete" && after.length === 0;
  return {
    oldText: created ? null : before.join("\n"),
    newText: deleted ? "" : after.join("\n"),
  };
};
