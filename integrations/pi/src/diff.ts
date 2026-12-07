/**
 * An edit the Mend session made, in the shape pi's own `edit` box draws: one line per row, `+`, `-`
 * or a space, then the line number when it is known, then the text (`+12 const a = 1;`). A row of
 * `...` marks lines left out between hunks.
 *
 * Codex records a unified diff, which carries line numbers. Claude records the text it replaced and
 * the text it put there, fragments of the file with no position, so those rows have no numbers.
 */

/** Rows of a unified diff (`@@ -a,b +c,d @@` hunks), numbered from its hunk headers. */
const fromUnified = (unified: string): ReadonlyArray<string> | null => {
  const rows: Array<string> = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of unified.replace(/\n$/u, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (header !== null) {
      if (inHunk) rows.push(" ...");
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("+")) rows.push(`+${newLine++} ${line.slice(1)}`);
    else if (line.startsWith("-")) rows.push(`-${oldLine++} ${line.slice(1)}`);
    else if (line.startsWith(" ") || line === "") {
      rows.push(` ${newLine} ${line.slice(1)}`);
      oldLine += 1;
      newLine += 1;
    }
  }
  while (rows.at(-1) === " ...") rows.pop();
  return rows.length === 0 ? null : rows;
};

/** Beyond this many line pairs the rows are every old line, then every new line. */
const LCS_LIMIT = 4_000_000;

/** Rows from the text before and after: a line diff by longest common subsequence, unnumbered. */
const fromSides = (oldText: string, newText: string): ReadonlyArray<string> => {
  const before = oldText === "" ? [] : oldText.replace(/\n$/u, "").split("\n");
  const after = newText === "" ? [] : newText.replace(/\n$/u, "").split("\n");
  if (before.length * after.length > LCS_LIMIT)
    return [...before.map((line) => `- ${line}`), ...after.map((line) => `+ ${line}`)];
  // lengths[i][j]: the longest common run of before[i..] and after[j..].
  const lengths = Array.from({ length: before.length + 1 }, () =>
    Array.from({ length: after.length + 1 }, () => 0),
  );
  for (let i = before.length - 1; i >= 0; i -= 1)
    for (let j = after.length - 1; j >= 0; j -= 1) {
      const row = lengths[i];
      if (row === undefined) continue;
      row[j] =
        before[i] === after[j]
          ? (lengths[i + 1]?.[j + 1] ?? 0) + 1
          : Math.max(lengths[i + 1]?.[j] ?? 0, row[j + 1] ?? 0);
    }
  const rows: Array<string> = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      rows.push(`  ${before[i] ?? ""}`);
      i += 1;
      j += 1;
    } else if (
      i < before.length &&
      (j >= after.length || (lengths[i + 1]?.[j] ?? 0) >= (lengths[i]?.[j + 1] ?? 0))
    ) {
      // On a tie the old line goes first, as a diff reads: what went, then what came.
      rows.push(`- ${before[i] ?? ""}`);
      i += 1;
    } else {
      rows.push(`+ ${after[j] ?? ""}`);
      j += 1;
    }
  }
  return rows;
};

/** What pi's `edit` box shows for one file the session edited. */
export interface EditDisplay {
  /** pi's display rows, joined. */
  readonly diff: string;
  /** A unified patch of the change, when Mend recorded one. */
  readonly patch: string;
  /** The first changed line of the new file, when the rows are numbered. */
  readonly firstChangedLine?: number;
}

export const editDisplay = (input: {
  readonly oldText: string | null;
  readonly newText: string;
  /** The file's unified diff, when Mend recorded one for this file alone. */
  readonly unified: string | null;
}): EditDisplay => {
  const numbered = input.unified === null ? null : fromUnified(input.unified);
  const rows = numbered ?? fromSides(input.oldText ?? "", input.newText);
  const first = rows.find((row) => row.startsWith("+") || row.startsWith("-"));
  const number = first === undefined ? null : /^[+-](\d+) /u.exec(first);
  return {
    diff: rows.join("\n"),
    patch: input.unified ?? "",
    ...(number?.[1] === undefined ? {} : { firstChangedLine: Number(number[1]) }),
  };
};
