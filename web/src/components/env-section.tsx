import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { ProjectEnv } from "#/api/generated.ts";
import { getEnv, setEnv } from "#/api/routes.ts";
import { useFocusAfterChange } from "#/components/focus-back.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingSection } from "#/components/settings/settings-page.tsx";
import { type Answer, deliveryWords, reachWords, type EnvChange, type EnvEntry, envRefusal, expands, nameProblem, parseDotenv, planOf, secretWhy, settle, stopsReading, type Unread, valueProblem } from "#/lib/env.ts";
import { who } from "#/lib/people.ts";
import { failureOf, orgQuery, read } from "#/lib/queries.ts";
import { day } from "#/lib/time.ts";
import { sentence, type Words } from "#/lib/words.ts";

/**
 * A project's variables and secrets (docs/blood-project-env.md): what every session of it gets in
 * its workspace besides its code, from its next message. Variables are read back; a secret never
 * is, only who set it and when. Changes go together or not at all, at the revision read (`POST
 * /projects/{id}/env`); a `.env` file is read into a plan first, and nothing of it is left out
 * unless the person says so. A value typed is held by its form alone: never in the query cache,
 * the address or storage, and gone when the form closes.
 */

/** How a Direct secret reaches the workspace (docs/blood-project-env.md, "What the saves carry"). */
const DIRECT = "It's set in the environment of the agent and what it runs. The agent can read it, and what it writes is saved. No one reads it back, here or in mend: to change it, give its value again.";

/** Who may change them (`access.decide`, `ChangeEnv`). */
const WHO_CHANGES = "Only the project's creator, or an owner of the organization, changes them.";

/** What a move to the secrets does not undo: who could read the variable's value until then (`ReadEnv`). */
const WAS_READ = "Its value until now could be read by anyone who could see this project. If that matters, change it where it was issued, and save the new one.";

/** More entries than this, and a field finds a name among them. */
const FIND_FROM = 12;

const envQuery = (project: string) => queryOptions({ queryKey: ["env", project], queryFn: () => read(getEnv(project)), retry: false });

/** A variable made a secret in its form: its name and value, and the variable it replaces, if one is held. */
interface Carried {
  readonly name: string;
  readonly value: string;
  readonly from: string;
}

type Form = { readonly kind: "variable"; readonly was?: EnvEntry } | { readonly kind: "secret"; readonly was?: EnvEntry; readonly carried?: Carried } | { readonly kind: "import"; readonly file: string; readonly text: string } | null;

type Refusal = (Words & { readonly stale: boolean }) | null;

export function EnvSection({ project }: { readonly project: string }) {
  const env = useQuery(envQuery(project));
  const members = useQuery(orgQuery()).data?.members ?? [];
  const [form, setForm] = useState<Form>(null);
  const [saved, setSaved] = useState("");
  const [find, setFind] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const firstAction = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  // Where focus goes once a form closes: what opened it, else the first action; after a save, what it says.
  const opener = useRef<HTMLElement | null>(null);
  const focusDue = useRef<"status" | "opener" | null>(null);
  useEffect(() => {
    if (form !== null || focusDue.current === null) return;
    const to = focusDue.current === "status" ? status.current : opener.current?.isConnected === true ? opener.current : firstAction.current;
    to?.focus();
    focusDue.current = null;
  });
  const open = (f: Form) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSaved("");
    setForm(f);
  };
  const setBy = (e: EnvEntry): string => {
    const m = members.find((x) => x.person === e.set_by);
    const by = m === undefined ? "" : `by ${who(m)} `;
    return (e.set_at ?? "") === "" ? "" : `Set ${by}on ${day(e.set_at ?? "")}`;
  };
  const done = (words: string) => {
    focusDue.current = "status";
    setForm(null);
    setSaved(words);
  };
  const cancel = () => {
    focusDue.current = "opener";
    setForm(null);
  };
  const picked = async (files: FileList | null) => {
    const f = files?.[0];
    if (f === undefined) return;
    open({ kind: "import", file: f.name, text: await f.text() });
    if (fileInput.current !== null) fileInput.current.value = "";
  };
  const data = env.data;
  const may = data?.may_change === true;
  const keeps = data?.keeps_secrets === true;
  const total = (data?.variables ?? []).length + (data?.secrets ?? []).length;
  const shown = (e: EnvEntry) => find.trim() === "" || e.name.toLowerCase().includes(find.trim().toLowerCase());
  const actions = (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        <Button ref={firstAction} variant="outline" size="sm" className="max-lg:h-11" onClick={() => open({ kind: "variable" })}>
          Add a variable
        </Button>
        {keeps ? (
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => open({ kind: "secret" })}>
            Add a secret
          </Button>
        ) : null}
        <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => fileInput.current?.click()}>
          Import a .env file…
        </Button>
        <input ref={fileInput} type="file" accept=".env,text/plain,*" className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => void picked(e.target.files)} />
      </div>
      {keeps ? null : <p className="text-meta text-foreground-2">This server keeps no secrets: only variables can be set. Its operator starts it with --store-key-file to keep them.</p>}
    </div>
  );
  return (
    <SettingSection title="Variables and secrets" description="What every session of this project gets in its workspace, besides its code. A change applies from each session's next message.">
      {env.isPending ? (
        <QueryPending what="its variables and secrets" />
      ) : data === undefined ? (
        <QueryError failure={failureOf(env.error)} what="its variables and secrets" retry={() => void env.refetch()} retrying={env.isFetching} />
      ) : (
        <>
          {env.isError ? <QueryStale failure={failureOf(env.error)} what="its variables and secrets" retry={() => void env.refetch()} retrying={env.isFetching} /> : null}
          <div className="grid gap-3 border-b py-3.5 max-lg:px-4">
            {!may ? <p className="text-row text-foreground-2">{WHO_CHANGES}</p> : form === null ? actions : null}
            {saved === "" ? null : (
              <p ref={status} role="status" tabIndex={-1} className="text-meta text-foreground-2 outline-none">
                {saved}
              </p>
            )}
            {may && form?.kind === "variable" ? <VariableForm project={project} env={data} was={form.was} onDone={done} onCancel={cancel} onSecret={(carried) => setForm({ kind: "secret", carried })} /> : null}
            {may && form?.kind === "secret" ? <SecretForm project={project} env={data} was={form.was} carried={form.carried} onDone={done} onCancel={cancel} /> : null}
            {may && form?.kind === "import" ? <ImportPlan project={project} env={data} file={form.file} text={form.text} onDone={done} onCancel={cancel} /> : null}
          </div>
          {total > FIND_FROM ? (
            <div className="border-b py-3 max-lg:px-4">
              <label htmlFor="env-find" className="sr-only">
                Find a variable or secret
              </label>
              <Input id="env-find" type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder={`Find one of ${total} by name`} autoCapitalize="none" spellCheck={false} className="max-w-sm font-mono max-lg:h-11" />
            </div>
          ) : null}
          <Variables env={data} list={(data.variables ?? []).filter(shown)} finding={find.trim() !== ""} setBy={setBy} project={project} may={may} onEdit={(v) => open({ kind: "variable", was: v })} onDone={done} />
          <Secrets env={data} list={(data.secrets ?? []).filter(shown)} finding={find.trim() !== ""} setBy={setBy} project={project} may={may} keeps={keeps} reach={form?.kind === "secret" || form?.kind === "import" ? "" : (data.reach ?? "")} onReplace={(s) => open({ kind: "secret", was: s })} onDone={done} />
        </>
      )}
    </SettingSection>
  );
}

/** Sends `changes` at the revision read, under one operation id for the tries of one choice. */
const useSend = (project: string) => {
  const queryClient = useQueryClient();
  const op = useRef(newOperation());
  return async (env: ProjectEnv, changes: ReadonlyArray<EnvChange>): Promise<Refusal> => {
    const r = await setEnv(project, { changes, revision: env.revision }, op.current);
    if (r.ok) {
      queryClient.setQueryData(["env", project], r.data);
      op.current = newOperation();
      return null;
    }
    return envRefusal(r.failure);
  };
};

function Refused({ failure, onReread }: { readonly failure: Refusal; readonly onReread: () => void }) {
  if (failure === null) return null;
  return (
    <InlineAlert
      tone="info"
      title={failure.title}
      role="alert"
      actions={
        failure.stale ? (
          <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={onReread}>
            Read them again
          </Button>
        ) : undefined
      }
    >
      {failure.detail}
    </InlineAlert>
  );
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function VariableForm({ project, env, was, onDone, onCancel, onSecret }: { readonly project: string; readonly env: ProjectEnv; readonly was: EnvEntry | undefined; readonly onDone: (w: string) => void; readonly onCancel: () => void; readonly onSecret: (c: Carried) => void }) {
  const queryClient = useQueryClient();
  const send = useSend(project);
  const [name, setName] = useState(was?.name ?? "");
  const [value, setValue] = useState(was?.value ?? "");
  const [wrong, setWrong] = useState("");
  const [failure, setFailure] = useState<Refusal>(null);
  const [pending, setPending] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => first.current?.focus(), []);
  const n = name.trim();
  const secretish = secretWhy(n, value);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const why = nameProblem(n) || valueProblem(value) || ((env.secrets ?? []).some((s) => s.name === n) ? `${n} is a secret: remove it first, or replace it as a secret` : "");
    setWrong(sentence(why));
    if (why !== "") return first.current?.focus();
    setPending(true);
    // A rename is the old name removed and the new one set, together.
    const changes: EnvChange[] = [{ name: n, lane: "variable", value }];
    if (was !== undefined && was.name !== n) changes.unshift({ name: was.name, remove: true });
    const f = await send(env, changes);
    setPending(false);
    if (f === null) onDone(`${n} is saved. It applies from each session's next message.`);
    else setFailure(f);
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-3" aria-label={was === undefined ? "Add a variable" : `Change ${was.name}`} noValidate>
      <Field data-invalid={wrong === "" ? undefined : true}>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input ref={first} id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder="DATABASE_URL" autoCapitalize="none" spellCheck={false} aria-invalid={wrong === "" ? undefined : true} aria-describedby={wrong === "" ? undefined : `${id}-wrong`} className="font-mono max-lg:h-11" />
        {wrong === "" ? null : <FieldError id={`${id}-wrong`}>{wrong}</FieldError>}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-value`}>Value</FieldLabel>
        <Textarea id={`${id}-value`} value={value} onChange={(e) => setValue(e.target.value)} rows={2} spellCheck={false} aria-describedby={`${id}-value-hint${secretish === "" ? "" : ` ${id}-secretish`}`} className="font-mono" />
        <FieldDescription id={`${id}-value-hint`}>Everyone who sees the project reads it. For a key or a password, add a secret instead.{expands(value) ? " It's stored as it stands: nothing expands a $NAME in it." : ""}</FieldDescription>
      </Field>
      {secretish === "" ? null : (
        <div id={`${id}-secretish`} className="grid gap-2 rounded-lg border border-warning/40 px-3 py-2.5">
          <p className="text-row text-foreground">
            {sentence(secretish.replace(/^its /, `${n === "" ? "its" : `${n}'s`} `))} As a variable, everyone who sees the project reads it.
          </p>
          {env.keeps_secrets === true && was !== undefined ? <p className="text-meta text-foreground-2">{WAS_READ}</p> : null}
          {env.keeps_secrets === true ? (
            <div>
              <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={() => onSecret({ name: n, value, from: was?.name ?? "" })}>
                Make it a secret instead
              </Button>
            </div>
          ) : (
            <p className="text-meta text-foreground-2">This server keeps no secrets, so it can only be saved as a variable.</p>
          )}
        </div>
      )}
      <Refused failure={failure} onReread={() => void queryClient.invalidateQueries({ queryKey: ["env", project] }).then(() => setFailure(null))} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="max-lg:h-11" disabled={pending || failure?.stale === true}>
          {pending ? "Saving…" : "Save the variable"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function SecretForm({ project, env, was, carried, onDone, onCancel }: { readonly project: string; readonly env: ProjectEnv; readonly was: EnvEntry | undefined; readonly carried: Carried | undefined; readonly onDone: (w: string) => void; readonly onCancel: () => void }) {
  const queryClient = useQueryClient();
  const send = useSend(project);
  const [name, setName] = useState(was?.name ?? carried?.name ?? "");
  const [value, setValue] = useState(carried?.value ?? "");
  const [visible, setVisible] = useState(false);
  const [wrong, setWrong] = useState<{ readonly field: "name" | "value"; readonly words: string } | null>(null);
  const [failure, setFailure] = useState<Refusal>(null);
  const [pending, setPending] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  // A new secret starts at its name; a replaced one, or a variable made one, at its value.
  useEffect(() => (was === undefined && carried === undefined ? first.current : secret.current)?.focus(), [was, carried]);
  const from = carried?.from ?? "";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    const nameWhy = nameProblem(n) || (n !== from && (env.variables ?? []).some((v) => v.name === n) ? `${n} is a variable: remove it first, or change it as a variable` : "");
    const valueWhy = value === "" ? "the secret's value is needed: it's never read back, so it's given each time it's set" : valueProblem(value);
    if (nameWhy !== "" || valueWhy !== "") {
      setWrong(nameWhy !== "" ? { field: "name", words: sentence(nameWhy) } : { field: "value", words: sentence(valueWhy) });
      return (nameWhy !== "" ? first.current : secret.current)?.focus();
    }
    setWrong(null);
    setPending(true);
    // A variable made a secret: one change moves it, at one revision, never without either. Under
    // another name, the variable is removed in the same change.
    const moved = from !== "" && from === n;
    // No delivery: the server keeps how the secret is delivered now, so a Brokered one replaced
    // stays Brokered, where it goes; a name new to the secrets is Direct.
    const changes: EnvChange[] = [{ name: n, lane: "secret", value, ...(moved ? { move: true } : {}) }];
    if (from !== "" && !moved) changes.unshift({ name: from, remove: true });
    const f = await send(env, changes);
    setPending(false);
    if (f === null) onDone(was?.delivery === "brokered" && was.name === n ? `${n}'s new value is saved. It stays brokered, ${reachWords(was)}, and reaches running workspaces at once. It is never shown again.` : `${n} is saved as a secret. It applies from each session's next message, and is never shown again.`);
    else setFailure(f);
  };
  const label = was === undefined ? (carried === undefined ? "Add a secret" : `Save ${carried.name === "" ? "it" : carried.name} as a secret`) : `Replace ${was.name}`;
  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-3" aria-label={label} noValidate>
      <Field data-invalid={wrong?.field === "name" ? true : undefined}>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input ref={first} id={`${id}-name`} value={name} readOnly={was !== undefined} onChange={(e) => setName(e.target.value)} placeholder="STRIPE_SECRET_KEY" autoCapitalize="none" spellCheck={false} aria-invalid={wrong?.field === "name" ? true : undefined} aria-describedby={wrong?.field === "name" ? `${id}-wrong` : undefined} className="font-mono max-lg:h-11" />
        {wrong?.field === "name" ? <FieldError id={`${id}-wrong`}>{wrong.words}</FieldError> : null}
      </Field>
      <Field data-invalid={wrong?.field === "value" ? true : undefined}>
        <div className="flex items-center justify-between gap-2">
          <FieldLabel htmlFor={`${id}-value`}>{was === undefined ? "Value" : "Its new value"}</FieldLabel>
          <Button type="button" variant="ghost" size="sm" className="max-lg:h-11" aria-pressed={visible} aria-controls={`${id}-value`} onClick={() => setVisible(!visible)}>
            {visible ? "Hide" : "Show"}
          </Button>
        </div>
        <Textarea
          ref={secret}
          id={`${id}-value`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          rows={3}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          data-1p-ignore
          data-lpignore="true"
          data-hidden={visible ? undefined : true}
          aria-invalid={wrong?.field === "value" ? true : undefined}
          aria-describedby={`${id}-value-hint${wrong?.field === "value" ? ` ${id}-wrong-value` : ""}`}
          className="font-mono [&[data-hidden]]:[-webkit-text-security:disc]"
        />
        <FieldDescription id={`${id}-value-hint`}>{DIRECT}</FieldDescription>
        {wrong?.field === "value" ? <FieldError id={`${id}-wrong-value`}>{wrong.words}</FieldError> : null}
      </Field>
      {env.reach === undefined || env.reach === "" ? null : <p className="text-meta text-warning">{env.reach}</p>}
      <Refused failure={failure} onReread={() => void queryClient.invalidateQueries({ queryKey: ["env", project] }).then(() => setFailure(null))} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="max-lg:h-11" disabled={pending || failure?.stale === true}>
          {pending ? "Saving…" : was === undefined ? "Save the secret" : "Replace it"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * A question the import asks of one entry or line, and its answer: the choices while it has none,
 * each an outline button, since the plan's one filled button is its Save; then what it came to, in
 * the ordinary tone, with a way back. Focus stays with the question: on the way back once it is
 * answered, on its first choice once it is asked again.
 */
function Question({ label, why, choices, answered, note, back }: { readonly label: string; readonly why: string; readonly choices: ReadonlyArray<{ readonly words: string; readonly pick: () => void }>; readonly answered: string; readonly note: string; readonly back: { readonly words: string; readonly run: () => void } }) {
  const backRef = useRef<HTMLButtonElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);
  const due = useRef<"back" | "first" | null>(null);
  useEffect(() => {
    if (due.current === null) return;
    (due.current === "back" ? backRef.current : firstRef.current)?.focus();
    due.current = null;
  });
  if (answered !== "") {
    return (
      <div className="grid justify-items-start gap-1.5">
        <p className="text-meta text-foreground">{answered}</p>
        {note === "" ? null : <p className="text-meta text-foreground-2">{note}</p>}
        <Button
          ref={backRef}
          type="button"
          variant="outline"
          size="sm"
          className="max-lg:h-11"
          aria-label={`${back.words}: ${label}`}
          onClick={() => {
            due.current = "first";
            back.run();
          }}
        >
          {back.words}
        </Button>
      </div>
    );
  }
  return (
    <div className="grid gap-2">
      <p className="text-meta text-destructive">{why}</p>
      <div role="group" aria-label={label} className="flex flex-wrap gap-2">
        {choices.map((c, i) => (
          <Button
            key={c.words}
            ref={i === 0 ? firstRef : undefined}
            type="button"
            variant="outline"
            size="sm"
            className="max-lg:h-11"
            onClick={() => {
              due.current = "back";
              c.pick();
            }}
          >
            {c.words}
          </Button>
        ))}
      </div>
    </div>
  );
}

function ImportPlan({ project, env, file, text, onDone, onCancel }: { readonly project: string; readonly env: ProjectEnv; readonly file: string; readonly text: string; readonly onDone: (w: string) => void; readonly onCancel: () => void }) {
  const queryClient = useQueryClient();
  const send = useSend(project);
  const parsed = parseDotenv(text);
  const [lanes, setLanes] = useState<Record<string, "variable" | "secret">>({});
  const [answers, setAnswers] = useState<Record<string, Answer | undefined>>({});
  const [linesOut, setLinesOut] = useState<Record<number, boolean>>({});
  const [failure, setFailure] = useState<Refusal>(null);
  const [pending, setPending] = useState(false);
  const plan = planOf(parsed.entries, env, lanes);
  const settled = settle(plan, Object.fromEntries(Object.entries(answers).filter((x): x is [string, Answer] => x[1] !== undefined)), parsed.unread, linesOut);
  const keeps = env.keeps_secrets === true;
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useEffect(() => heading.current?.focus(), []);
  const answer = (name: string, a: Answer | undefined) => setAnswers({ ...answers, [name]: a });
  // Kept a variable: the plan stores it as one, and the answer stays to say so, with a way back.
  const keep = (name: string, yes: boolean) => {
    setLanes({ ...lanes, [name]: yes ? "variable" : undefined } as Record<string, "variable" | "secret">);
    answer(name, yes ? "keep" : undefined);
  };
  const saving = settled.changes.length;
  const store = async () => {
    setPending(true);
    const f = await send(env, settled.changes);
    setPending(false);
    if (f === null) onDone(`${count(saving, "entry", "entries")} of ${file} saved${settled.leftOut > 0 ? `, ${settled.leftOut} left out` : ""}. They apply from each session's next message.`);
    else setFailure(f);
  };
  const stop = parsed.unread.find(stopsReading);
  return (
    <section aria-labelledby={`${id}-plan`} className="grid gap-3 rounded-lg border px-3 py-3">
      <h3 ref={heading} id={`${id}-plan`} tabIndex={-1} className="font-semibold outline-none">
        What {file} gives
      </h3>
      <p className="text-meta text-foreground-2">
        {keeps ? "A name that looks like a secret's, or a value that is a URL with a password or a token in it, goes to the secrets; change any. " : ""}Nothing is saved until you save the whole file, and nothing is left out unless you say so.
      </p>
      {plan.length === 0 ? (
        <p className="text-row text-foreground-2">No entries in it.</p>
      ) : (
        <ul aria-label="Entries" className="grid">
          {plan.map((p) => {
            const given = answers[p.name];
            const kept = given === "keep" && p.lane === "variable";
            const a = kept ? "keep" : p.refused === "" ? undefined : given === "rename" && p.rename === "" ? undefined : given === "move" && !p.moves ? undefined : given === "keep" ? undefined : given;
            const out = a === "out";
            const as = a === "rename" ? p.rename : "";
            const choices = [
              ...(p.rename === "" ? [] : [{ words: `Save it as ${p.rename}`, pick: () => answer(p.name, "rename") }]),
              ...(p.moves ? [{ words: "Move it to the secrets", pick: () => answer(p.name, "move") }] : []),
              ...(p.keeps ? [{ words: "Keep it a variable", pick: () => keep(p.name, true) }] : []),
              { words: "Leave it out", pick: () => answer(p.name, "out") },
            ];
            const answered = a === "out" ? "Left out." : a === "rename" ? `Saved as ${p.rename}.` : a === "move" ? `Moves to the secrets, in place of the variable ${p.name}.` : a === "keep" ? "Stays a variable, as it is now: everyone who sees the project reads it." : "";
            // The way to start the app that the agents' own name's refusal gives, needed after too.
            const note = a === "rename" ? `Start your app with ${p.name}="$${p.rename}" in front of its command.` : a === "move" ? WAS_READ : "";
            return (
              <li key={p.name} className="grid gap-2 border-t py-2.5">
                <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                  <span className="min-w-40 flex-1">
                    <span className={`block font-mono text-row break-all ${out ? "text-foreground-2 line-through" : "text-foreground"}`}>{as === "" ? p.name : as}</span>
                    {as === "" ? null : <span className="block text-meta text-foreground-2"><span className="font-mono break-all">{p.name}</span> in the file</span>}
                    <span className="block text-meta text-foreground-2">
                      Line {p.line}
                      {p.lane === "variable" ? (p.value === "" ? " · empty" : ` · ${p.value.length > 60 ? `${p.value.slice(0, 60)}…` : p.value}`) : " · its value isn't shown"}
                      {p.lane === "variable" && expands(p.value) ? " · stored as it stands, not expanded" : ""}
                      {p.lane === "secret" && p.routed !== "" && lanes[p.name] === undefined ? ` · a secret: ${p.routed}` : ""}
                    </span>
                  </span>
                  <label className="sr-only" htmlFor={`${id}-${p.name}`}>
                    Where {p.name} goes
                  </label>
                  <NativeSelect id={`${id}-${p.name}`} value={p.lane} disabled={out} onChange={(e) => setLanes({ ...lanes, [p.name]: e.target.value === "secret" ? "secret" : "variable" })}>
                    <NativeSelectOption value="variable">Variable</NativeSelectOption>
                    <NativeSelectOption value="secret" disabled={!keeps}>
                      Secret
                    </NativeSelectOption>
                  </NativeSelect>
                </div>
                {p.refused === "" && !kept ? null : <Question label={`What to do with ${p.name}`} why={p.refused} choices={choices} answered={answered} note={note} back={{ words: out ? "Put it back" : "Change", run: () => (kept ? keep(p.name, false) : answer(p.name, undefined)) }} />}
              </li>
            );
          })}
        </ul>
      )}
      {parsed.unread.length === 0 ? null : <UnreadLines unread={parsed.unread} out={linesOut} onLeave={(line, v) => setLinesOut({ ...linesOut, [line]: v })} />}
      {env.reach === undefined || env.reach === "" || !plan.some((p) => p.lane === "secret") ? null : <p className="text-meta text-warning">{env.reach}</p>}
      <Refused failure={failure} onReread={() => void queryClient.invalidateQueries({ queryKey: ["env", project] }).then(() => setFailure(null))} />
      {stop !== undefined ? (
        <p className="text-meta text-destructive" role="status">
          Line {stop.line} opens a quote that never closes, so nothing after it was read: fix the file and choose it again.
        </p>
      ) : settled.unanswered > 0 ? (
        <p className="text-meta text-foreground" role="status">
          {count(settled.unanswered, "entry or line needs", "entries or lines need")} an answer: nothing is saved until each has one.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button className="max-lg:h-11" disabled={settled.stopped || settled.unanswered > 0 || saving === 0 || pending || failure?.stale === true} onClick={() => void store()}>
          {pending ? "Saving…" : `Save ${count(saving, "entry", "entries")}`}
        </Button>
        <Button variant="outline" className="max-lg:h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

function UnreadLines({ unread, out, onLeave }: { readonly unread: ReadonlyArray<Unread>; readonly out: Readonly<Record<number, boolean>>; readonly onLeave: (line: number, out: boolean) => void }) {
  return (
    <div className="grid gap-1">
      <p className="text-row font-medium text-foreground">Lines it can't read</p>
      <ul aria-label="Lines it can't read" className="grid">
        {unread.map((u) => (
          <li key={u.line} className="grid gap-2 border-t py-2.5">
            {stopsReading(u) ? (
              <p className="text-meta text-destructive">
                Line {u.line}: {u.why}.
              </p>
            ) : (
              <Question label={`What to do with line ${u.line}`} why={`Line ${u.line}: ${u.why}.`} choices={[{ words: "Leave it out", pick: () => onLeave(u.line, true) }]} answered={out[u.line] === true ? `Line ${u.line}: ${u.why}. Left out.` : ""} note="" back={{ words: "Put it back", run: () => onLeave(u.line, false) }} />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A variable's value, in full up to a few lines; a longer one folded, with a button to show it whole. */
function Value({ value }: { readonly value: string }) {
  const [whole, setWhole] = useState(false);
  const id = useId();
  if (value === "") return <span className="text-foreground-2">(empty)</span>;
  const long = value.length > 240 || value.split("\n").length > 3;
  return (
    <span className="grid justify-items-start gap-1">
      <span id={id} className={`font-mono break-all whitespace-pre-wrap text-foreground ${long && !whole ? "line-clamp-3" : ""}`}>
        {value}
      </span>
      {long ? (
        <Button variant="ghost" size="sm" className="-ml-2 max-lg:h-11" aria-expanded={whole} aria-controls={id} onClick={() => setWhole(!whole)}>
          {whole ? "Show less" : `Show all ${value.length.toLocaleString("en")} characters`}
        </Button>
      ) : null}
    </span>
  );
}

const noneFound = <p className="pt-1 text-row text-foreground-2">None by that name.</p>;

function Variables({ env, list, finding, setBy, project, may, onEdit, onDone }: { readonly env: ProjectEnv; readonly list: ReadonlyArray<EnvEntry>; readonly finding: boolean; readonly setBy: (e: EnvEntry) => string; readonly project: string; readonly may: boolean; readonly onEdit: (v: EnvEntry) => void; readonly onDone: (w: string) => void }) {
  return (
    <div className="grid border-b py-3.5 max-lg:px-4">
      <h3 className="text-row font-semibold text-foreground">
        Variables{(env.variables ?? []).length > 0 ? <span className="font-normal text-foreground-2"> · {(env.variables ?? []).length}</span> : null}
      </h3>
      {list.length === 0 ? (
        finding ? noneFound : <p className="pt-1 text-row text-foreground-2">None yet: ports, modes, switches and public addresses go here.</p>
      ) : (
        <ul aria-label="Variables" className="grid">
          {list.map((v) => (
            <EntryRow key={v.name} e={v} env={env} project={project} line={<Value value={v.value ?? ""} />} meta={setBy(v)} edit={may ? { label: "Change…", run: () => onEdit(v) } : null} may={may} onDone={onDone} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Secrets({ env, list, finding, setBy, project, may, keeps, reach, onReplace, onDone }: { readonly env: ProjectEnv; readonly list: ReadonlyArray<EnvEntry>; readonly finding: boolean; readonly setBy: (e: EnvEntry) => string; readonly project: string; readonly may: boolean; readonly keeps: boolean; readonly reach: string; readonly onReplace: (s: EnvEntry) => void; readonly onDone: (w: string) => void }) {
  return (
    <div className="grid border-b py-3.5 max-lg:px-4">
      <h3 className="text-row font-semibold text-foreground">
        Secrets{(env.secrets ?? []).length > 0 ? <span className="font-normal text-foreground-2"> · {(env.secrets ?? []).length}</span> : null}
      </h3>
      <p className="pt-0.5 text-meta text-foreground-2">No one reads a secret back, here or in mend. Whoever runs a session's machine can read what the session is given.</p>
      {reach === "" ? null : <p className="pt-1 text-meta text-warning">{reach}</p>}
      {list.length === 0 ? (
        finding ? noneFound : <p className="pt-1 text-row text-foreground-2">None yet{keeps ? ": keys, tokens and passwords go here." : "."}</p>
      ) : (
        <ul aria-label="Secrets" className="grid">
          {list.map((s) => (
            <EntryRow key={s.name} e={s} env={env} project={project} line={<span className="text-foreground-2">{deliveryWords(s)}</span>} meta={setBy(s)} edit={may && keeps ? { label: "Replace…", run: () => onReplace(s) } : null} may={may} onDone={onDone} />
          ))}
        </ul>
      )}
    </div>
  );
}

function EntryRow({ e, env, project, line, meta, edit, may, onDone }: { readonly e: EnvEntry; readonly env: ProjectEnv; readonly project: string; readonly line: ReactNode; readonly meta: string; readonly edit: { readonly label: string; readonly run: () => void } | null; readonly may: boolean; readonly onDone: (w: string) => void }) {
  const queryClient = useQueryClient();
  const send = useSend(project);
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<Refusal>(null);
  const [pending, setPending] = useState(false);
  const after = useFocusAfterChange<HTMLButtonElement>();
  const remove = async () => {
    setPending(true);
    const f = await send(env, [{ name: e.name, remove: true }]);
    if (f === null) after.made();
    else setFailure(f);
    setPending(false);
    setAsking(false);
    if (f === null) onDone(`${e.name} is removed. Sessions stop getting it from their next message.`);
  };
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-1 border-t py-2.5 first:border-t-0">
      <span className="grid min-w-48 flex-1 gap-0.5">
        <span className="font-mono text-row font-medium break-all text-foreground">{e.name}</span>
        <span className="text-meta">{line}</span>
        {meta === "" ? null : <span className="text-meta text-foreground-2">{meta}</span>}
        {failure === null ? null : <Refused failure={failure} onReread={() => void queryClient.invalidateQueries({ queryKey: ["env", project] }).then(() => setFailure(null))} />}
      </span>
      {may ? (
        <span className="flex gap-2">
          {edit === null ? null : (
            <Button variant="outline" size="sm" className="max-lg:h-11" onClick={edit.run} aria-label={`${edit.label.replace("…", "")} ${e.name}…`}>
              {edit.label}
            </Button>
          )}
          <Button
            ref={after.ref}
            variant="outline"
            size="sm"
            className="max-lg:h-11"
            onClick={() => {
              after.arm();
              setAsking(true);
            }}
            aria-label={`Remove ${e.name}…`}
          >
            Remove…
          </Button>
        </span>
      ) : null}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {e.name}?</AlertDialogTitle>
            <AlertDialogDescription>Sessions of the project stop getting it from their next message. A turn running now keeps what it started with.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="max-lg:h-11" disabled={pending} onClick={() => void remove()}>
              {pending ? "Removing…" : `Remove ${e.name}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}
