import { InlineAlert } from "@mend/ui/components/banner";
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
} from "@mend/ui/components/ui/sidebar";
import { cn } from "@mend/ui/lib/utils";
import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { ChevronsUpDownIcon, HomeIcon, LogOutIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { signOut, switchOrganization } from "#/api/routes.ts";
import type { Me } from "#/api/generated.ts";
import { failureWords, type Words } from "#/lib/words.ts";

import { InSheet } from "./route-screens.tsx";

/** The sidebar's width, as today's Mend draws it. */
const SIDEBAR_WIDTH = "264px";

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
        className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-row font-semibold text-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50"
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
  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    const r = await signOut();
    if (r.ok) {
      // A full load of the sign-in page, so nothing the account read stays in the page.
      window.location.assign("/sign-in");
      return;
    }
    setLeaving(false);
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

function NavItem({ to, active, icon, children }: { readonly to: "/" | "/settings/account"; readonly active: boolean; readonly icon: React.ReactNode; readonly children: string }) {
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
export function AppFrame({ me }: { readonly me: Me }) {
  const pathname = useLocation({ select: (l) => l.pathname });
  const [failure, setFailure] = useState<Words | null>(null);
  const settings = pathname.startsWith("/settings");
  return (
    <SidebarProvider style={{ "--sidebar-width": SIDEBAR_WIDTH } as React.CSSProperties} className="bg-canvas lg:h-dvh">
      <Sidebar aria-label="Sidebar" className="bg-sidebar pt-3 pr-2 pb-2.5 pl-3 text-sidebar-foreground group-data-[side=left]:border-r-0">
        <SidebarHeader className="gap-1 p-0">
          {showsOrganizations(me) ? (
            <OrganizationMenu me={me} onFailure={setFailure} />
          ) : (
            <div className="px-2">
              <p className="text-lead font-semibold text-foreground">Mend</p>
              <p className="text-row text-foreground-2">{window.location.host}</p>
            </div>
          )}
          <SidebarMenu aria-label="Pages" className="mt-3">
            <NavItem to="/" active={pathname === "/"} icon={<HomeIcon aria-hidden />}>
              Home
            </NavItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent />
        <SidebarFooter className="gap-0.5 border-t border-sidebar-border p-0 pt-2">
          {failure === null ? null : (
            <InlineAlert title={failure.title} className="mb-2">
              {failure.detail}
            </InlineAlert>
          )}
          <SidebarMenu>
            <NavItem to="/settings/account" active={settings} icon={<SettingsIcon aria-hidden />}>
              Settings
            </NavItem>
          </SidebarMenu>
          <AccountMenu me={me} onFailure={setFailure} />
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="min-h-0 min-w-0 lg:my-sheet-inset lg:mr-sheet-inset lg:overflow-hidden lg:rounded-xl lg:border lg:border-sheet-border lg:shadow-sheet">
        <header className={cn("flex h-header items-center gap-2 border-b px-2 lg:hidden")}>
          <SidebarTrigger className="size-11" aria-label="Open the sidebar" />
          <span className="text-lead font-semibold text-foreground">Mend</span>
        </header>
        <div className="flex min-h-0 flex-1 flex-col lg:overflow-y-auto">
          <InSheet>
            <Outlet />
          </InSheet>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
