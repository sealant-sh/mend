import { cn } from "@mend/ui/lib/utils";
import { memo } from "react";
import Markdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";

import { markdownBlocks } from "#/lib/markdown-blocks.ts";

/**
 * What the agent wrote, drawn as Markdown, as main's web app draws it (`rich-text.tsx`): lists,
 * code blocks, tables, bold, links. Raw HTML is shown as the text it is ("use the <Button>
 * component"), never drawn, for no plugin reads it as HTML (no rehype-raw); a link keeps its address only
 * when it is http, https or mailto, and opens in a new tab with no opener. A reply still streaming
 * draws as far as it goes.
 */

const plugins = [remarkGfm];

/** A link's address, kept only for a scheme that opens a page or a mail: anything else goes. */
export const safeUrl = (url: string): string => {
  const kept = defaultUrlTransform(url);
  return /^(https?:|mailto:)/i.test(kept) ? kept : "";
};

const components: Components = {
  a: ({ children, href, title }) =>
    href === undefined || href === "" ? (
      <span>{children}</span>
    ) : (
      <a href={href} title={title} target="_blank" rel="noreferrer noopener" className="text-info underline underline-offset-2">
        {children}
      </a>
    ),
  pre: ({ children }) => <pre className="overflow-x-auto rounded-lg bg-muted px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground [&>code]:bg-transparent [&>code]:p-0">{children}</pre>,
  code: ({ children, className }) => <code className={cn("rounded-sm bg-muted px-1.25 py-px font-mono text-meta text-foreground", className)}>{children}</code>,
  table: ({ children }) => (
    <div className="min-w-0 overflow-x-auto rounded-lg border">
      <table className="w-full border-collapse text-left text-row [&_td]:px-3 [&_td]:py-2 [&_th]:bg-muted [&_th]:px-3 [&_th]:py-2 [&_th]:font-medium [&_thead]:border-b [&_tr+tr]:border-t">{children}</table>
    </div>
  ),
  img: ({ alt }) => <span>{alt === undefined || alt === "" ? "(an image)" : `(image: ${alt})`}</span>,
};

/** One block, read once: a reply that grows reads only its last block again. */
const Block = memo(function Block({ source }: { readonly source: string }) {
  return (
    <Markdown remarkPlugins={plugins} components={components} urlTransform={safeUrl}>
      {source}
    </Markdown>
  );
});

export function RichText({ text, className }: { readonly text: string; readonly className?: string }) {
  let start = 0;
  return (
    <div
      className={cn(
        "min-w-0 space-y-2.5 text-base leading-relaxed wrap-anywhere text-foreground",
        "[&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_h1]:mt-4 [&_h1]:text-lead [&_h2]:mt-4 [&_h2]:text-lead [&_h3]:mt-3 [&>:first-child]:mt-0",
        "[&_:is(ul,ol)]:space-y-1 [&_:is(ul,ol)]:pl-6 [&_ol]:list-decimal [&_ul]:list-disc [&_li>p]:my-1",
        "[&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-foreground-2 [&_hr]:my-4 [&_strong]:font-semibold",
        className,
      )}
    >
      {markdownBlocks(text).map((block) => {
        // A finished block keeps its text as the reply grows after it, so where it starts names it.
        const key = start;
        start += block.length;
        return <Block key={key} source={block} />;
      })}
    </div>
  );
}
