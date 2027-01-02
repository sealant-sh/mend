import { InlineAlert } from "@mend/ui/components/banner";
import { Lump, type LumpStatus } from "@mend/ui/components/lump";
import { Segmented } from "@mend/ui/components/segmented";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@mend/ui/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@mend/ui/components/ui/dropdown-menu";
import { SidebarInput, SidebarMenu, SidebarMenuAction, SidebarMenuButton, SidebarMenuItem } from "@mend/ui/components/ui/sidebar";
import { cn } from "@mend/ui/lib/utils";
import { Link, useLocation } from "@tanstack/react-router";
import { ChevronRight, EllipsisIcon, SquarePenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { SessionSummary } from "#/api/generated.ts";
import { markSession } from "#/api/routes.ts";
import { GROUPS, grouped, groupOf, nextSnoozeEnd, type Reader, rowLine, saveOf, stateWord, titleOf, waitsOn } from "#/lib/inbox.ts";
import { failureWords, type Words } from "#/lib/words.ts";

import { useInbox, useLiveInbox } from "./inbox-provider.tsx";
import { RenameDialog } from "./session-name.tsx";

/**
 * The sidebar's inbox (DESIGN.md §3): search and New session, a filter line, then the groups
 * Waiting on you, To review, Running, Snoozed and Done, each with its count (the first two open,
 * the rest folded). A row is the session's lump, its title and one muted line. Every count follows
 * from the filter the line states.
 */

/** The lump's shape for a session: its state as the person sees it. */
export const lumpOf = (s: SessionSummary, me: Reader): LumpStatus => {
  if (waitsOn(s, me) || saveOf(s) === "not_saved") return "wait";
  switch (s.state) {
    case "starting":
    case "running":
    case "waiting":
    case "waiting_on_you":
    case "stopping":
      return "run";
    case "completed":
      return "done";
    case "failed":
      return "fail";
    case "stopped":
      return "stop";
    default:
      return "idle";
  }
};

/** Tomorrow at 9:00 in the browser's own time: when "Snooze until tomorrow" brings a session back. */
export const tomorrowMorning = (now: Date): string => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0).toISOString();

function Row({ s, me, active, onFailure, onRename }: { readonly s: SessionSummary; readonly me: Reader; readonly active: boolean; readonly onFailure: (w: Words) => void; readonly onRename: (id: string) => void }) {
  const inbox = useLiveInbox();
  const mark = async (body: { done?: boolean; snoozed_until?: string }) => {
    const r = await markSession(s.id, body);
    if (r.ok) inbox.apply(r.data);
    else onFailure(failureWords(r.failure, "Marking the session"));
  };
  const snoozed = s.snoozed_until !== "" && Date.parse(s.snoozed_until) > Date.now();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} className="h-auto items-start py-1.5 max-lg:pr-13!" render={<Link to="/s/$id" params={{ id: s.id }} />}>
        <Lump status={lumpOf(s, me)} className="mt-0.5" />
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-row text-foreground">{titleOf(s)}</span>
          {/* On the selected row's darker ground the warning color falls short of AA (4.1:1): there the
              line, which says the work isn't saved in words, takes the text color, a little heavier. */}
          <span className={cn("truncate text-meta", saveOf(s) === "not_saved" ? (active ? "font-medium text-foreground" : "text-warning") : "text-foreground-2")}>{rowLine(s, me)}</span>
        </span>
        <span className="sr-only">, {stateWord(s, me)}</span>
      </SidebarMenuButton>
      <DropdownMenu>
        {/* The kit's 20px action widens its touch area with an overlay axe does not count: on a
            phone the button itself is a touch target's 44px (DESIGN.md §3). */}
        <DropdownMenuTrigger render={<SidebarMenuAction showOnHover className="max-lg:top-1/2! max-lg:size-11 max-lg:-translate-y-1/2" aria-label={`${titleOf(s)}: more`} data-more-for={s.id} />}>
          <EllipsisIcon aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-56">
          {s.done_at === "" ? <DropdownMenuItem onClick={() => void mark({ done: true })}>Mark done</DropdownMenuItem> : <DropdownMenuItem onClick={() => void mark({ done: false })}>Mark not done</DropdownMenuItem>}
          {snoozed ? (
            <DropdownMenuItem onClick={() => void mark({ done: s.done_at !== "" })}>Stop snoozing</DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={() => void mark({ done: s.done_at !== "", snoozed_until: tomorrowMorning(new Date()) })}>Snooze until tomorrow</DropdownMenuItem>
          )}
          {/* Its owner's alone, as the server decides. */}
          {s.owner_id === me.id ? (
            <DropdownMenuItem
              onClick={() => onRename(s.id)}
            >
              Rename…
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

/**
 * Where focus goes when a rename's dialog closes: the row's menu button, if the row is drawn; else
 * the trigger of the group it is in now (it may have moved to a folded one while the dialog was
 * open); else the inbox's search.
 */
const focusAfterRename = (s: SessionSummary, me: Reader): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-more-for="${s.id}"]`) ??
  document.querySelector<HTMLElement>(`[data-group="${groupOf(s, me, Date.now())}"]`) ??
  document.querySelector<HTMLElement>('input[aria-label="Search sessions"]');

/** The inbox: on a desk in the sidebar, on a phone as Inbox's page (`newSession` off: its heading has it). */
export function SidebarInbox({ me, newSession = true }: { readonly me: Reader; readonly newSession?: boolean }) {
  const state = useInbox();
  const pathname = useLocation({ select: (l) => l.pathname });
  const [mine, setMine] = useState(false);
  const [search, setSearch] = useState("");
  const [failure, setFailure] = useState<Words | null>(null);
  // What a rename from a row says, once, for the whole inbox; and the session being renamed,
  // held here so its dialog outlives its row moving group.
  const [said, setSaid] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const renamed = renaming === null ? undefined : state.sessions.get(renaming);
  const startRename = (id: string) => {
    setSaid("");
    setRenaming(id);
  };
  // A snooze ends by itself: the list is drawn again then, as nothing else may redraw it.
  const [, setTick] = useState(0);
  const now = Date.now();
  const wakeAt = nextSnoozeEnd(state.sessions.values(), now);
  useEffect(() => {
    if (wakeAt === null) return;
    // A timer longer than about 24 days overflows; it comes back then and looks again.
    const timer = setTimeout(() => setTick((t) => t + 1), Math.min(wakeAt - Date.now() + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [wakeAt]);
  const groups = grouped(state.sessions.values(), me, now, { mine, search });
  const shown = Object.values(groups).reduce((n, g) => n + g.length, 0);
  const openId = pathname.startsWith("/s/") ? pathname.slice(3) : "";
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex gap-1.5">
        <SidebarInput aria-label="Search sessions" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        {newSession ? (
          <Link to="/" aria-label="New session" title="New session" className="grid size-8 shrink-0 place-items-center rounded-lg text-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:size-11">
            <SquarePenIcon aria-hidden className="size-4" />
          </Link>
        ) : null}
      </div>
      <Segmented
        aria-label="Which sessions"
        className="w-full text-foreground-2"
        value={mine ? "mine" : "all"}
        options={[
          { value: "all", label: "All projects" },
          { value: "mine", label: "Mine" },
        ]}
        onValueChange={(v) => setMine(v === "mine")}
      />
      {state.status === "reconnecting" ? (
        <p role="status" className="px-2 text-meta text-foreground-2">
          Reconnecting. The list shows what it had.
        </p>
      ) : null}
      {state.newer ? (
        <p className="px-2 text-meta text-foreground-2">The server is newer than this page: reload to see everything.</p>
      ) : null}
      {(state.status === "broken" || state.status === "failed") && state.words !== null ? <InlineAlert title={state.words.title}>{state.words.detail}</InlineAlert> : null}
      {failure === null ? null : <InlineAlert title={failure.title}>{failure.detail}</InlineAlert>}
      <span role="status" className="sr-only">
        {said}
      </span>
      {renamed === undefined ? null : <RenameDialog key={renamed.id} s={renamed} onClose={() => setRenaming(null)} onRenamed={setSaid} focusAfter={() => focusAfterRename(renamed, me)} />}
      {state.status === "loading" ? (
        <p role="status" className="px-2 text-row text-foreground-2">
          Loading sessions
        </p>
      ) : state.sessions.size === 0 ? (
        <p className="px-2 text-row text-foreground-2">No sessions yet. Start one with New session.</p>
      ) : shown === 0 ? (
        <p className="px-2 text-row text-foreground-2">No sessions match{search.trim() === "" ? "" : ` "${search.trim()}"`}{mine ? " among yours" : ""}.</p>
      ) : (
        GROUPS.map((g) => {
          const rows = groups[g.id];
          if (rows.length === 0) return null;
          return (
            <Collapsible key={g.id} defaultOpen={g.open}>
              <CollapsibleTrigger data-group={g.id} className="group/g flex h-7.5 w-full items-center gap-1 rounded-md px-2 text-meta font-semibold text-foreground-2 outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring">
                <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[panel-open]/g:rotate-90" />
                <span>{g.label}</span>
                <span className="ml-auto font-normal tabular-nums">{rows.length}</span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <SidebarMenu aria-label={g.label}>
                  {rows.map((s) => (
                    <Row key={s.id} s={s} me={me} active={s.id === openId} onFailure={setFailure} onRename={startRename} />
                  ))}
                </SidebarMenu>
              </CollapsibleContent>
            </Collapsible>
          );
        })
      )}
    </div>
  );
}
