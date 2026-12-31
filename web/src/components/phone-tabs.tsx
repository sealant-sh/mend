import { buttonVariants } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ChevronLeftIcon, FolderIcon, InboxIcon, ServerIcon, SettingsIcon, SquarePenIcon } from "lucide-react";

import type { Me } from "#/api/generated.ts";
import { grouped, type Reader, readerOf } from "#/lib/inbox.ts";
import { useWide } from "#/lib/wide.ts";

import { useInbox } from "./inbox-provider.tsx";
import { SidebarInbox } from "./sidebar-inbox.tsx";

/**
 * The phone's frame (under 1024px, DESIGN.md §3): no sidebar. The tab bar at the foot of the three
 * tabs' own pages, Inbox, Projects and Settings, and the inbox as Inbox's page. The New session
 * composer is `/new` there. As main's web app draws them (`phone-inbox.tsx`).
 */

export type Tab = "inbox" | "projects" | "machines" | "settings";

/** Which tab's own page `pathname` is, if it is one. */
export const tabOf = (pathname: string): Tab | null => {
  if (pathname === "/") return "inbox";
  if (pathname === "/p" || pathname === "/p/") return "projects";
  if (pathname === "/m" || pathname === "/m/") return "machines";
  if (pathname === "/settings" || pathname === "/settings/") return "settings";
  return null;
};

/** Whether page `pathname` draws its own header, back link and title in one (a project's, a session's). */
export const ownsBack = (pathname: string): boolean => pathname.startsWith("/p/") || pathname.startsWith("/s/");

/** On a phone, the back link at the start of a page's own header, beside its title; nothing on a desk. */
export function PhoneBack({ to, label }: { readonly to: "/" | "/p"; readonly label: string }) {
  const wide = useWide();
  if (wide) return null;
  return (
    <Link to={to} aria-label={`Back to ${label}`} className={cn(buttonVariants({ variant: "ghost", size: "icon-touch" }), "-ml-2 shrink-0")}>
      <ChevronLeftIcon aria-hidden className="size-5" />
    </Link>
  );
}

/**
 * A page that draws its own header (`ownsBack`) and has none yet, or never will: loading, not
 * found, or failed to load. On a phone, a bar with only the way back, so there is always one.
 */
export function PhoneBackBar({ to, label, children }: { readonly to: "/" | "/p"; readonly label: string; readonly children: ReactNode }) {
  const wide = useWide();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {wide ? null : (
        <header className="flex h-header shrink-0 items-center border-b px-4">
          <PhoneBack to={to} label={label} />
        </header>
      )}
      {children}
    </div>
  );
}

/** The tab a page under it goes back to: a project's page to Projects, the rest to Inbox. */
export const backOf = (pathname: string): { readonly to: "/" | "/p"; readonly label: string } =>
  pathname.startsWith("/p/") ? { to: "/p", label: "Projects" } : { to: "/", label: "Inbox" };

/** How many sessions wait on the reader: Inbox's badge. */
const useWaiting = (me: Reader): number => {
  const state = useInbox();
  return grouped(state.sessions.values(), me, Date.now(), { mine: false, search: "" }).waiting.length;
};

/** The phone's bottom navigation: Inbox, Projects, Machines, Settings. */
export function PhoneTabBar({ me, active }: { readonly me: Me; readonly active: Tab }) {
  const waiting = useWaiting(readerOf(me));
  const tabs = [
    { key: "inbox", to: "/", label: "Inbox", icon: <InboxIcon aria-hidden /> },
    { key: "projects", to: "/p", label: "Projects", icon: <FolderIcon aria-hidden /> },
    { key: "machines", to: "/m", label: "Machines", icon: <ServerIcon aria-hidden /> },
    { key: "settings", to: "/settings", label: "Settings", icon: <SettingsIcon aria-hidden /> },
  ] as const;
  return (
    <nav aria-label="Tabs" className="fixed inset-x-0 bottom-0 z-20 border-t bg-background pb-[env(safe-area-inset-bottom)] lg:hidden">
      <div className="grid h-14 grid-cols-4">
        {tabs.map((tab) => (
          <Link
            key={tab.key}
            to={tab.to}
            aria-current={tab.key === active ? "page" : undefined}
            className={cn(
              "relative flex flex-col items-center justify-center gap-0.75 text-2xs font-medium outline-none focus-visible:bg-muted [&_svg]:size-5.5",
              tab.key === active ? "text-foreground" : "text-foreground-2",
            )}
          >
            {tab.icon}
            {tab.label}
            {/* After the label in the page, so the name reads as it is seen: "Inbox 4 waiting on you". */}
            {tab.key === "inbox" && waiting > 0 ? (
              <>
                <span className="absolute top-1.5 left-[calc(50%+4px)] grid h-4.5 min-w-4.5 place-items-center rounded-full bg-warning px-1.25 text-2xs font-semibold text-background">
                  {waiting}
                </span>
                <span className="sr-only"> waiting on you</span>
              </>
            ) : null}
          </Link>
        ))}
      </div>
    </nav>
  );
}

/** The inbox as Inbox's page on a phone: its heading, New session, then the sidebar's inbox. */
export function PhoneInbox({ me }: { readonly me: Me }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background pb-14 lg:hidden">
      <header className="sticky top-0 z-10 flex items-center gap-1 bg-background pt-3 pr-1 pb-1 pl-4">
        <div className="min-w-0 flex-1">
          <h1 tabIndex={-1} data-page-title className="text-2xl font-semibold tracking-tight text-foreground outline-none">
            Inbox
          </h1>
          <p className="truncate text-meta text-foreground-2">{(me.organizations ?? []).length > 1 ? me.organization_name : window.location.host}</p>
        </div>
        <Link to="/new" aria-label="New session" className={buttonVariants({ variant: "ghost", size: "icon-touch" })}>
          <SquarePenIcon aria-hidden className="size-5.5" />
        </Link>
      </header>
      <div className="px-3 pt-2">
        <SidebarInbox me={readerOf(me)} newSession={false} />
      </div>
    </div>
  );
}
