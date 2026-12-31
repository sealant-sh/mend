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
import { ChevronsUpDownIcon, LogOutIcon } from "lucide-react";
import { useState } from "react";

import type { Me } from "#/api/generated.ts";
import { signOut, switchOrganization } from "#/api/routes.ts";
import { forgetDrafts } from "#/lib/drafts.ts";
import { failureWords, type Words } from "#/lib/words.ts";

import { useLiveInbox } from "./inbox-provider.tsx";

/**
 * Who is signed in and in which organization: the sidebar's foot and head on a desk, and the top of
 * the Settings tab on a phone, which has no sidebar.
 */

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
export function OrganizationMenu({ me, onFailure }: { readonly me: Me; readonly onFailure: (w: Words) => void }) {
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

/**
 * Signing out: the session list stops first (the sign-out ends its feed, and this tab knows why),
 * the person's drafts are forgotten, and the sign-in page is loaded whole, so nothing the account
 * read stays in the page.
 */
export const useSignOut = (me: Me, onFailure: (w: Words) => void) => {
  const [leaving, setLeaving] = useState(false);
  const inbox = useLiveInbox();
  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    inbox.stop();
    const r = await signOut();
    if (r.ok) {
      forgetDrafts(me.person);
      window.location.assign("/sign-in");
      return;
    }
    setLeaving(false);
    inbox.start();
    onFailure(failureWords(r.failure, "Signing out"));
  };
  return { leave, leaving };
};

/** Who is signed in, at the foot of the sidebar, with Sign out. */
export function AccountMenu({ me, onFailure }: { readonly me: Me; readonly onFailure: (w: Words) => void }) {
  const { leave, leaving } = useSignOut(me, onFailure);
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

