import { useSuspenseQuery } from "@tanstack/react-query";

import { showsOrganizations } from "#/components/app-frame.tsx";
import { meQuery } from "#/lib/session.ts";

/**
 * Settings → Account, as Sheet's settings pages are laid out (DESIGN.md §3): a breadcrumb row, the
 * title, one muted audience line and an intro, then label and value rows between hairlines. It is
 * loaded only when it is opened.
 */
export function AccountSettings() {
  const me = useSuspenseQuery(meQuery()).data;
  const rows: Array<readonly [string, string, boolean]> = [
    ["Name", me.name, false],
    ["Login", me.login ?? "", true],
    ...(showsOrganizations(me) ? ([["Organization", me.organization_name, false]] as const) : []),
    ["Role", me.role === "owner" ? "Owner" : "Member", false],
    ...(me.operator ? ([["Server", "You are this server's operator.", false]] as const) : []),
  ];
  return (
    <div className="mx-auto w-full max-w-settings px-5 pb-16">
      <nav aria-label="Breadcrumb" className="flex h-header items-center text-row text-muted-foreground">
        Settings <span aria-hidden className="mx-2">/</span> <span className="text-foreground">Account</span>
      </nav>
      <h1 tabIndex={-1} data-page-title className="mt-4 text-2xl font-semibold tracking-tight text-foreground outline-none">
        Account
      </h1>
      <p className="mt-1 text-row text-muted-foreground">Only you</p>
      <p className="mt-4 text-prose text-pretty text-foreground">Who you are on this server, and what you sign in with.</p>
      <dl className="mt-8 border-t">
        {rows.map(([label, value, mono]) => (
          <div key={label} className="grid gap-1 border-b py-4 sm:grid-cols-[12rem_1fr] sm:gap-6">
            <dt className="text-row font-medium text-foreground">{label}</dt>
            <dd className={mono ? "font-mono text-row break-all text-foreground" : "text-row break-words text-foreground"}>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
