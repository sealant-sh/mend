import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, UserRoundIcon } from "lucide-react";
import type { ReactNode } from "react";

import { audienceLine, GROUP_NAMES, type SettingsPageInfo, settingsPage } from "#/lib/settings-pages.ts";

/**
 * One settings page, as today's Mend draws it (DESIGN.md §3, `settings-page.tsx` on main): on the
 * desk, the 52px breadcrumb row ("Settings / Account / Logins"), then in the 880px column the
 * title, the audience line with its icon and one intro sentence, then the page's rows. Under 1024px
 * a header with Back to Settings and the page's name takes the breadcrumb's and the title's place.
 */

const CRUMB_LINK = "outline-none hover:text-foreground focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50";

export function SettingsPage({
  page: id,
  intro,
  banner,
  children,
}: {
  readonly page: SettingsPageInfo["id"];
  readonly intro: ReactNode;
  /** A state that lasts over the whole page: a Banner, under the header. */
  readonly banner?: ReactNode;
  readonly children: ReactNode;
}) {
  const page = settingsPage(id);
  // A page named as its group (Account, Server) is named once: "Settings / Account", not twice.
  const named = GROUP_NAMES[page.group] === page.label;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-header shrink-0 items-center gap-1 border-b px-1 lg:hidden">
        <Link to="/settings" aria-label="Back to Settings" className="grid size-11 place-items-center rounded-lg text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <ChevronLeft aria-hidden className="size-5" />
        </Link>
        <div className="min-w-0">
          <p className="truncate text-lead font-semibold text-foreground">{page.label}</p>
          {named ? null : <p className="truncate text-2xs text-muted-foreground">{GROUP_NAMES[page.group]}</p>}
        </div>
      </header>
      <nav aria-label="Breadcrumb" className="flex h-header shrink-0 items-center border-b px-6 text-prose text-muted-foreground max-lg:hidden">
        <ol className="flex min-w-0 items-center gap-2">
          <li>
            <Link to="/settings" className={CRUMB_LINK}>
              Settings
            </Link>
          </li>
          <li aria-hidden className="text-faint">
            /
          </li>
          {named ? null : (
            <>
              <li>{GROUP_NAMES[page.group]}</li>
              <li aria-hidden className="text-faint">
                /
              </li>
            </>
          )}
          <li aria-current="page" className="truncate font-semibold text-foreground">
            {page.label}
          </li>
        </ol>
      </nav>
      {banner}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-settings pb-16 lg:px-8 lg:pt-9">
          <div className="max-lg:px-4 max-lg:pt-3">
            <h1 tabIndex={-1} data-page-title className="text-page font-semibold tracking-tight outline-none max-lg:sr-only">
              {page.label}
            </h1>
            <p className="mt-1.5 flex items-center gap-1.5 text-row text-muted-foreground max-lg:mt-0 [&_svg]:size-3.5 [&_svg]:shrink-0">
              <UserRoundIcon aria-hidden />
              {audienceLine(page.audience)}
            </p>
            <p className="mt-1 text-prose text-pretty text-foreground-2">{intro}</p>
          </div>
          <div className="mt-9 max-lg:mt-7">{children}</div>
        </div>
      </div>
    </div>
  );
}

/**
 * One setting (today's Mend's `SettingRow`): its name and what it does on the left, its control on
 * the right, a hairline under it, no card. `layout="stack"` puts a wide control under the text on a
 * phone. `note` sits under the description: a failure, a saved line.
 */
export function SettingRow({
  label,
  description,
  note,
  control,
  layout = "row",
}: {
  readonly label: string;
  readonly description?: ReactNode;
  readonly note?: ReactNode;
  readonly control?: ReactNode;
  readonly layout?: "row" | "stack";
}) {
  return (
    <div data-slot="setting-row" className={cn("flex items-start gap-8 border-b py-3.5 max-lg:px-4", layout === "stack" && "max-lg:flex-col max-lg:gap-3")}>
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{label}</p>
        {description === undefined ? null : <div className="mt-0.5 text-row text-pretty text-muted-foreground">{description}</div>}
        {note === undefined || note === null ? null : <div className="mt-1 text-row">{note}</div>}
      </div>
      {control === undefined ? null : (
        <div className={cn("flex min-h-6 max-w-1/2 flex-none items-center justify-end gap-2", layout === "stack" && "max-lg:w-full max-lg:max-w-none max-lg:*:flex-1")}>{control}</div>
      )}
    </div>
  );
}

/** A heading over a run of rows, with the hairline under it, and one muted line. */
export function SettingSection({ title, description, children }: { readonly title: string; readonly description?: ReactNode; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-10 first:mt-0">
      <div className="border-b pb-2.5 max-lg:px-4">
        <h2 className="text-lead font-semibold">{title}</h2>
        {description === undefined ? null : <p className="mt-0.5 text-row text-pretty text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}
