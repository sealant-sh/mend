import { CopyField } from "@mend/ui/components/copy-field";
import { Button } from "@mend/ui/components/ui/button";
import { useBlocker } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

/**
 * A secret shown once (an invitation's link, a reset link, an access key): what it is for, that it
 * is shown once, copied with one press; leaving the page, or closing it, with it uncopied asks
 * first. Give each a `key` of its value, so a new one starts uncopied.
 */
export function ShownOnce({ value, what, said, onDone, children }: { readonly value: string; readonly what: "link" | "key"; readonly said: string; readonly onDone: () => void; readonly children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const lost = `The ${what} hasn't been copied, and it won't be shown again.`;
  useBlocker({ shouldBlockFn: () => !copied && !window.confirm(`${lost} Leave anyway?`), enableBeforeUnload: () => !copied });
  return (
    <div className="grid gap-2 rounded-lg border px-3 py-2" role="group" aria-label={`A ${what} shown once`}>
      <p className="text-row text-foreground">{said} It's shown once: copy it now.</p>
      <CopyField value={value} label={`Copy ${what}`} onCopied={() => setCopied(true)} />
      {children}
      <div>
        <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => (copied || window.confirm(`${lost} Close it anyway?`) ? onDone() : undefined)}>
          Done
        </Button>
      </div>
    </div>
  );
}
