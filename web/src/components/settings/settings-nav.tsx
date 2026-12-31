import { SidebarContent, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@mend/ui/components/ui/sidebar";
import { InlineAlert } from "@mend/ui/components/banner";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useState } from "react";
import { ArrowLeftIcon, ChevronRight, LogOutIcon } from "lucide-react";

import { meQuery } from "#/lib/session.ts";
import { GROUP_NAMES, SETTINGS_PAGES, type SettingsGroup } from "#/lib/settings-pages.ts";
import type { Me } from "#/api/generated.ts";
import type { Words } from "#/lib/words.ts";

import { initialsOf, OrganizationMenu, showsOrganizations, useSignOut } from "../account-menus.tsx";

/**
 * Settings' own sidebar on the desk, in the app sidebar's place on every settings page (today's
 * Mend's `settings-sidebar.tsx`): Back to app, then each group and its pages.
 */
export function SettingsNav() {
  const pathname = useLocation({ select: (l) => l.pathname });
  const groups: ReadonlyArray<SettingsGroup> = ["account", "organization"];
  return (
    <>
      <SidebarHeader className="p-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton render={<Link to="/" />}>
              <ArrowLeftIcon aria-hidden />
              <span>Back to app</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="gap-0">
        {groups.map((g) => (
          <SidebarGroup key={g} className="mt-3 p-0">
            <SidebarGroupLabel className="h-7.5 px-2 text-meta font-semibold text-foreground-2">{GROUP_NAMES[g]}</SidebarGroupLabel>
            <SidebarMenu>
              {SETTINGS_PAGES.filter((p) => p.group === g).map((p) => (
                <SidebarMenuItem key={p.id}>
                  <SidebarMenuButton isActive={pathname === p.path} render={<Link to={p.path} />}>
                    <span>{p.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
    </>
  );
}

/**
 * The phone's Settings tab (`/settings` under 1024px): who is signed in and in which organization,
 * which a desk has in its sidebar, then each group and its pages.
 */
export function SettingsList() {
  const groups: ReadonlyArray<SettingsGroup> = ["account", "organization"];
  const me = useSuspenseQuery(meQuery()).data;
  const [failure, setFailure] = useState<Words | null>(null);
  return (
    <div className="lg:hidden">
      <header className="flex h-header items-center border-b px-4">
        <h1 tabIndex={-1} data-page-title className="text-lead font-semibold text-foreground outline-none">
          Settings
        </h1>
      </header>
      <div className="flex items-center gap-2.5 border-b px-4 py-3">
        <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold text-foreground">
          {initialsOf(me.name)}
        </span>
        <span className="grid min-w-0">
          <span className="truncate text-lead font-medium text-foreground">{me.name}</span>
          {me.login === undefined ? null : <span className="truncate text-meta text-foreground-2">{me.login}</span>}
        </span>
      </div>
      {groups.map((g) => (
        <section key={g} aria-label={GROUP_NAMES[g]} className="mt-4">
          <h2 className="px-4 pb-1 text-meta font-semibold text-foreground-2">{GROUP_NAMES[g]}</h2>
          <ul className="border-y">
            {SETTINGS_PAGES.filter((p) => p.group === g).map((p) => (
              <li key={p.id} className="border-b last:border-b-0">
                <Link to={p.path} className="flex h-12 items-center justify-between px-4 text-lead text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                  {p.label}
                  <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {/* What a desk has at its sidebar's foot and head: rows of their own, at the list's foot. */}
      {showsOrganizations(me) ? (
        <section aria-label="Organization" className="mt-6">
          <h2 className="px-4 pb-1 text-meta font-semibold text-foreground-2">Organization</h2>
          <div className="border-y px-2 py-0.5">
            <OrganizationMenu me={me} onFailure={setFailure} />
          </div>
        </section>
      ) : null}
      <div className="mt-6 border-y">
        <SignOutRow me={me} onFailure={setFailure} />
      </div>
      {failure === null ? null : (
        <div className="px-4 pt-3">
          <InlineAlert title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        </div>
      )}
    </div>
  );
}

function SignOutRow({ me, onFailure }: { readonly me: Me; readonly onFailure: (w: Words) => void }) {
  const { leave, leaving } = useSignOut(me, onFailure);
  return (
    <button type="button" onClick={() => void leave()} disabled={leaving} className="flex h-12 w-full items-center gap-2.5 px-4 text-left text-lead text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60">
      <LogOutIcon aria-hidden className="size-4.5 text-foreground-2" />
      {leaving ? "Signing out…" : "Sign out"}
    </button>
  );
}
