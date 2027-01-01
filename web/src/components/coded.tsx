import { codedParts } from "#/lib/reports.ts";

/** Words whose commands and names (`CODED`) are set in mono, as the rest of the console sets them. */
export function Coded({ text }: { readonly text: string }) {
  return (
    <>
      {codedParts(text).map((p, i) =>
        p.code ? (
          // oxlint-disable-next-line react/no-array-index-key -- the parts of one fixed text, in order
          <code key={i} className="font-mono">
            {p.text}
          </code>
        ) : (
          p.text
        ),
      )}
    </>
  );
}
