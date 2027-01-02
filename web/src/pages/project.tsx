import { InlineAlert } from "@mend/ui/components/banner";
import { Switch } from "@mend/ui/components/ui/switch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { Me } from "#/api/generated.ts";
import { shareProject } from "#/api/routes.ts";
import { EnvSection } from "#/components/env-section.tsx";
import { NetworkSection } from "#/components/network-policy.tsx";
import { PhoneBack, PhoneBackBar } from "#/components/phone-tabs.tsx";
import { DeleteSection, NameRow, RepositoryRows } from "#/components/project-actions.tsx";
import { NotFoundScreen, QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { takeAdded } from "#/lib/address.ts";
import { failureOf, projectsQuery } from "#/lib/queries.ts";
import { day } from "#/lib/time.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * One project (`/p/<id>`): its repositories, sharing, network policy, variables and secrets, and
 * deletion. Split from `projects.tsx` so opening `/p` stays light and neither loads on first paint.
 */

/** What a refused share or unshare says, by the server's code. */
export const shareWords = (f: Failure, shared: boolean): Words => {
  if (f.kind === "refused" && f.code === "others_sessions") {
    return { title: "The project stays shared.", detail: "Others have sessions in it, and making it private would hide their own work from them." };
  }
  if (f.kind === "refused" && f.status === 403) {
    return { title: shared ? "Only an owner can share a project." : "Only an owner can make a project private.", detail: "Ask an owner of the organization." };
  }
  return failureWords(f, shared ? "Sharing the project" : "Making the project private");
};

export function ProjectPage({ id, me }: { readonly id: string; readonly me: Me }) {
  const projects = useQuery(projectsQuery());
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  // Raised to open the network policy's change from elsewhere on the page.
  const [networkAsk, setNetworkAsk] = useState(0);
  // What the look at its address found when it was just added here: said once, on arriving.
  const [added] = useState(() => takeAdded(id));
  if (projects.isPending) return <PhoneBackBar to="/p" label="Projects"><QueryPending what="the project" /></PhoneBackBar>;
  if (projects.data === undefined) return <PhoneBackBar to="/p" label="Projects"><QueryError failure={failureOf(projects.error)} what="the project" retry={() => void projects.refetch()} retrying={projects.isFetching} /></PhoneBackBar>;
  const p = projects.data.projects.find((x) => x.id === id);
  // Not among those the person sees: as a missing one, whatever the reason (docs/blood-access.md).
  if (p === undefined) return <PhoneBackBar to="/p" label="Projects"><NotFoundScreen /></PhoneBackBar>;
  const owner = me.role === "owner";
  const change = async (shared: boolean) => {
    setPending(true);
    setFailure(null);
    const r = await shareProject(p.id, shared);
    setPending(false);
    if (!r.ok) {
      setFailure(shareWords(r.failure, shared));
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-header shrink-0 items-center justify-between gap-4 border-b px-4 lg:px-6">
        <div className="flex min-w-0 items-center gap-1">
          <PhoneBack to="/p" label="Projects" />
          <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
            {p.name}
          </h1>
        </div>
      </header>
      <div className="mx-auto w-full max-w-settings pt-6 pb-16 lg:px-8">
        {projects.isError && projects.data !== undefined ? <QueryStale failure={failureOf(projects.error)} what="the project" retry={() => void projects.refetch()} retrying={projects.isFetching} /> : null}
        {added === undefined ? null : (
          <InlineAlert className="mb-8 max-lg:mx-4" title={added.reach === "private" ? "Mend needs a Git login to read its repository." : added.reach === "login_refused" ? "Your Git login wasn't accepted." : "Mend couldn't tell whether it can read its repository."}>
            {sentence(added.words ?? "")}{" "}
            {added.reach === "private" || added.reach === "login_refused" ? (
              <Link to="/settings/logins" className="text-foreground underline underline-offset-2">
                {added.reach === "private" ? "Connect a Git login" : "Connect it again"}
              </Link>
            ) : (
              "A session says so if it can't."
            )}
          </InlineAlert>
        )}
        <SettingSection title={p.repositories.length > 1 ? "Repositories" : "Repository"}>
          <NameRow p={p} />
          <RepositoryRows p={p} owner={me.role === "owner"} onNetwork={() => setNetworkAsk((n) => n + 1)} />
          <SettingRow label="Added" description={day(p.created_at)} />
        </SettingSection>
        <SettingSection title="Who sees it">
          <SettingRow
            // The row says how it stands; the switch is what changes it. A private project is seen
            // by its creator alone, so whoever reads it private is that person (docs/blood-access.md).
            label={p.shared === true ? "Everyone in the organization sees it" : "Only you see it"}
            description={
              p.shared === true
                ? `They can read its sessions too.${owner ? " Turn this off and only the person who added it sees it." : ""}`
                : `You alone read its sessions.${owner ? " Turn this on to share it with everyone in the organization." : ""}`
            }
            note={
              failure === null ? (
                owner ? null : (
                  <span className="text-muted-foreground">Only an owner of the organization can change this.</span>
                )
              ) : (
                <InlineAlert title={failure.title}>{failure.detail}</InlineAlert>
              )
            }
            control={<Switch aria-label="Shared with everyone in the organization" checked={p.shared === true} disabled={!owner || pending} onCheckedChange={(v) => void change(v)} />}
          />
        </SettingSection>
        <NetworkSection project={p.id} owner={owner} ask={networkAsk} />
        <EnvSection project={p.id} owner={owner} onNetwork={() => setNetworkAsk((n) => n + 1)} />
        <DeleteSection p={p} />
      </div>
    </div>
  );
}
