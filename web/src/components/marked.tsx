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
 * Text in parts: the marks set apart, the rest as it is. Each text in its own bidirectional isolate
 * (`<bdi>`): plain right-to-left letters in it (Hebrew, Arabic) reorder nothing beside it, as a
 * link's address next to its words. A path or an address reads left to right (`ltr`); anything else
 * takes its own direction from its first strong letter.
 */
export const Shown = ({ parts, ltr = false }: { readonly parts: ReadonlyArray<Part>; readonly ltr?: boolean }) => (
  <bdi dir={ltr ? "ltr" : "auto"}>
    {parts.map((p, i) =>
      // oxlint-disable-next-line no-array-index-key -- the parts of one text, which doesn't change
      p.mark ? <Mark key={i}>{p.text}</Mark> : <span key={i}>{p.text}</span>,
    )}
  </bdi>
);

/** Text with its marks, worked out once for the text. */
export const ShownText = memo(function ShownText({ text, ltr = false }: { readonly text: string; readonly ltr?: boolean }) {
  return <Shown parts={textParts(text)} ltr={ltr} />;
});

/**
 * Text in parts, for code a person may copy: a mark is drawn by the page (`::before`, which a copy
 * leaves out) around the character itself, drawn at no size, so a copy gives back the real text.
 * The mark is a bidirectional isolate: an override inside it reaches nothing past it.
 */
export const CopyableShown = ({ parts }: { readonly parts: ReadonlyArray<Part> }) => (
  <>
    {parts.map((p, i) =>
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
  </>
);
