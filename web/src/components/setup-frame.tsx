import { cn } from "@mend/ui/lib/utils";
import type { ReactNode } from "react";

import { DESK_COLUMN, DESK_TITLE, SHEET } from "./frame.ts";

/**
 * The page a person sees before the console opens: signing in, joining from an invitation, a reset
 * link. As today's Mend draws it (apps/web's setup frame): on a desktop, Sheet's desk with Mend and
 * this server's address on it, and the sheet holding one 560px column. Under 1024px, a header with
 * the title and the address under it, the page, and the main action pinned at the foot
 * (`SetupActions`).
 */

/** On a phone, a control is a 44px touch target (DESIGN.md). */
export const TOUCH = "max-lg:h-11 max-lg:px-4 max-lg:text-lead";

export function SetupFrame({
  title,
  banner,
  children,
}: {
  /** The page's one heading: in the column on a desktop, in the header on a phone. */
  readonly title: string;
  /** A state that affects the whole page (a `Banner`), across the top of the sheet. */
  readonly banner?: ReactNode;
  readonly children: ReactNode;
}) {
  const host = window.location.host;
  return (
    <div className="flex min-h-dvh bg-background lg:bg-canvas">
      <div className={cn("hidden w-sidebar shrink-0 flex-col gap-8 lg:flex", DESK_COLUMN)}>
        <div className={DESK_TITLE}>
          <p className="text-lead font-semibold text-foreground">Mend</p>
          {/* On the desk, muted grey is under AA contrast (4.2:1): the desk's text is foreground-2. */}
          <p className="text-row text-foreground-2">{host}</p>
        </div>
      </div>
      <main className={cn("flex min-w-0 flex-1 flex-col bg-background", SHEET)}>
        {banner === undefined ? null : <div className="order-2 lg:order-1">{banner}</div>}
        <header className="relative order-1 flex min-h-14 flex-col items-center justify-center border-b px-4 py-2 text-center lg:order-2 lg:mx-auto lg:min-h-0 lg:w-full lg:max-w-140 lg:items-start lg:border-0 lg:px-5 lg:pt-16 lg:pb-0 lg:text-left">
          <h1 tabIndex={-1} data-page-title className="text-title font-semibold tracking-tight text-foreground outline-none lg:text-2xl">
            {title}
          </h1>
          <p className="text-2xs text-muted-foreground lg:hidden">{host}</p>
        </header>
        <div className="order-3 mx-auto w-full max-w-140 flex-1 px-4 pt-4 pb-32 lg:px-5 lg:pt-4 lg:pb-16">{children}</div>
      </main>
    </div>
  );
}

/**
 * The foot of a setup page's form: a note and the page's buttons. On a desktop they share a row
 * under a hairline, the note on the left. On a phone the buttons are pinned to the bottom of the
 * screen at full width, and the note stays in the page above them; a `status` (what is left to
 * fix) goes in the pinned bar, over the buttons.
 */
export function SetupActions({
  note,
  status,
  divided = true,
  children,
}: {
  readonly note?: ReactNode;
  readonly status?: string | null;
  readonly divided?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("mt-6 lg:flex lg:items-center lg:justify-between lg:gap-4", divided ? "lg:mt-8 lg:border-t lg:pt-7" : "lg:mt-6")}>
      {note === undefined ? null : <p className="text-row text-pretty text-muted-foreground max-lg:text-sm">{note}</p>}
      <div className="fixed inset-x-0 bottom-0 z-10 border-t bg-background px-4 pt-3 pb-[max(env(safe-area-inset-bottom),--spacing(3))] lg:contents">
        {status === null || status === undefined ? null : (
          <p role="status" className="mb-3 text-center text-sm text-muted-foreground lg:mb-0 lg:text-left lg:text-row">
            {status}
          </p>
        )}
        <div className="flex gap-2 max-lg:*:flex-1 lg:ml-auto">{children}</div>
      </div>
    </div>
  );
}

/** Two or more facts, as label and value rows between hairlines. */
export function Facts({ rows }: { readonly rows: ReadonlyArray<readonly [string, string]> }) {
  return (
    <dl className="mt-6 border-t text-prose">
      {rows.map(([label, value]) => (
        <div key={label} className="grid grid-cols-[8rem_1fr] gap-4 border-b py-3 max-lg:py-3.5">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
