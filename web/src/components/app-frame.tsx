import { Banner } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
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
  SidebarTrigger,
  useSidebar,
} from "@mend/ui/components/ui/sidebar";
import { cn } from "@mend/ui/lib/utils";
import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { ChevronsUpDownIcon, FolderIcon, HomeIcon, LogOutIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { signOut, switchOrganization } from "#/api/routes.ts";
import type { Me } from "#/api/generated.ts";
import { failureWords, type Words } from "#/lib/words.ts";
import { forgetDrafts } from "#/lib/drafts.ts";
import { readerOf } from "#/lib/inbox.ts";

import { DESK_COLUMN, DESK_TITLE, SHEET, SIDEBAR_WIDTH } from "./frame.ts";
import { SettingsNav } from "./settings/settings-nav.tsx";
import { InboxProvider, useLiveInbox } from "./inbox-provider.tsx";
import { InSheet } from "./route-screens.tsx";
import { SidebarInbox } from "./sidebar-inbox.tsx";


/** "AL" for Ada Lovelace. */
export const initialsOf = (name: string): string =>
  name
    .split(/\s+/)
    .filter((w) => w !== "")
    .slice(0, 2)
    .map((w) => w.charAt(0))
    .join("")
    .toUpperCase();

/**
 * Whether the console shows organizations at all. A new install has one organization, and the
 * console names none until the person belongs to a second (docs/blood-phase4.md).
 */
export const showsOrganizations = (me: Me): boolean => (me.organizations ?? []).length > 1;

/** The organization this browser acts in, and the others the person may switch to. */
function OrganizationMenu({ me, onFailure }: { readonly me: Me; readonly onFailure: (w: Words) => void }) {
  const [busy, setBusy] = useState(false);
  const choose = async (id: string) => {
    if (id === me.organization || busy) return;
    setBusy(true);
    const r = await switchOrganization(id);
    if (r.ok) {
      // A full load, so nothing read in the organization left stays in the page.
      window.location.assign("/");
      return;
    }
    setBusy(false);
    onFailure(failureWords(r.failure, "The switch"));
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${me.organization_name}, switch organization`}
        className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-row font-semibold text-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:h-11 max-lg:text-lead"
      >
        <span className="min-w-0 flex-1 truncate">{me.organization_name}</span>
        <ChevronsUpDownIcon aria-hidden className="size-4 text-foreground-2" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Your organizations</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={me.organization} onValueChange={(v) => void choose(String(v))}>
            {(me.organizations ?? []).map((o) => (
              <DropdownMenuRadioItem key={o.id} value={o.id} disabled={busy}>
                {o.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Who is signed in, at the foot of the sidebar, with Sign out. */
function AccountMenu({ me, onFailure }: { readonly me: Me; readonly onFailure: (w: Words) => void }) {
  const [leaving, setLeaving] = useState(false);
  const inbox = useLiveInbox();
  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    // The session list stops first: the sign-out ends its feed, and this tab knows why.
    inbox.stop();
    const r = await signOut();
    if (r.ok) {
      // What this person wrote stays with them, not with the browser.
      forgetDrafts(me.person);
      // A full load of the sign-in page, so nothing the account read stays in the page.
      window.location.assign("/sign-in");
      return;
    }
    setLeaving(false);
    inbox.start();
    onFailure(failureWords(r.failure, "Signing out"));
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex h-11 w-full items-center gap-2.5 rounded-lg px-1.5 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span aria-hidden className="grid size-7.5 shrink-0 place-items-center rounded-full bg-sidebar-accent text-2xs font-semibold text-foreground">
          {initialsOf(me.name)}
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-row font-medium text-foreground">{me.name}</span>
          {me.login === undefined ? null : <span className="truncate text-meta text-foreground-2">{me.login}</span>}
        </span>
        {/* Named by what it shows, then what it is (WCAG 2.5.3: the visible text is in the name). */}
        <span className="sr-only">, account menu</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{window.location.host}</DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => void leave()} disabled={leaving}>
          <LogOutIcon aria-hidden />
          {leaving ? "Signing out…" : "Sign out"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavItem({ to, active, icon, children }: { readonly to: "/" | "/p" | "/settings"; readonly active: boolean; readonly icon: React.ReactNode; readonly children: string }) {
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
 * the sheet the page sits on. Under 1024px the sidebar opens over the page from the header's
 * button.
 */
/**
 * The sidebar's column on a phone. The kit's sheet takes no class of ours, so the desk's insets
 * (`DESK_COLUMN`) are given here, inside it; on a desk the sidebar has them already.
 */
function PhoneColumn({ children }: { readonly children: React.ReactNode }) {
  const { isMobile } = useSidebar();
  return isMobile ? <div className={cn("flex min-h-0 flex-1 flex-col", DESK_COLUMN)}>{children}</div> : <>{children}</>;
}

export function AppFrame({ me }: { readonly me: Me }) {
  const pathname = useLocation({ select: (l) => l.pathname });
  const [failure, setFailure] = useState<Words | null>(null);
  const settings = pathname.startsWith("/settings");
  // A settings page draws its own phone header, with Back to Settings; the list of settings and
  // every other page have the frame's.
  const ownHeader = settings && pathname !== "/settings" && pathname !== "/settings/";
  return (
    <InboxProvider>
    <SidebarProvider style={{ "--sidebar-width": SIDEBAR_WIDTH } as React.CSSProperties} className="bg-canvas lg:h-dvh">
      <Sidebar aria-label="Sidebar" className={cn("bg-sidebar text-sidebar-foreground group-data-[side=left]:border-r-0", DESK_COLUMN)}>
        <PhoneColumn>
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
        </PhoneColumn>
      </Sidebar>
      <SidebarInset className={cn("min-h-0 min-w-0", SHEET)}>
        {ownHeader ? null : (
          <header className={cn("flex h-header items-center gap-2 border-b px-2 lg:hidden")}>
            <SidebarTrigger className="size-11" aria-label="Open the sidebar" />
            {/* With two organizations or more, the phone says which one this is, and switches. */}
            {showsOrganizations(me) ? (
              <div className="min-w-0 flex-1">
                <OrganizationMenu me={me} onFailure={setFailure} />
              </div>
            ) : (
              <span className="text-lead font-semibold text-foreground">Mend</span>
            )}
          </header>
        )}
        {/* A switch or a sign-out that failed, over the page on any width. */}
        {failure === null ? null : (
          <Banner tone="error" title={failure.title} actions={<Button variant="outline" size="sm" onClick={() => setFailure(null)}>Dismiss</Button>}>
            {failure.detail}
          </Banner>
        )}
        <div className="flex min-h-0 flex-1 flex-col lg:overflow-y-auto">
          <InSheet>
            <Outlet />
          </InSheet>
        </div>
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
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="mt-3 gap-0">
        <SidebarInbox me={readerOf(me)} />
      </SidebarContent>
    </>
  );
}
