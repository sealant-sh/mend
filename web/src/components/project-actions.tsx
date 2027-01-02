import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { Switch } from "@mend/ui/components/ui/switch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";

import type { AddressAnswer, Project, ProjectDeletion } from "#/api/generated.ts";
import { changeAddress, deleteProject, getDeletion, renameProject } from "#/api/routes.ts";
import { useFocusBack } from "#/components/focus-back.ts";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { repoLabels } from "#/lib/address.ts";
import { hostLimits } from "#/lib/network.ts";
import { who } from "#/lib/people.ts";
import { addressRefusal, busyWords, deletedWords, deleteWords, deletionRefusal, goesWith, listed, lostWords, moreWords, NOT_TOUCHED, othersWords, renameRefusal } from "#/lib/project-actions.ts";
import { orgQuery } from "#/lib/queries.ts";
import { failureWords, type Words } from "#/lib/words.ts";

/**
 * A project's name, its repositories' addresses, and its deletion, on its page
 * (docs/blood-projects.md). Each control is offered only to one the server says may use it
 * (`may_rename`, `may_change_address`, `may_delete`), and each change is decided again there.
 */

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** What the projects page says once, after a project was deleted from its own page. */
    readonly deleted?: string;
  }
}

/** The project's name, renamed in place. */
export function NameRow({ p }: { readonly p: Project }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(p.name);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const [said, setSaid] = useState("");
  const back = useFocusBack<HTMLButtonElement>();
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);
  const close = () => {
    back.back();
    setEditing(false);
    setFailure(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (n === "") return setFailure({ title: "A name is needed.", detail: "Its name is as it was." });
    if (n === p.name) return close();
    setPending(true);
    const r = await renameProject(p.id, n);
    setPending(false);
    if (!r.ok) return setFailure(renameRefusal(r.failure));
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
    setSaid(`Renamed to ${n}.`);
    close();
  };
  if (!editing) {
    return (
      <SettingRow
        label="Name"
        description={
          <>
            <span className="text-foreground">{p.name}</span>
            {said === "" ? null : (
              <span role="status" className="block text-muted-foreground">
                {said}
              </span>
            )}
          </>
        }
        control={
          p.may_rename === true ? (
            <Button
              ref={back.ref}
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              onClick={() => {
                setName(p.name);
                setSaid("");
                setEditing(true);
              }}
            >
              Rename…
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <form onSubmit={(e) => void submit(e)} aria-label="Rename the project" noValidate className="grid gap-3 border-b py-3.5 max-lg:px-4">
      <Field>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input ref={field} id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" className="max-w-md max-lg:h-11" />
        <FieldDescription>Its sessions and everyone who sees it see the new name. Its repositories and saves don't change.</FieldDescription>
      </Field>
      {failure === null ? null : (
        <InlineAlert title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="max-lg:h-11" disabled={pending}>
          {pending ? "Saving…" : "Save the name"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** One repository of the project, given a new address in place. */
function RepositoryRow({ p, url, label, n, owner, onNetwork }: { readonly p: Project; readonly url: string; readonly label: string; readonly n: number; readonly owner: boolean; readonly onNetwork: () => void }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [next, setNext] = useState("");
  const [failure, setFailure] = useState<(Words & { readonly login: boolean }) | null>(null);
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<{ readonly url: string; readonly a: AddressAnswer } | null>(null);
  const back = useFocusBack<HTMLButtonElement>();
  const said = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);
  useEffect(() => {
    if (answer !== null) said.current?.focus();
  }, [answer]);
  const close = () => {
    back.back();
    setEditing(false);
    setFailure(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const u = next.trim();
    if (u === "") return setFailure({ title: "An address is needed.", detail: "Give it as https://host/path.", login: false });
    setPending(true);
    const r = await changeAddress(p.id, n, u);
    setPending(false);
    if (!r.ok) return setFailure(addressRefusal(r.failure, u));
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
    setEditing(false);
    setFailure(null);
    setAnswer({ url: u, a: r.data });
  };
  const rules = answer?.a.rules ?? [];
  return (
    <>
      {editing ? (
        <form onSubmit={(e) => void submit(e)} aria-label={`A new address for ${url}`} noValidate className="grid gap-3 border-b py-3.5 max-lg:px-4">
          <p className="text-row text-muted-foreground">
            Now at <span className="font-mono break-all text-foreground">{url}</span>
          </p>
          <Field>
            <FieldLabel htmlFor={`${id}-url`}>New address</FieldLabel>
            <Input ref={field} id={`${id}-url`} value={next} onChange={(e) => setNext(e.target.value)} placeholder="https://github.com/acme/app.git" autoCapitalize="none" autoComplete="off" spellCheck={false} className="font-mono max-lg:h-11" />
            <FieldDescription>It must share this repository's history: the same repository moved or renamed. Each session's workspace follows it, and each person is asked again whether their Git login may be used for it.</FieldDescription>
          </Field>
          {failure === null ? null : (
            <InlineAlert title={failure.title} role="alert">
              {failure.detail}
              {failure.login ? (
                <>
                  {" "}
                  <Link to="/settings/logins" className="font-medium underline underline-offset-2">
                    Connect a Git login in Settings
                  </Link>
                </>
              ) : null}
            </InlineAlert>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="max-lg:h-11" disabled={pending}>
              {pending ? "Checking its history…" : "Change the address"}
            </Button>
            <Button type="button" variant="outline" className="max-lg:h-11" onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <SettingRow
          label={label}
          description={<span className="font-mono break-all text-foreground">{url}</span>}
          control={
            p.may_change_address === true ? (
              <Button
                ref={back.ref}
                variant="outline"
                size="sm"
                className="max-lg:h-11"
                aria-label={`Change address of ${url}…`}
                onClick={() => {
                  setNext("");
                  setAnswer(null);
                  setEditing(true);
                }}
              >
                Change address…
              </Button>
            ) : undefined
          }
        />
      )}
      {answer === null ? null : (
        <div ref={said} tabIndex={-1} role="status" className="grid gap-2 border-b py-3.5 outline-none max-lg:px-4">
          <p className="text-row text-foreground">{answer.a.result === "unchanged" ? "That is its address already: nothing changed." : "Its address is changed. Each session's workspace follows it from its next message."}</p>
          {rules.length === 0 ? null : (
            <>
              <p className="text-meta text-muted-foreground">These rules of the network policy open the repository, which its workspaces now reach without them. Remove any no one needs:</p>
              <ul aria-label="Rules that open the repository" className="grid gap-1">
                {rules.map((h, i) => (
                  <li key={`${h.host}-${i}`} className="text-row">
                    <span className="font-mono">{h.host}</span> <span className="text-muted-foreground">· {hostLimits(h)}</span>
                  </li>
                ))}
              </ul>
              {owner ? (
                <div>
                  <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onNetwork}>
                    Remove them under Network…
                  </Button>
                </div>
              ) : (
                <p className="text-meta text-muted-foreground">An owner of the organization can remove them under Network.</p>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

/** The project's repositories, each with its address; `onNetwork` opens the network policy's change, for `owner`. */
export function RepositoryRows({ p, owner, onNetwork }: { readonly p: Project; readonly owner: boolean; readonly onNetwork: () => void }) {
  const labels = p.repositories.length > 1 ? repoLabels(p.repositories) : null;
  return (
    <>
      {/* By its place, never its address: a new address is the same row, and its answer stays with it. */}
      {p.repositories.map((r, i) => (
        // oxlint-disable-next-line react/no-array-index-key
        <RepositoryRow key={i} p={p} url={r} label={labels === null ? "Repository" : (labels[i] ?? "Repository")} n={i + 1} owner={owner} onNetwork={onNetwork} />
      ))}
    </>
  );
}

/** The last section of a project's page: deleting it, for one who may. */
export function DeleteSection({ p }: { readonly p: Project }) {
  const [asking, setAsking] = useState(false);
  if (p.may_delete !== true) return null;
  return (
    <SettingSection title="Delete this project">
      <div className="flex items-start gap-8 border-b py-3.5 max-lg:flex-col max-lg:gap-3 max-lg:px-4">
        <p className="flex-1 text-row text-muted-foreground">It goes with its variables and secrets, and every session in it, for everyone. This can't be undone. {NOT_TOUCHED}</p>
        <Button variant="outline" size="sm" className="text-destructive max-lg:h-11" onClick={() => setAsking(true)}>
          Delete project…
        </Button>
      </div>
      {asking ? <DeleteDialog p={p} onClose={() => setAsking(false)} /> : null}
    </SettingSection>
  );
}

type Preview = { readonly state: "reading" } | { readonly state: "failed"; readonly words: Words } | { readonly state: "ready"; readonly d: ProjectDeletion };

function DeleteDialog({ p, onClose }: { readonly p: Project; readonly onClose: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const members = useQuery(orgQuery()).data?.members ?? [];
  const [preview, setPreview] = useState<Preview>({ state: "reading" });
  const [typed, setTyped] = useState("");
  const [discard, setDiscard] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  // Once deleted, the page it opened from is gone: focus goes where the person lands, not back.
  const deleted = useRef(false);
  const id = useId();
  // Read as it opens; again only when asked, or when the server says it changed.
  const read = useCallback(async () => {
    setPreview({ state: "reading" });
    const r = await getDeletion(p.id);
    setPreview(r.ok ? { state: "ready", d: r.data } : { state: "failed", words: failureWords(r.failure, "Reading what would go") });
  }, [p.id]);
  useEffect(() => {
    void read();
  }, [read]);
  const d = preview.state === "ready" ? preview.d : null;
  const name = d?.name === undefined || d.name === "" ? p.name : d.name;
  const unsaved = d?.unsaved ?? [];
  const busy = d?.busy ?? "";
  const sessions = d?.sessions ?? 0;
  const ready = d !== null && busy === "" && typed === name && (unsaved.length === 0 || discard) && !pending;
  const remove = async () => {
    if (d === null) return;
    setPending(true);
    setFailure(null);
    const r = await deleteProject(p.id, d.code, discard);
    setPending(false);
    if (!r.ok) {
      const f = deletionRefusal(r.failure);
      setFailure(f);
      if (f.changed) {
        setDiscard(false);
        await read();
      }
      return;
    }
    deleted.current = true;
    // Nothing shows it after: dropped from what the console holds before the page moves.
    queryClient.setQueryData<{ projects: ReadonlyArray<Project> }>(["projects"], (old) => (old === undefined ? old : { ...old, projects: old.projects.filter((x) => x.id !== p.id) }));
    queryClient.removeQueries({ queryKey: ["env", p.id] });
    queryClient.removeQueries({ queryKey: ["network", p.id] });
    void queryClient.invalidateQueries();
    void navigate({ to: "/p", state: { deleted: deletedWords(name, r.data.sessions) } });
  };
  const { shown, more, hidden } = listed(d?.each ?? []);
  const blocked = busyWords(busy, d?.each ?? []);
  return (
    <AlertDialog open onOpenChange={(o) => (o ? undefined : onClose())}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto" finalFocus={() => !deleted.current}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            {d === null ? "It goes with its variables and secrets, and every session in it." : goesWith(sessions)} This can't be undone. {NOT_TOUCHED}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {preview.state === "reading" ? (
          <p role="status" className="text-row text-muted-foreground">
            Reading what would go…
          </p>
        ) : preview.state === "failed" ? (
          <InlineAlert title={preview.words.title} role="alert">
            {preview.words.detail}
          </InlineAlert>
        ) : (
          <div className="grid gap-3">
            {busy === "" ? null : (
              <InlineAlert title="It can't be deleted now." role="alert">
                {blocked.session === null ? (
                  blocked.why
                ) : (
                  <>
                    <Link to="/s/$id" params={{ id: blocked.session.session }} className="font-medium underline underline-offset-2">
                      {blocked.session.label}
                    </Link>
                    : {blocked.why}
                  </>
                )}
              </InlineAlert>
            )}
            {shown.length === 0 ? null : (
              // Its own scroll, so the name to type and the button stay in reach on a phone. The box
              // takes focus, so a keyboard scrolls it too (WCAG 2.1.1; axe's scrollable-region-focusable).
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              <div role="group" aria-label="The sessions, which scroll" tabIndex={0} className="max-h-[32dvh] overflow-y-auto rounded-md pr-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 lg:max-h-[40dvh]">
              <ul aria-label="Sessions that go with it" className="grid gap-2">
                {shown.map((e) => (
                  <li key={e.session} className="grid gap-0.5">
                    <span className="text-row font-medium text-foreground">{e.label}</span>
                    {e.unlanded === true ? <span className="text-meta font-medium text-warning">Has changes never pushed</span> : null}
                    <span className="text-meta text-muted-foreground">{lostWords(e)}</span>
                  </li>
                ))}
              </ul>
              </div>
            )}
            {more === 0 ? null : <p className="text-row text-foreground">{moreWords(hidden)}</p>}
            {(d?.others ?? []).map((o) => {
              const m = members.find((x) => x.person === o.person);
              return (
                <p key={o.person} className="text-row text-foreground">
                  {othersWords(m === undefined ? o.name : who(m), o.sessions)}
                </p>
              );
            })}
            {unsaved.length === 0 ? null : (
              <div className="grid gap-2 rounded-lg border border-warning/40 px-3 py-2.5">
                <p className="text-row font-medium text-foreground">Not saved yet, and lost unless its session is stopped first:</p>
                <ul className="grid gap-1 text-meta text-muted-foreground">
                  {unsaved.map((u) => (
                    <li key={u}>{u}</li>
                  ))}
                </ul>
                <div className="flex items-center gap-2 max-lg:min-h-11">
                  <Switch id={`${id}-discard`} checked={discard} onCheckedChange={(v) => setDiscard(v)} />
                  <label htmlFor={`${id}-discard`} className="text-row text-foreground">
                    Delete that work too
                  </label>
                </div>
              </div>
            )}
            {busy === "" ? (
              <Field>
                <FieldLabel htmlFor={`${id}-confirm`}>Type {name} to delete it</FieldLabel>
                <Input id={`${id}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className="max-lg:h-11" />
              </Field>
            ) : null}
          </div>
        )}
        {failure === null ? null : (
          <InlineAlert title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )}
        <AlertDialogFooter>
          {busy !== "" || preview.state === "failed" ? (
            <>
              <AlertDialogCancel>Close</AlertDialogCancel>
              <Button variant="outline" className="max-lg:h-11" onClick={() => void read()}>
                Check again
              </Button>
            </>
          ) : (
            <>
              <AlertDialogCancel>Keep it</AlertDialogCancel>
              <Button variant="destructive" className="max-lg:h-11" disabled={!ready} onClick={() => void remove()}>
                {pending ? "Deleting…" : deleteWords(name, sessions)}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
