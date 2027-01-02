import { InlineAlert } from "@mend/ui/components/banner";
import { Segmented } from "@mend/ui/components/segmented";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@mend/ui/components/ui/empty";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { FolderIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useState } from "react";

import { newOperation } from "#/api/client.ts";
import { createSession, sendPrompt } from "#/api/routes.ts";
import { type Choice, ModelPicker } from "#/components/model-picker.tsx";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { type Attempt, nextAttempt } from "#/lib/attempt.ts";
import { loadDraft, saveDraft } from "#/lib/drafts.ts";
import { rememberStarted } from "#/lib/started.ts";
import { failureOf, loginsQuery, projectsQuery } from "#/lib/queries.ts";
import { useWide } from "#/lib/wide.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

import { AGENT_NAMES, type Agent } from "./settings-logins.tsx";

/**
 * Home: the New session composer (DESIGN.md §3: on a desktop, home is just the composer; the inbox
 * is the sidebar). A project, an agent and the first prompt. The prompt stays in the composer until
 * the server has taken it: a failure keeps it, and Try again sends it under the same operation ids
 * (docs/blood-api.md), so the session and its first turn are made once; an edit gets new ones.
 */

/** What a refused start says. */
export const startWords = (f: Parameters<typeof failureWords>[0]): Words => {
  if (f.kind === "refused" && f.status === 400 && f.message !== "") return { title: "Mend didn't start the session.", detail: sentence(f.message) };
  if (f.kind === "refused" && f.status === 404) return { title: "Mend didn't start the session.", detail: "That project is gone, or no longer yours to see. Pick another." };
  return failureWords(f, "Starting the session");
};

/**
 * What a session just started is called on its page until the feed brings the name the server
 * gives it from this prompt (`api.name_from_prompt`, the one rule for every client): the prompt's
 * first line. The header's title cuts what doesn't fit.
 */
export const firstLine = (prompt: string): string => prompt.trim().split(/\r?\n/)[0]?.trim() ?? "";

export function HomePage({ person }: { readonly person: string }) {
  const navigate = useNavigate();
  const projects = useQuery(projectsQuery());
  const logins = useQuery(loginsQuery());
  const [project, setProject] = useState("");
  const [agent, setAgent] = useState<Agent>("codex");
  // The model and effort its turns run on, "" each for the agent's default; another agent's list
  // is its own, so a change of agent goes back to its defaults.
  const [choice, setChoice] = useState<Choice>({ model: "", effort: "" });
  const wide = useWide();
  const [text, setText] = useState(() => loadDraft(person));
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  useEffect(() => saveDraft(person, text), [person, text]);

  const list = projects.data?.projects ?? [];
  const chosen = project !== "" ? project : (list[0]?.id ?? "");
  const loginFor = logins.data?.logins.find((l) => l.agent === agent);
  const noLogin = logins.isSuccess && (loginFor === undefined || loginFor.state === "refused");

  const start = async () => {
    if (pending || text.trim() === "" || chosen === "") return;
    setPending(true);
    setFailure(null);
    // The same ids for every try of this start; what changed since gets new ones (attempt.ts).
    let a = nextAttempt(attempt, { project: chosen, agent, model: choice.model, effort: choice.effort, text }, newOperation);
    if (a.session === null) {
      // With no name: the server names it from its first prompt, as it does for the CLI's.
      const made = await createSession({ project_id: chosen, agent, model: choice.model, effort: choice.effort }, a.create);
      if (!made.ok) {
        setAttempt(a);
        setPending(false);
        setFailure(startWords(made.failure));
        return;
      }
      a = { ...a, session: made.data.id };
    }
    const sent = await sendPrompt(a.session ?? "", text, a.prompt);
    if (!sent.ok) {
      setAttempt(a);
      setPending(false);
      setFailure({ ...failureWords(sent.failure, "Sending the prompt"), title: "The session started, and the prompt wasn't sent yet." });
      return;
    }
    // Its page shows what was chosen at once, before the session list has it.
    rememberStarted(a.session ?? "", { title: firstLine(text), project: list.find((p) => p.id === chosen)?.name ?? "", agent });
    setText("");
    setAttempt(null);
    setPending(false);
    void navigate({ to: "/s/$id", params: { id: a.session ?? "" } });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void start();
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void start();
    }
  };

  return (
    <div className="mx-auto flex min-h-[70dvh] w-full max-w-conversation flex-col justify-center px-5 py-10">
      <h1 tabIndex={-1} data-page-title className="mb-6 text-2xl font-semibold tracking-tight text-foreground outline-none">
        New session
      </h1>
      {projects.isError && projects.data !== undefined ? <QueryStale failure={failureOf(projects.error)} what="your projects" retry={() => void projects.refetch()} retrying={projects.isFetching} /> : null}
      {projects.isPending ? (
        <QueryPending what="your projects" />
      ) : projects.data === undefined ? (
        <QueryError failure={failureOf(projects.error)} what="your projects" retry={() => void projects.refetch()} retrying={projects.isFetching} />
      ) : list.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <h2>No projects yet</h2>
            </EmptyTitle>
            <EmptyDescription>A session works in a project's repository. Add a project first.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Link to="/p" className={cn(buttonVariants(), "max-lg:h-11")}>
              Go to Projects
            </Link>
          </EmptyContent>
        </Empty>
      ) : (
        <form onSubmit={submit} aria-label="New session" className="rounded-xl border bg-background shadow-card">
          <div className="flex flex-wrap items-end gap-3 border-b p-3">
            <Field className="min-w-48 flex-1">
              <FieldLabel htmlFor="new-project">Project</FieldLabel>
              <NativeSelect id="new-project" value={chosen} onChange={(e) => setProject(e.target.value)} disabled={attempt?.session != null}>
                {list.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            {/* Each segment its own width, so both names have the same room (the kit's are equal halves). */}
            <Segmented
              aria-label="Agent"
              className="shrink-0 text-foreground-2 *:data-[slot=segmented-item]:flex-none"
              value={agent}
              disabled={attempt?.session != null}
              options={[
                { value: "codex", label: AGENT_NAMES.codex },
                { value: "claude", label: AGENT_NAMES.claude },
              ]}
              onValueChange={(a) => {
                setAgent(a);
                setChoice({ model: "", effort: "" });
              }}
            />
            {/* A row of its own, list or none, so the card keeps its shape when the list comes. */}
            <div className="-mx-1 -mt-1 flex min-w-0 basis-full items-center gap-0.5 text-foreground-2">
              <ModelPicker agent={agent} value={choice} onChange={setChoice} disabled={attempt?.session != null} size={wide ? "default" : "touch"} />
            </div>
          </div>
          <label htmlFor="new-prompt" className="sr-only">
            The first prompt
          </label>
          <Textarea
            id="new-prompt"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder="What should the agent do?"
            rows={5}
            className="resize-none rounded-none border-0 px-3 shadow-none focus-visible:ring-0"
          />
          {noLogin ? (
            <div className="px-3 pb-3">
              <InlineAlert tone="warning" title={`No ${AGENT_NAMES[agent]} login.`}>
                The session starts, and its first turn waits until you{" "}
                <Link to="/settings/logins" className="underline">
                  connect a login
                </Link>
                .
              </InlineAlert>
            </div>
          ) : null}
          {failure === null ? null : (
            <div className="px-3 pb-3">
              <InlineAlert title={failure.title} role="alert">
                {failure.detail} Your prompt is kept here.
              </InlineAlert>
            </div>
          )}
          <div className="flex items-center justify-between gap-3 border-t p-3">
            <p className="text-meta text-muted-foreground max-md:hidden">Ctrl or ⌘ and Enter to start</p>
            <Button type="submit" disabled={pending || text.trim() === ""} className="max-lg:h-11 max-md:w-full">
              {pending ? "Starting…" : failure !== null ? "Try again" : "Start session"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
