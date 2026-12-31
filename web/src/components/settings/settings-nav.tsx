import { SidebarContent, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@mend/ui/components/ui/sidebar";
import { Link, useLocation } from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronRight } from "lucide-react";

import { GROUP_NAMES, SETTINGS_PAGES, type SettingsGroup } from "#/lib/settings-pages.ts";

/**
 * Settings' own sidebar on the desk, in the app sidebar's place on every settings page (today's
 * Mend's `settings-sidebar.tsx`): Back to app, then each group and its pages.
 */
export function SettingsNav() {
  const pathname = useLocation({ select: (l) => l.pathname });
  const groups: ReadonlyArray<SettingsGroup> = ["account"];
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

/** The phone's list of settings (`/settings` under 1024px): each group and its pages. */
export function SettingsList() {
  const groups: ReadonlyArray<SettingsGroup> = ["account"];
  return (
    <div className="lg:hidden">
      <header className="flex h-header items-center border-b px-4">
        <h1 tabIndex={-1} data-page-title className="text-lead font-semibold text-foreground outline-none">
          Settings
        </h1>
      </header>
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
    </div>
  );
}
