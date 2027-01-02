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
import { FolderIcon, PlusIcon, XIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { AddressCheck, Project } from "#/api/generated.ts";
import { checkAddress, createProject } from "#/api/routes.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { asksFirst, cleanRepositories, MAX_PROJECT_REPOSITORIES, rememberAdded, repositoriesSummary, repositoriesText, repositoryRowProblems } from "#/lib/address.ts";
import { failureOf, projectsQuery } from "#/lib/queries.ts";
import { day } from "#/lib/time.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * Projects: the repositories sessions work in. `/p` is the table of the projects the person sees
 * (a shadcn table of hairline rows, DESIGN.md §5), with Add project…; `/p/<id>` lives in
 * `project.tsx`. A project is private to its creator until it is shared with the organization
 * (docs/blood-access.md).
 */

/** "Shared" or "Private", as the table says it. */
export const visibilityWord = (p: Project): string => (p.shared === true ? "Shared" : "Private");

/** The project's repository, as one line: the address for one, or `<first> and N more` for several. */
export const repositoryLine = (p: Project): string => repositoriesText(p.repositories);

function PageHeader({ title, action }: { readonly title: string; readonly action?: ReactNode }) {
  return (
    <header className="flex h-header shrink-0 items-center justify-between gap-4 border-b px-4 lg:px-6">
      <div className="flex min-w-0 items-center gap-1">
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
      <div className="mx-auto w-full max-w-settings flex-1 overflow-x-clip pb-16 lg:px-8 lg:pt-6">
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
                {list.map((p) => {
                  const summary = repositoriesSummary(p.repositories);
                  return (
                    <TableRow key={p.id}>
                      <TableCell className="font-medium">
                        <Link to="/p/$id" params={{ id: p.id }} className="outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50">
                          {p.name}
                        </Link>
                        {summary.more > 0 ? (
                          <span className="block text-meta font-normal text-muted-foreground md:hidden">
                            <span className="font-mono text-foreground">{summary.first}</span> <span className="whitespace-nowrap">and {summary.more} more</span>
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-80 text-meta max-md:hidden">
                        {summary.more > 0 ? (
                          <span className="flex min-w-0 items-baseline gap-1">
                            <span className="truncate font-mono text-foreground">{summary.first}</span>{" "}
                            <span className="shrink-0 whitespace-nowrap text-muted-foreground">and {summary.more} more</span>
                          </span>
                        ) : (
                          <span className="block truncate font-mono">{summary.first}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{visibilityWord(p)}</TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground max-md:hidden">{day(p.created_at)}</TableCell>
                    </TableRow>
                  );
                })}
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

interface LookedRepo {
  readonly url: string;
  readonly check: AddressCheck;
}

function AddProjectDialog({ onClose }: { readonly onClose: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const nextKey = useRef(2);
  const [rows, setRows] = useState<ReadonlyArray<{ readonly key: number; readonly value: string }>>([{ key: 1, value: "" }]);
  const [shared, setShared] = useState(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  // What the look at the address(es) found, when it asks before adding: nothing there, or no answer.
  const [asked, setAsked] = useState<{ readonly signature: string; readonly checks: ReadonlyArray<LookedRepo>; readonly stopping: ReadonlyArray<LookedRepo> } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const repoRefs = useRef(new Map<number, HTMLInputElement>());
  const several = rows.length > 1;
  const rawValues = rows.map((r) => r.value);
  const nameProblem = sent && name.trim() === "" ? "Give the project a name." : undefined;
  const rowProblems = sent ? repositoryRowProblems(rawValues) : rows.map(() => null);
  const signature = cleanRepositories(rawValues).join("\n");

  const focusRow = (key: number) => {
    repoRefs.current.get(key)?.focus();
  };
  const updateRow = (index: number, value: string) => {
    setRows((prev) => prev.map((r, i) => (i === index ? { ...r, value } : r)));
    setAsked(null);
  };
  const addRow = () => {
    if (rows.length >= MAX_PROJECT_REPOSITORIES) return;
    const key = nextKey.current;
    nextKey.current += 1;
    setRows((prev) => [...prev, { key, value: "" }]);
    setAsked(null);
    requestAnimationFrame(() => focusRow(key));
  };
  const removeRow = (index: number) => {
    if (rows.length <= 1) return;
    const fallback = rows[Math.max(0, index - 1)]?.key;
    setRows((prev) => prev.filter((_, i) => i !== index));
    setAsked(null);
    if (fallback !== undefined) requestAnimationFrame(() => focusRow(fallback));
  };
  const fillMeant = (index: number, key: number, meant: string) => {
    updateRow(index, meant);
    focusRow(key);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setSent(true);
    if (name.trim() === "") return nameRef.current?.focus();
    const problems = repositoryRowProblems(rawValues);
    const badIndex = problems.findIndex((p) => p !== null);
    if (badIndex !== -1) {
      const badRow = rows[badIndex];
      if (badRow !== undefined) focusRow(badRow.key);
      return;
    }
    const urls = cleanRepositories(rawValues);
    if (urls.length === 0) return;
    const sig = urls.join("\n");
    setPending(true);
    setFailure(null);
    // Each address looked at first, once, as it stands: nothing there or no answer asks before
    // adding; "Add anyway" adds what was looked at. A look that fails adds all the same.
    const anyway = asked !== null && asked.signature === sig;
    let checks: ReadonlyArray<LookedRepo> = anyway ? asked.checks : [];
    if (!anyway) {
      const results = await Promise.all(urls.map(async (url) => ({ url, looked: await checkAddress(url) })));
      checks = results.flatMap((x) => (x.looked.ok ? [{ url: x.url, check: x.looked.data }] : []));
      const stopping = checks.filter((c) => asksFirst(c.check));
      if (stopping.length > 0) {
        setPending(false);
        setAsked({ signature: sig, checks, stopping });
        return;
      }
    }
    const r = await createProject({ name: name.trim(), repositories: urls, shared });
    setPending(false);
    if (!r.ok) {
      setFailure(projectWords(r.failure));
      return;
    }
    for (const c of checks) {
      if (c.check.reach === "private" || c.check.reach === "login_refused" || c.check.reach === "unclear") {
        rememberAdded(r.data.id, c.check);
        break;
      }
    }
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
    onClose();
    void navigate({ to: "/p/$id", params: { id: r.data.id } });
  };
  const askedNow = asked !== null && asked.signature === signature ? asked.stopping : null;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <form onSubmit={(event) => void submit(event)} noValidate aria-label="Add project" className="flex min-h-0 flex-1 flex-col">
          <DialogHeader>
            <DialogTitle>Add project</DialogTitle>
            <DialogDescription>Sessions in it start from {several ? "these repositories" : "this repository"}, each in a workspace of its own.</DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 mb-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="project-name">Name</FieldLabel>
                <Input id="project-name" ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={nameProblem === undefined ? undefined : true} aria-describedby={nameProblem === undefined ? undefined : "project-name-problem"} />
                {nameProblem === undefined ? null : <FieldError id="project-name-problem">{nameProblem}</FieldError>}
              </Field>
              <Field>
                <FieldLabel htmlFor="project-repository">{several ? "Repositories" : "Repository"}</FieldLabel>
                {several ? (
                  <div className="grid gap-2">
                    {rows.map((row, i) => {
                      const problem = rowProblems[i] ?? null;
                      const inputId = i === 0 ? "project-repository" : `project-repository-${row.key}`;
                      const errId = `${inputId}-problem`;
                      const placeholder = i === 0 ? "https://github.com/acme/api.git" : i === 1 ? "https://github.com/acme/web.git" : "https://github.com/acme/repo.git";
                      return (
                        <div key={row.key} className="grid gap-1">
                          <div className="flex items-center gap-2">
                            <Input
                              id={inputId}
                              ref={(el) => {
                                if (el === null) repoRefs.current.delete(row.key);
                                else repoRefs.current.set(row.key, el);
                              }}
                              aria-label={`Repository ${i + 1}`}
                              spellCheck={false}
                              className="font-mono max-lg:h-11"
                              value={row.value}
                              onChange={(e) => updateRow(i, e.target.value)}
                              placeholder={placeholder}
                              aria-invalid={problem === null ? undefined : true}
                              aria-describedby={problem === null ? "project-repository-hint" : `${errId} project-repository-hint`}
                            />
                            {i > 0 ? (
                              <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground hover:text-foreground max-lg:size-11" aria-label={`Remove repository ${i + 1}`} onClick={() => removeRow(i)}>
                                <XIcon aria-hidden className="size-4" />
                              </Button>
                            ) : null}
                          </div>
                          {problem === null ? null : <FieldError id={errId}>{problem.words}</FieldError>}
                          {problem !== null && problem.meant !== "" ? (
                            <Button type="button" variant="link" className="h-auto justify-self-start p-0 font-mono text-row max-lg:min-h-11" onClick={() => fillMeant(i, row.key, problem.meant)}>
                              Did you mean {problem.meant}?
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                    <FieldDescription id="project-repository-hint">Git URLs the workspace can clone, or paths on the machine that runs sessions.</FieldDescription>
                  </div>
                ) : (
                  <>
                    <Input
                      id="project-repository"
                      ref={(el) => {
                        const key = rows[0]?.key ?? 1;
                        if (el === null) repoRefs.current.delete(key);
                        else repoRefs.current.set(key, el);
                      }}
                      spellCheck={false}
                      className="font-mono"
                      value={rows[0]?.value ?? ""}
                      onChange={(e) => updateRow(0, e.target.value)}
                      placeholder="https://github.com/acme/app.git"
                      aria-invalid={(rowProblems[0] ?? null) === null ? undefined : true}
                      aria-describedby="project-repository-hint"
                    />
                    {(rowProblems[0] ?? null) === null ? (
                      <FieldDescription id="project-repository-hint">A Git URL the workspace can clone, or a path on the machine that runs sessions.</FieldDescription>
                    ) : (
                      <FieldError id="project-repository-hint">{rowProblems[0]?.words}</FieldError>
                    )}
                    {rowProblems[0] !== null && rowProblems[0] !== undefined && rowProblems[0].meant !== "" ? (
                      <Button type="button" variant="link" className="h-auto justify-self-start p-0 font-mono text-row max-lg:min-h-11" onClick={() => fillMeant(0, rows[0]?.key ?? 1, rowProblems[0]?.meant ?? "")}>
                        Did you mean {rowProblems[0].meant}?
                      </Button>
                    ) : null}
                  </>
                )}
                {rows.length < MAX_PROJECT_REPOSITORIES ? (
                  <div>
                    <Button type="button" variant="ghost" size="sm" className="-ml-2 px-2 text-muted-foreground hover:text-foreground max-lg:h-11" onClick={addRow}>
                      <PlusIcon aria-hidden className="size-4" />
                      Add another repository
                    </Button>
                  </div>
                ) : (
                  <p className="text-meta text-muted-foreground">A session can use up to {MAX_PROJECT_REPOSITORIES} repositories.</p>
                )}
              </Field>
              <Field orientation="horizontal">
                <Switch id="project-shared" checked={shared} onCheckedChange={setShared} />
                <div>
                  <FieldLabel htmlFor="project-shared">Share with everyone in the organization</FieldLabel>
                  <FieldDescription>They see the project and read its sessions. Off, only you see it. You can change this later.</FieldDescription>
                </div>
              </Field>
              {askedNow === null || askedNow.length === 0 ? null : askedNow.length === 1 ? (
                <InlineAlert title={askedNow[0]?.check.reach === "not_found" ? "Nothing Mend can read is at that address." : "Mend couldn't reach that address."} role="alert">
                  {several ? (
                    <>
                      <span className="font-mono text-foreground">{askedNow[0]?.url}</span>:{" "}
                    </>
                  ) : null}
                  {sentence(askedNow[0]?.check.words ?? "")} Check it, or add the project anyway: the repository may not be made yet, or its server may be offline.
                </InlineAlert>
              ) : (
                <InlineAlert title={`Mend couldn't read ${askedNow.length} of those addresses.`} role="alert">
                  <ul className="grid gap-1">
                    {askedNow.map((item) => (
                      <li key={item.url}>
                        <span className="font-mono text-foreground">{item.url}</span>: {sentence(item.check.words ?? "")}
                      </li>
                    ))}
                  </ul>
                  <span className="mt-1 block">Check them, or add the project anyway: a repository may not be made yet, or its server may be offline.</span>
                </InlineAlert>
              )}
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
              {pending ? (askedNow === null ? "Looking at it…" : "Adding…") : askedNow === null ? "Add project" : "Add anyway"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
