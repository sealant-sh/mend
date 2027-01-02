import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { CopyField } from "@mend/ui/components/copy-field";
import { Button } from "@mend/ui/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@mend/ui/components/ui/empty";
import { Field, FieldDescription, FieldError, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { ServerIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";

import type { Me, MachineChanged } from "#/api/generated.ts";
import { changeMachine, listMachines, removeMachine, serverReports } from "#/api/routes.ts";
import { useFocusAfterChange } from "#/components/focus-back.ts";
import { QueryError, QueryPending } from "#/components/route-screens.tsx";
import { changeRefusal, elsewhereFor, facts, isIn, type Machine, ordered, standbysMoving, stateSentence, whoseWords } from "#/lib/machines.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { memberLine } from "#/lib/reports.ts";
import { sentence, type Words } from "#/lib/words.ts";

/**
 * Machines: what runs the person's sessions (docs/blood-machines.md). Machines that can't take
 * work come first, each with why in its first sentence; then the rest. With none, the page is the
 * way in: what a machine is for, the one command to run on it, and what happens after. The list is
 * read again every 30 s while it is shown, and each age counts on from its read.
 */

const READ_MS = 30_000;
/** Read again this soon while standbys are warming or turning off so counts settle live. */
const WARMING_MS = 5_000;
/**
 * Read again this soon while a machine is being removed with nothing on it: the server's next pass
 * (each second) cuts it off, so the page shows it gone, not "Being removed" for half a minute.
 */
const GOING_MS = 2_000;

const machinesQuery = () =>
  queryOptions({
    queryKey: ["machines"],
    queryFn: () => read(listMachines()),
    retry: false,
    refetchInterval: (q) => {
      const list = q.state.data?.machines ?? [];
      if (list.some((m) => isIn(m, "removing") && (m.sessions ?? 0) === 0)) return GOING_MS;
      if (list.some(standbysMoving)) return WARMING_MS;
      return READ_MS;
    },
  });

function PageHeader({ action }: { readonly action?: ReactNode }) {
  return (
    <header className="flex h-header shrink-0 items-center justify-between gap-4 border-b px-4 lg:px-6">
      <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
        Machines
      </h1>
      {action}
    </header>
  );
}

const reportsViewQuery = () => queryOptions({ queryKey: ["server", "error-reporting"], queryFn: () => read(serverReports()), retry: false });

/**
 * Whether this server sends its error reports, and to whom, for the person whose machine it may
 * be: with reports on, how to keep their own machine from sending any. Nothing while unread.
 */
function ReportsLine() {
  const reports = useQuery(reportsViewQuery());
  if (reports.data === undefined) return null;
  const w = memberLine(reports.data.to);
  return (
    <div className="grid gap-2" role="group" aria-label="Error reports">
      <p className="text-meta text-muted-foreground">
        {w.title}
        {w.detail === "" ? null : ` ${w.detail}`}
      </p>
      {w.command === "" ? null : <CopyField value={w.command} label="Copy command" className="w-full max-w-xl" />}
    </div>
  );
}

/** Whether this page's address is this computer's own: other machines can't reach it there. */
const loopback = (host: string): boolean => host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host);

/** The one command that adds a machine, what a machine needs, and what happens after it. */
function AddMachine() {
  const server = window.location.origin;
  const local = loopback(window.location.hostname);
  return (
    <div className="grid gap-2 text-left">
      <p className="text-row text-foreground-2">A machine is a Linux computer with Docker, or KVM for microVMs, and Mend installed: its mend command pairs it. macOS machines come later.</p>
      {local ? (
        <InlineAlert tone="info" title="This server answers on its own computer only.">
          It listens on {window.location.host}, so another computer can't reach it, and a machine reaches its server over HTTPS. Put a reverse proxy with TLS in front of it (docs/blood-machines.md says what it must pass through), open this console at that address, and the command here names it. A machine on this same computer can pair now.
        </InlineAlert>
      ) : null}
      <p className="text-row text-foreground">{local ? "On this computer, run:" : "On the machine, run:"}</p>
      {/* A long server name scrolls sideways: the box takes focus, so a keyboard scrolls it too. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <pre className="overflow-x-auto rounded-lg border bg-muted px-3 py-2 font-mono text-meta text-foreground" tabIndex={0} aria-label="The command to run on the machine">
        mend node pair {server}
      </pre>
      <p className="text-row text-foreground-2">It shows a code and a link. Open the link here, signed in, and approve the code. The machine then shows on this page and takes your sessions; one person's sessions never go to another's machine.</p>
      <ReportsLine />
    </div>
  );
}

export function MachinesPage({ me }: { readonly me: Me }) {
  const machines = useQuery(machinesQuery());
  const [adding, setAdding] = useState(false);
  // The page's own clock, so an age counts on between reads.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(tick);
  }, []);
  const list = machines.data?.machines ?? [];
  const readAt = machines.dataUpdatedAt;
  const sinceRead = Math.max(0, Math.round((Math.max(now, readAt) - readAt) / 1000));
  // A machine that leaves the list (removed once nothing of it was left, at once when it held
  // nothing, or forgotten here) is said on the page, as its own item is gone with it; focus it held
  // goes to the page, as after Forget.
  const [gone, setGone] = useState("");
  const forgotten = useRef(new Set<string>());
  const known = useRef<ReadonlyMap<string, Machine>>(new Map());
  const data = machines.data;
  useEffect(() => {
    if (data === undefined) return;
    const listed = new Map(data.machines.map((m) => [m.id, m]));
    const left = [...known.current.values()].filter((m) => !listed.has(m.id));
    known.current = listed;
    if (left.length === 0) return;
    setGone(left.map((m) => (forgotten.current.has(m.id) ? `${m.name} was forgotten.` : `${m.name} was removed.`)).join(" "));
    const at = document.activeElement;
    if (at !== null && at !== document.body) return;
    const main = document.querySelector<HTMLElement>("main");
    if (main === null) return;
    if (!main.hasAttribute("tabindex")) main.tabIndex = -1;
    main.focus();
  }, [data]);
  const add = (
    <Button className="max-lg:h-11" onClick={() => setAdding(!adding)} aria-expanded={adding}>
      Add a machine
    </Button>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <PageHeader action={list.length === 0 ? undefined : add} />
      <div className="mx-auto grid w-full max-w-settings flex-1 content-start gap-4 px-4 pt-6 pb-16 lg:px-8">
        <p role="status" className="text-row text-foreground-2 empty:hidden">
          {gone}
        </p>
        {machines.isPending ? (
          <QueryPending what="your machines" />
        ) : machines.isError && machines.data === undefined ? (
          <QueryError failure={failureOf(machines.error)} what="your machines" retry={() => void machines.refetch()} retrying={machines.isFetching} />
        ) : list.length === 0 ? (
          <Empty className="mt-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ServerIcon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>
                <h2>No machines yet</h2>
              </EmptyTitle>
              <EmptyDescription>A machine runs your sessions: their workspace, the agent, and the commands it runs.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="max-w-lg">
              <AddMachine />
            </EmptyContent>
          </Empty>
        ) : (
          <>
            {adding ? (
              <section aria-label="Add a machine" className="rounded-xl border px-4 py-3">
                <AddMachine />
              </section>
            ) : null}
            {machines.isError ? <p className="text-meta text-warning">The machines couldn't be read just now; what shows is from the last read.</p> : null}
            <ul className="grid gap-3">
              {ordered(list).map((m) => (
                <MachineItem key={m.id} m={m} me={me} seen={{ sinceRead, elsewhere: elsewhereFor(list, m), server: machines.data?.server_version ?? "" }} onForgotten={() => forgotten.current.add(m.id)} />
              ))}
            </ul>
            {adding ? null : <ReportsLine />}
          </>
        )}
      </div>
    </div>
  );
}

/** Whether the person may manage machine `m`: their own (`limited` marks another's), or the organization's when they own it. */
const mayManage = (m: Machine, me: Me): boolean => m.limited !== true && (m.whose === "organization" ? me.role === "owner" : true);

function MachineItem({ m, me, seen, onForgotten }: { readonly m: Machine; readonly me: Me; readonly seen: { readonly sinceRead: number; readonly elsewhere: boolean; readonly server: string }; readonly onForgotten: () => void }) {
  const queryClient = useQueryClient();
  const [said, setSaid] = useState("");
  const [failure, setFailure] = useState<Words | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [limiting, setLimiting] = useState(false);
  const [standbys, setStandbys] = useState(false);
  const head = stateSentence(m, seen);
  const manage = mayManage(m, me);
  const id = useId();

  // Read again before it settles, so focus knows what the change left (`useFocusAfterChange`).
  const done = async (r: MachineChanged) => {
    setFailure(null);
    setSaid(sentence(r.said));
    await queryClient.invalidateQueries({ queryKey: ["machines"] });
  };
  const change = async (draft: Parameters<typeof changeMachine>[1]) => {
    const r = await changeMachine(m.id, draft);
    if (r.ok) await done(r.data);
    else setFailure(changeRefusal(r.failure));
    return r.ok;
  };
  // Undrain is one press, and Drain takes its place: focus goes to what is there after.
  const undrain = useFocusAfterChange<HTMLButtonElement>();

  return (
    <li className="grid gap-2 rounded-xl border px-4 py-3" aria-labelledby={`${id}-name`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id={`${id}-name`} className="text-row font-semibold text-foreground">
          {m.name}
        </h2>
        <span className="text-meta text-foreground-2">{whoseWords(m)}</span>
      </div>
      <p className={head.trouble ? "text-row text-warning" : "text-row text-foreground"}>{head.words}</p>
      <ul className="grid gap-0.5 text-meta text-foreground-2">
        {facts(m, seen).map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      {/* The workspace image's state (preparing, ready, failed) goes here once the server says it. */}
      {m.limited ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-meta text-foreground-2">
            {m.owner}'s own machine. Only {m.owner} manages it; you may remove it.
          </p>
          <RemoveControl m={m} elsewhere={seen.elsewhere} onDone={done} onFailure={setFailure} />
        </div>
      ) : manage ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => setRenaming(!renaming)} aria-expanded={renaming}>
              Rename…
            </Button>
            {isIn(m, "drained") ? (
              <Button
                ref={undrain.ref}
                variant="outline"
                size="sm"
                className="max-lg:h-11"
                aria-describedby={`${id}-undrain`}
                onClick={() => {
                  undrain.arm();
                  void change({ action: "undrain" }).then((ok) => (ok ? undrain.place() : undefined));
                }}
              >
                Undrain
              </Button>
            ) : !isIn(m, "removing") ? (
              <DrainControl m={m} describedBy={`${id}-drain`} onDrain={() => change({ action: "drain" })} />
            ) : null}
            <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => setLimiting(!limiting)} aria-expanded={limiting}>
              Sessions at once…
            </Button>
            {!isIn(m, "removing") ? (
              <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => setStandbys(!standbys)} aria-expanded={standbys}>
                Standbys…
              </Button>
            ) : null}
            <RemoveControl m={m} elsewhere={seen.elsewhere} onDone={done} onFailure={setFailure} />
            {isIn(m, "away") || isIn(m, "never") ? <ForgetControl m={m} onDone={done} onForgotten={onForgotten} /> : null}
          </div>
          {isIn(m, "drained") ? (
            <p id={`${id}-undrain`} className="text-meta text-foreground-2">
              Undrain: it takes sessions again.
            </p>
          ) : !isIn(m, "removing") ? (
            <p id={`${id}-drain`} className="text-meta text-foreground-2">
              Drain: it takes nothing new; each session on it is saved and stopped, and goes on {seen.elsewhere ? "on another machine" : "when a machine may take it"} at its next prompt.
            </p>
          ) : null}
          {renaming ? <RenameForm m={m} onSave={async (name) => (await change({ action: "rename", name })) && setRenaming(false)} /> : null}
          {limiting ? <LimitForm m={m} onSave={async (sessions) => (await change({ action: "limit", sessions, memory_mib: -1, disk_mib: -1, standbys: -1 })) && setLimiting(false)} /> : null}
          {standbys && !isIn(m, "removing") ? <StandbysForm m={m} onSave={async (count) => (await change({ action: "limit", sessions: -1, memory_mib: -1, disk_mib: -1, standbys: count })) && setStandbys(false)} /> : null}
        </div>
      ) : null}
      <p role="status" className="text-meta text-foreground-2">
        {said}
      </p>
      {failure === null ? null : (
        <InlineAlert tone="info" title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
    </li>
  );
}

function RenameForm({ m, onSave }: { readonly m: Machine; readonly onSave: (name: string) => Promise<unknown> }) {
  const [name, setName] = useState(m.name);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave(name.trim());
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2" aria-label={`Rename ${m.name}`}>
      <Field className="max-w-64">
        <FieldLabel htmlFor={id}>Name</FieldLabel>
        <Input id={id} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} autoComplete="off" className="max-lg:h-11" />
      </Field>
      <Button type="submit" size="sm" className="max-lg:h-11">
        Save
      </Button>
    </form>
  );
}

function LimitForm({ m, onSave }: { readonly m: Machine; readonly onSave: (sessions: number) => Promise<unknown> }) {
  const [n, setN] = useState(String((m.max_sessions ?? 0) > 0 ? m.max_sessions : ""));
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = n.trim() === "" ? 0 : Number(n);
    if (Number.isInteger(v) && v >= 0 && v <= 256) void onSave(v);
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2" aria-label={`How many sessions ${m.name} runs at once`}>
      <Field className="max-w-48">
        <FieldLabel htmlFor={id}>Sessions it runs at once</FieldLabel>
        <Input id={id} type="number" inputMode="numeric" min={0} max={256} value={n} onChange={(e) => setN(e.target.value)} aria-describedby={`${id}-hint`} className="max-lg:h-11" />
        <FieldDescription id={`${id}-hint`}>Empty for as many as it can: {(m.slots ?? 0) > 0 ? `${m.slots} on this machine` : "as the machine says"}. A session already there stays.</FieldDescription>
      </Field>
      <Button type="submit" size="sm" className="max-lg:h-11">
        Save
      </Button>
    </form>
  );
}

const MAX_STANDBYS = 16;

function StandbysForm({ m, onSave }: { readonly m: Machine; readonly onSave: (count: number) => Promise<unknown> }) {
  const [n, setN] = useState(String(m.standby_target ?? 0));
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = n.trim();
    const v = trimmed === "" ? 0 : Number(trimmed);
    if (!Number.isInteger(v) || v < 0 || v > MAX_STANDBYS) {
      setProblem(`Enter a whole number from 0 to ${MAX_STANDBYS}.`);
      return;
    }
    setProblem(null);
    void onSave(v);
  };
  return (
    <form onSubmit={submit} noValidate className="grid max-w-80 gap-2" aria-label={`Hot standbys on ${m.name}`}>
      <Field>
        <FieldLabel htmlFor={id}>Standbys</FieldLabel>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            min={0}
            max={MAX_STANDBYS}
            value={n}
            onChange={(e) => {
              setN(e.target.value);
              if (problem !== null) setProblem(null);
            }}
            aria-invalid={problem === null ? undefined : true}
            aria-describedby={problem === null ? `${id}-hint` : `${id}-problem ${id}-hint`}
            className="max-w-28 max-lg:h-11"
          />
          <Button type="submit" size="sm" className="max-lg:h-11">
            Save
          </Button>
        </div>
        {problem === null ? null : <FieldError id={`${id}-problem`}>{problem}</FieldError>}
        <FieldDescription id={`${id}-hint`}>0 to {MAX_STANDBYS} empty workspaces kept started ahead of time so new sessions start faster. 0 turns standbys off.</FieldDescription>
      </Field>
    </form>
  );
}

/** Removing a machine: what happens, in a dialog; nothing saved is lost, so no word is typed. */
function RemoveControl({ m, elsewhere, onDone, onFailure }: { readonly m: Machine; readonly elsewhere: boolean; readonly onDone: (r: MachineChanged) => Promise<void>; readonly onFailure: (w: Words) => void }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  // A machine being removed has no Remove…: focus goes to the machine, once it is read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  if (isIn(m, "removing")) return null;
  const remove = async () => {
    setPending(true);
    const r = await removeMachine(m.id);
    if (r.ok) {
      await onDone(r.data);
      after.made();
    } else onFailure(changeRefusal(r.failure));
    setPending(false);
    setOpen(false);
  };
  return (
    <>
      <Button
        ref={after.ref}
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        onClick={() => {
          after.arm();
          setOpen(true);
        }}
      >
        Remove…
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {m.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              It takes nothing new. Each session on it is saved and stopped, and goes on {elsewhere ? "on another machine" : "when a machine may take it"} at its next prompt. Then its access ends. A machine that doesn't answer within the hour is cut off anyway, and what it didn't save stays on it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="max-lg:h-11" disabled={pending} onClick={() => void remove()}>
              {pending ? "Removing…" : `Remove ${m.name}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** The word Forget asks to be typed: the CLI's own. */
const FORGET_WORD = "forget";

/** Forgetting a machine that won't come back: what it held is written off, so its word is typed. */
function ForgetControl({ m, onDone, onForgotten }: { readonly m: Machine; readonly onDone: (r: MachineChanged) => Promise<void>; readonly onForgotten: () => void }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<MachineChanged | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  // A machine forgotten is gone: focus goes to the list of machines, once it is read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  const reading = useRef(0);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    reading.current += 1;
    const mine = reading.current;
    setPreview(null);
    setTyped("");
    void changeMachine(m.id, { action: "forget" }).then((r) => {
      if (mine !== reading.current) return;
      if (r.ok) setPreview(r.data);
      else setFailure(changeRefusal(r.failure));
    });
  }, [open, m.id]);
  const close = () => {
    reading.current += 1;
    setOpen(false);
  };
  const forget = async () => {
    if (preview === null || typed !== FORGET_WORD) return;
    setPending(true);
    const r = await changeMachine(m.id, { action: "forget", confirm: preview.code ?? "" });
    if (r.ok && (r.data.lost ?? []).length === 0 && (r.data.code ?? "") === "") {
      onForgotten();
      await onDone(r.data);
      after.made();
      setPending(false);
      close();
      return;
    }
    setPending(false);
    if (r.ok) {
      // Its code no longer stood: what it holds changed. Shown again, to be typed again.
      setPreview(r.data);
      setTyped("");
      setFailure({ title: "What it holds changed since this opened.", detail: "This is what forgetting it loses now." });
    } else setFailure(changeRefusal(r.failure));
  };
  const lost = preview?.lost ?? [];
  return (
    <>
      <Button
        ref={after.ref}
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        onClick={() => {
          after.arm();
          setOpen(true);
        }}
      >
        Forget…
      </Button>
      <AlertDialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Forget {m.name}?</AlertDialogTitle>
            <AlertDialogDescription>For a machine that won't come back. Its access ends, and what it holds that Mend's store doesn't is written off{preview === null ? "." : lost.length === 0 ? ": nothing." : ":"}</AlertDialogDescription>
          </AlertDialogHeader>
          {lost.length === 0 ? null : (
            <ul className="max-h-40 overflow-y-auto rounded-md border px-3 py-2 text-meta text-foreground" aria-label="What is written off">
              {lost.map((l) => (
                <li key={l} className="break-words">
                  {l}
                </li>
              ))}
            </ul>
          )}
          {failure === null ? null : (
            <InlineAlert tone="info" title={failure.title} role="alert">
              {failure.detail}
            </InlineAlert>
          )}
          {preview === null ? null : (
            <Field>
              <FieldLabel htmlFor={`${id}-word`}>Type {FORGET_WORD} to lose it</FieldLabel>
              <Input id={`${id}-word`} autoComplete="off" spellCheck={false} autoCapitalize="off" value={typed} onChange={(e) => setTyped(e.target.value)} className="max-lg:h-11" />
            </Field>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="max-lg:h-11" disabled={preview === null || typed !== FORGET_WORD || pending} onClick={() => void forget()}>
              {pending ? "Forgetting…" : `Forget ${m.name}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * Drain: it takes nothing new, and each session on it is saved and stopped. A turn going there
 * stops with it, so with turns going it asks first, saying how many; with none, one press.
 */
function DrainControl({ m, describedBy, onDrain }: { readonly m: Machine; readonly describedBy: string; readonly onDrain: () => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  // Drained, Undrain takes this button's place: focus goes to the machine, once it is read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  const going = m.running ?? 0;
  const press = () => {
    after.arm();
    if (going > 0) setOpen(true);
    else void onDrain().then((ok) => (ok ? after.place() : undefined));
  };
  return (
    <>
      <Button ref={after.ref} variant="outline" size="sm" className="max-lg:h-11" aria-describedby={describedBy} onClick={press}>
        Drain{going > 0 ? "…" : ""}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Drain {m.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {going === 1 ? "1 turn is" : `${going} turns are`} going on {m.name}. {going === 1 ? "It stops" : "They stop"} now, with what {going === 1 ? "it has" : "they've"} done saved, and each session goes on at its next prompt. It takes nothing new until it's undrained.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep {going === 1 ? "it" : "them"} going</AlertDialogCancel>
            <Button
              variant="destructive"
              className="max-lg:h-11"
              disabled={pending}
              onClick={() => {
                setPending(true);
                void onDrain().then((ok) => {
                  if (ok) after.made();
                  setPending(false);
                  setOpen(false);
                });
              }}
            >
              {pending ? "Draining…" : `Drain ${m.name}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
