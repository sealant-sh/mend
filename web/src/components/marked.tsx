import { memo } from "react";

import { type Part, textParts } from "#/lib/marks.ts";

/**
 * Text an agent or a repository holds, drawn with its marks (`lib/marks.ts`): each character that
 * would hide what the text is, or where it goes, shown as `⟨U+XXXX⟩` in place, set apart by the
 * rule's own parts, never by their look, so a mark typed out as text stays text.
 */

const MARK = "rounded-sm bg-warning/15 px-0.5 font-semibold text-foreground ring-1 ring-warning ring-inset";

/** A mark the rule made, set apart from the text around it, which may hold brackets of its own. */
export const Mark = ({ children }: { readonly children: string }) => <span className={MARK}>{children}</span>;

/**
 * How many marks of one text are drawn set apart, each an element of its own. Past them the text
 * goes on as one plain run that still spells each hidden character out (`⟨U+200B⟩`), so nothing
 * is hidden or left out, and a text of 65,536 of them never holds the page while it is drawn: the
 * elements are bounded, not the text, so two characters alternating cost what one repeated does.
 */
export const MARKS_DRAWN = 256;

/** Fewer for each of a list's entries (a file's name), which may be hundreds. */
export const MARKS_DRAWN_IN_LIST = 8;

/** Fewer for each line of a diff, which may be thousands. */
export const MARKS_DRAWN_IN_LINE = 32;

/**
 * A rest longer than this is drawn in blocks of `REST_BLOCK` characters, each laid out only as it
 * comes near the screen (`content-visibility: auto`): half a megabyte laid out at once holds the page
 * for seconds on a slow machine. A block's end may leave a line short inside a line that was
 * wrapped anyway (`break-all`); no character changes. A shorter rest is one run, in the line.
 */
const REST_INLINE = 4096;
const REST_BLOCK = 2048;

/**
 * The parts drawn as they are, up to and with the `limit`-th mark, and the rest: the text as
 * `Shown` spells it, marks and all, as one run, or blocks cut between parts so no character is
 * split. The blocks are as many as the text's length allows, which the server bounds (an ask is at
 * most 256 KiB), whatever the marks.
 */
export const bounded = (parts: ReadonlyArray<Part>, limit: number): { readonly drawn: ReadonlyArray<Part>; readonly rest: ReadonlyArray<string> } => {
  let marks = 0;
  for (let i = 0; i < parts.length; i += 1) {
    if (!(parts[i]?.mark ?? false)) continue;
    marks += 1;
    if (marks === limit) return { drawn: parts.slice(0, i + 1), rest: runs(parts.slice(i + 1)) };
  }
  return { drawn: parts, rest: [] };
};

const runs = (parts: ReadonlyArray<Part>): ReadonlyArray<string> => {
  const all = parts.map((p) => p.text).join("");
  if (all.length <= REST_INLINE) return all === "" ? [] : [all];
  const out: string[] = [];
  let run = "";
  for (const p of parts) {
    run += p.text;
    if (run.length >= REST_BLOCK) {
      out.push(run);
      run = "";
    }
  }
  if (run !== "") out.push(run);
  return out;
};

/** The rest of a text past its drawn marks: one run in the line, or blocks laid out as they come near. */
const Rest = ({ runs: rest }: { readonly runs: ReadonlyArray<string> }) => {
  if (rest.length === 1) return <span className="break-all">{rest[0]}</span>;
  return (
    <>
      {rest.map((r, i) => (
        // oxlint-disable-next-line no-array-index-key -- the blocks of one text, which doesn't change
        <span key={i} className="block break-all [content-visibility:auto] [contain-intrinsic-block-size:auto_30rem]">
          {r}
        </span>
      ))}
    </>
  );
};

/**
 * Text in parts: the marks set apart, the rest as it is. Each text in its own bidirectional isolate
 * (`<bdi>`): plain right-to-left letters in it (Hebrew, Arabic) reorder nothing beside it, as a
 * link's address next to its words. A path or an address reads left to right (`ltr`); anything else
 * takes its own direction from its first strong letter. At most `limit` marks are elements.
 */
export const Shown = ({ parts, ltr = false, limit = MARKS_DRAWN }: { readonly parts: ReadonlyArray<Part>; readonly ltr?: boolean; readonly limit?: number }) => {
  const { drawn, rest } = bounded(parts, limit);
  return (
    <bdi dir={ltr ? "ltr" : "auto"}>
      {drawn.map((p, i) =>
        // oxlint-disable-next-line no-array-index-key -- the parts of one text, which doesn't change
        p.mark ? <Mark key={i}>{p.text}</Mark> : <span key={i}>{p.text}</span>,
      )}
      <Rest runs={rest} />
    </bdi>
  );
};

/** Text with its marks, worked out once for the text. */
export const ShownText = memo(function ShownText({ text, ltr = false, limit = MARKS_DRAWN }: { readonly text: string; readonly ltr?: boolean; readonly limit?: number }) {
  return <Shown parts={textParts(text)} ltr={ltr} limit={limit} />;
});

/**
 * Text in parts, for code a person may copy: a mark is drawn by the page (`::before`, which a copy
 * leaves out) around the character itself, drawn at no size, so a copy gives back the real text.
 * The mark is a bidirectional isolate: an override inside it reaches nothing past it.
 */
export const CopyableShown = ({ parts }: { readonly parts: ReadonlyArray<Part> }) => {
  // Past its drawn marks a line goes on as plain text, its marks spelled out: a copy of that part
  // gives the marks' words, not the characters, which only a line of hundreds of them reaches.
  const { drawn, rest } = bounded(parts, MARKS_DRAWN_IN_LINE);
  return (
  <>
    {drawn.map((p, i) =>
      p.mark ? (
        // oxlint-disable-next-line no-array-index-key -- the parts of one line, which doesn't change
        <span key={i} data-mark={p.text} className={`${MARK} [unicode-bidi:isolate] before:content-[attr(data-mark)]`}>
          <span className="text-[0px]">{p.raw ?? ""}</span>
        </span>
      ) : (
        // oxlint-disable-next-line no-array-index-key -- the parts of one line, which doesn't change
        <span key={i}>{p.text}</span>
      ),
    )}
    <Rest runs={rest} />
  </>
  );
};
