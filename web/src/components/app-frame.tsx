import { Banner } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@mend/ui/components/ui/sidebar";
import { cn } from "@mend/ui/lib/utils";
import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { ChevronLeftIcon, FolderIcon, HomeIcon, ServerIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import type { Me } from "#/api/generated.ts";
import type { Words } from "#/lib/words.ts";
import { readerOf } from "#/lib/inbox.ts";
import { useWide } from "#/lib/wide.ts";

import { DESK_COLUMN, DESK_TITLE, SHEET, SIDEBAR_WIDTH } from "./frame.ts";
import { SettingsNav } from "./settings/settings-nav.tsx";
import { AccountMenu, OrganizationMenu, showsOrganizations } from "./account-menus.tsx";
import { InboxProvider } from "./inbox-provider.tsx";
import { backOf, ownsBack, PhoneInbox, PhoneTabBar, tabOf } from "./phone-tabs.tsx";
import { InSheet } from "./route-screens.tsx";
import { SidebarInbox } from "./sidebar-inbox.tsx";


function NavItem({ to, active, icon, children }: { readonly to: "/" | "/p" | "/m" | "/settings"; readonly active: boolean; readonly icon: React.ReactNode; readonly children: string }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} render={<Link to={to} />}>
        {icon}
        <span>{children}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * The frame around every signed-in page, as today's Mend draws it: the desk, the sidebar on it, and
 * the sheet the page sits on. Under 1024px there is no sidebar: the tab bar is at the foot of the
 * three tabs' pages, Inbox is the inbox, and every other page has a header back to its tab
 * (phone-tabs.tsx).
 */
export function AppFrame({ me }: { readonly me: Me }) {
  const pathname = useLocation({ select: (l) => l.pathname });
  const [failure, setFailure] = useState<Words | null>(null);
  const settings = pathname.startsWith("/settings");
  const tab = tabOf(pathname);
  // A settings page draws its own phone header, with Back to Settings; a tab's page has its title.
  const ownHeader = settings && tab === null;
  const back = backOf(pathname);
  const wide = useWide();
  return (
    <InboxProvider>
    <SidebarProvider style={{ "--sidebar-width": SIDEBAR_WIDTH } as React.CSSProperties} className="bg-canvas lg:h-dvh">
      {/* Under 1024px there is no sidebar: the tab bar takes its place. */}
      {wide ? (
        <Sidebar aria-label="Sidebar" className={cn("bg-sidebar text-sidebar-foreground group-data-[side=left]:border-r-0", DESK_COLUMN)}>
          {settings ? (
            <SettingsNav />
          ) : (
            <AppNav me={me} pathname={pathname} onFailure={setFailure} />
          )}
          <SidebarFooter className="gap-0.5 border-t border-sidebar-border p-0 pt-2">
            {settings ? null : (
              <SidebarMenu>
                <NavItem to="/settings" active={false} icon={<SettingsIcon aria-hidden />}>
                  Settings
                </NavItem>
              </SidebarMenu>
            )}
            <AccountMenu me={me} onFailure={setFailure} />
          </SidebarFooter>
        </Sidebar>
      ) : null}
      <SidebarInset className={cn("min-h-0 min-w-0", SHEET)}>
        {wide || ownHeader || tab !== null || ownsBack(pathname) ? null : (
          <header className="flex h-header items-center border-b px-1 lg:hidden">
            <Link to={back.to} className="flex h-11 items-center gap-1 rounded-lg pr-3 pl-1 text-lead text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
              <ChevronLeftIcon aria-hidden className="size-5" />
              {back.label}
            </Link>
          </header>
        )}
        {/* A switch or a sign-out that failed, over the page on any width. */}
        {failure === null ? null : (
          <Banner tone="error" title={failure.title} actions={<Button variant="outline" size="sm" onClick={() => setFailure(null)}>Dismiss</Button>}>
            {failure.detail}
          </Banner>
        )}
        {/* Home on a phone is the inbox; on a desk it is the composer, which a phone has at /new. */}
        {!wide && tab === "inbox" ? (
          <PhoneInbox me={me} />
        ) : (
          <div className={cn("flex min-h-0 flex-1 flex-col lg:overflow-y-auto", !wide && tab !== null && "pb-14")}>
            <InSheet>
              <Outlet />
            </InSheet>
          </div>
        )}
        {wide || tab === null ? null : <PhoneTabBar me={me} active={tab} />}
      </SidebarInset>
    </SidebarProvider>
    </InboxProvider>
  );
}

/** The app's own sidebar: the organization or Mend, then its pages. */
function AppNav({ me, pathname, onFailure }: { readonly me: Me; readonly pathname: string; readonly onFailure: (w: Words) => void }) {
  return (
    <>
      <SidebarHeader className="gap-1 p-0">
        {showsOrganizations(me) ? (
          <OrganizationMenu me={me} onFailure={onFailure} />
        ) : (
          <div className={DESK_TITLE}>
            <p className="text-lead font-semibold text-foreground">Mend</p>
            <p className="text-row text-foreground-2">{window.location.host}</p>
          </div>
        )}
        <SidebarMenu aria-label="Pages" className="mt-3">
          <NavItem to="/" active={pathname === "/"} icon={<HomeIcon aria-hidden />}>
            Home
          </NavItem>
          <NavItem to="/p" active={pathname === "/p" || pathname.startsWith("/p/")} icon={<FolderIcon aria-hidden />}>
            Projects
          </NavItem>
          <NavItem to="/m" active={pathname === "/m"} icon={<ServerIcon aria-hidden />}>
            Machines
          </NavItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="mt-3 gap-0">
        <SidebarInbox me={readerOf(me)} />
      </SidebarContent>
    </>
  );
}
