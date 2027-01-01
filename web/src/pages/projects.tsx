import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@mend/ui/components/ui/empty";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { Switch } from "@mend/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@mend/ui/components/ui/table";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { FolderIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { Me, Project } from "#/api/generated.ts";
import { createProject, shareProject } from "#/api/routes.ts";
import { NotFoundScreen, QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { DeleteSection, NameRow, RepositoryRows } from "#/components/project-actions.tsx";
import { EnvSection } from "#/components/env-section.tsx";
import { NetworkSection } from "#/components/network-policy.tsx";
import { PhoneBack, PhoneBackBar } from "#/components/phone-tabs.tsx";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { failureOf, projectsQuery } from "#/lib/queries.ts";
import { day } from "#/lib/time.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * Projects: the repositories sessions work in. `/p` is the table of the projects the person sees
 * (a shadcn table of hairline rows, DESIGN.md §5), with Add project…; `/p/<id>` is one project.
 * A project is private to its creator until it is shared with the organization
 * (docs/blood-access.md).
 */

/** "Shared" or "Private", as the table says it. */
export const visibilityWord = (p: Project): string => (p.shared === true ? "Shared" : "Private");

/** The project's repository, as one line: the first, and how many more. */
export const repositoryLine = (p: Project): string => {
  const [first, ...rest] = p.repositories;
  if (first === undefined) return "No repository";
  return rest.length === 0 ? first : `${first} and ${rest.length} more`;
};

function PageHeader({ title, action, back = false }: { readonly title: string; readonly action?: ReactNode; readonly back?: boolean }) {
  return (
    <header className="flex h-header shrink-0 items-center justify-between gap-4 border-b px-4 lg:px-6">
      <div className="flex min-w-0 items-center gap-1">
        {back ? <PhoneBack to="/p" label="Projects" /> : null}
        <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
          {title}
        </h1>
      </div>
      {action}
    </header>
  );
}

export function ProjectsPage() {
  const projects = useQuery(projectsQuery());
  const [adding, setAdding] = useState(false);
  // What was deleted from its own page, said once, with focus, where the person lands; the history
  // entry then forgets it, so a reload or Back doesn't say it again.
  const navigate = useNavigate();
  const arrived = useRouterState({ select: (s) => s.location.state.deleted ?? "" });
  const [deleted, setDeleted] = useState(arrived);
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (arrived === "") return;
    setDeleted(arrived);
    void navigate({ to: "/p", replace: true, state: {} });
  }, [arrived, navigate]);
  useEffect(() => {
    if (deleted === "") return;
    // After the dialog it came from has let go.
    const t = setTimeout(() => said.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [deleted]);
  const list = projects.data?.projects ?? [];
  const add = (
    <Button className="max-lg:h-11" onClick={() => setAdding(true)}>
      Add project…
    </Button>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Projects" action={list.length === 0 ? undefined : add} />
      <div className="mx-auto w-full max-w-settings flex-1 pb-16 lg:px-8 lg:pt-6">
        {deleted === "" ? null : (
          <p ref={said} role="status" tabIndex={-1} className="px-4 pt-3 text-row text-foreground outline-none lg:px-0">
            {deleted}
          </p>
        )}
        {projects.isError && projects.data !== undefined ? <QueryStale failure={failureOf(projects.error)} what="your projects" retry={() => void projects.refetch()} retrying={projects.isFetching} /> : null}
        {projects.isPending ? (
          <QueryPending what="your projects" />
        ) : projects.data === undefined ? (
          <QueryError failure={failureOf(projects.error)} what="your projects" retry={() => void projects.refetch()} retrying={projects.isFetching} />
        ) : list.length === 0 ? (
          <Empty className="mt-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderIcon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>
                <h2>No projects yet</h2>
              </EmptyTitle>
              <EmptyDescription>A project is a repository your sessions work in. Add one to start a session in it.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{add}</EmptyContent>
          </Empty>
        ) : (
          <>
            <p className="px-4 py-3 text-row text-muted-foreground lg:px-0">
              {list.length === 1 ? "1 project" : `${list.length} projects`} you can see: your own, and those shared with everyone.
            </p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-full">Name</TableHead>
                  <TableHead className="max-md:hidden">Repository</TableHead>
                  <TableHead>Who sees it</TableHead>
                  <TableHead className="max-md:hidden">Added</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="font-medium">
                      <Link to="/p/$id" params={{ id: p.id }} className="outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50">
                        {p.name}
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-80 truncate font-mono text-meta max-md:hidden">{repositoryLine(p)}</TableCell>
                    <TableCell className="text-muted-foreground">{visibilityWord(p)}</TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground max-md:hidden">{day(p.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}
      </div>
      {adding ? <AddProjectDialog onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

/** What a refused new project says. */
export const projectWords = (f: Failure): Words =>
  f.kind === "refused" && f.status === 400 && f.message !== "" ? { title: "Mend didn't add the project.", detail: sentence(f.message) } : failureWords(f, "Adding the project");

function AddProjectDialog({ onClose }: { readonly onClose: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [repository, setRepository] = useState("");
  const [shared, setShared] = useState(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const repoRef = useRef<HTMLInputElement>(null);
  const nameProblem = sent && name.trim() === "" ? "Give the project a name." : undefined;
  const repoProblem = sent && repository.trim() === "" ? "Give the repository's URL, or a path on the machine that runs sessions." : undefined;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setSent(true);
    if (name.trim() === "") return nameRef.current?.focus();
    if (repository.trim() === "") return repoRef.current?.focus();
    setPending(true);
    setFailure(null);
    const r = await createProject({ name: name.trim(), repositories: [repository.trim()], shared });
    setPending(false);
    if (!r.ok) {
      setFailure(projectWords(r.failure));
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
    onClose();
    void navigate({ to: "/p/$id", params: { id: r.data.id } });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <form onSubmit={(event) => void submit(event)} noValidate aria-label="Add project">
          <DialogHeader>
            <DialogTitle>Add project</DialogTitle>
            <DialogDescription>Sessions in it start from this repository, each in a workspace of its own.</DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 mb-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="project-name">Name</FieldLabel>
                <Input id="project-name" ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={nameProblem === undefined ? undefined : true} aria-describedby={nameProblem === undefined ? undefined : "project-name-problem"} />
                {nameProblem === undefined ? null : <FieldError id="project-name-problem">{nameProblem}</FieldError>}
              </Field>
              <Field>
                <FieldLabel htmlFor="project-repository">Repository</FieldLabel>
                <Input
                  id="project-repository"
                  ref={repoRef}
                  spellCheck={false}
                  className="font-mono"
                  value={repository}
                  onChange={(e) => setRepository(e.target.value)}
                  placeholder="https://github.com/acme/app.git"
                  aria-invalid={repoProblem === undefined ? undefined : true}
                  aria-describedby="project-repository-hint"
                />
                {repoProblem === undefined ? (
                  <FieldDescription id="project-repository-hint">A Git URL the workspace can clone, or a path on the machine that runs sessions.</FieldDescription>
                ) : (
                  <FieldError id="project-repository-hint">{repoProblem}</FieldError>
                )}
              </Field>
              <Field orientation="horizontal">
                <Switch id="project-shared" checked={shared} onCheckedChange={setShared} />
                <div>
                  <FieldLabel htmlFor="project-shared">Share with everyone in the organization</FieldLabel>
                  <FieldDescription>They see the project and read its sessions. Off, only you see it. You can change this later.</FieldDescription>
                </div>
              </Field>
              {failure === null ? null : (
                <InlineAlert title={failure.title} role="alert">
                  {failure.detail}
                </InlineAlert>
              )}
            </FieldGroup>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Adding…" : "Add project"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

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
      <PageHeader title={p.name} back />
      <div className="mx-auto w-full max-w-settings pt-6 pb-16 lg:px-8">
        {projects.isError && projects.data !== undefined ? <QueryStale failure={failureOf(projects.error)} what="the project" retry={() => void projects.refetch()} retrying={projects.isFetching} /> : null}
        <SettingSection title="Repository">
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
