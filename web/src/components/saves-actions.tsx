import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { useEffect, useId, useRef, useState } from "react";

import type { DiscardAnswer, RecoverAnswer, Saves } from "#/api/generated.ts";
import { discardWork, recoverSaves } from "#/api/routes.ts";
import { chainName, discardRefusal, earlierWords, recoverRefusal, secsAgo, withoutWords } from "#/lib/saves.ts";
import type { Words } from "#/lib/words.ts";

/**
 * The two choices on a session's saves that lose work, the owner's alone, each read first and
 * then confirmed with the code its reading gave (docs/blood-capture-step5.md, "Discard";
 * docs/blood-capture-step6-retention.md, "Going on after a lost pack"). What is lost is said in
 * the server's own words (`lost`), as they come: they are what the record keeps as what the
 * person was told, so the page never says it differently.
 */

/** The word a discard asks to be typed: the CLI's own, on a terminal. */
const DISCARD_WORD = "discard";

/** Discarding the work a workspace holds that no save has: read, then typed, then done. */
export function DiscardControl({ session, node, workspace, machine, exportable, exportedTo, onExport, onDone }: { readonly session: string; readonly node: string; readonly workspace: string; readonly machine: string; readonly exportable: boolean; readonly exportedTo: string | null; readonly onExport: () => void; readonly onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<DiscardAnswer | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  // Each reading's number: an answer is taken only for the reading still shown, never one from a
  // dialog closed and opened again since.
  const reading = useRef(0);
  const id = useId();

  /** What discarding loses now, and the code that confirms it; `before` says why it is read again. */
  const read = async (before: Words | null) => {
    reading.current += 1;
    const mine = reading.current;
    setPreview(null);
    setTyped("");
    const r = await discardWork(session, { workspace, node });
    if (mine !== reading.current) return;
    if (r.ok && r.data.result === "preview") {
      setPreview(r.data);
      setFailure(before);
    } else setFailure(r.ok ? { title: "Mend didn't say what discarding loses.", detail: "Close this and look again." } : discardRefusal(r.failure));
  };
  useEffect(() => {
    if (open) void read(null);
    // Read when opened; a refusal reads it again itself.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = () => {
    reading.current += 1;
    setOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const discard = async () => {
    if (preview === null || typed !== DISCARD_WORD) return;
    setPending(true);
    const r = await discardWork(session, { workspace, node, confirm: preview.code ?? "" });
    setPending(false);
    if (r.ok && r.data.result === "discarded") {
      close();
      onDone();
      return;
    }
    const why = r.ok ? { title: "Mend didn't discard it.", detail: "Close this and look again.", again: false } : discardRefusal(r.failure);
    // What it would lose changed: shown again, to be read and typed again.
    if (why.again) void read(why);
    else setFailure(why);
    if (!r.ok && r.failure.kind === "unreachable") onDone();
  };

  return (
    <>
      <Button ref={opener} data-discard-opener="" variant="outline" size="sm" className="max-lg:h-11" onClick={() => setOpen(true)}>
        Discard…
      </Button>
      <AlertDialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard the work left on {machine}?</AlertDialogTitle>
            <AlertDialogDescription>{preview === null ? (failure === null ? "Reading what discarding it loses…" : "") : preview.lost}</AlertDialogDescription>
          </AlertDialogHeader>
          {exportedTo === null ? null : <p className="text-row text-foreground">Its work is exported to {exportedTo}.</p>}
          {/* The way that keeps it, first. */}
          {exportable ? (
            <div className="grid gap-2 rounded-lg border px-3 py-2">
              <p className="text-row text-foreground">To keep it, export it as a branch instead.</p>
              <div>
                <Button
                  className="max-lg:h-11"
                  onClick={() => {
                    close();
                    onExport();
                  }}
                >
                  Export as a branch
                </Button>
              </div>
            </div>
          ) : null}
          {failure === null ? null : (
            <InlineAlert tone="info" title={failure.title} role="alert">
              {failure.detail}
            </InlineAlert>
          )}
          {preview === null ? null : (
            <Field>
              <FieldLabel htmlFor={`${id}-word`}>Type {DISCARD_WORD} to lose it</FieldLabel>
              <Input id={`${id}-word`} autoComplete="off" spellCheck={false} autoCapitalize="off" value={typed} onChange={(e) => setTyped(e.target.value)} className="max-lg:h-11" />
            </Field>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="max-lg:h-11" disabled={preview === null || typed !== DISCARD_WORD || pending} onClick={() => void discard()}>
              {pending ? "Discarding…" : "Discard the work"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

type Choice = { readonly chain: string; readonly choice: "earlier"; readonly n: number; readonly kind: string; readonly secs: number } | { readonly chain: string; readonly choice: "without" };

/**
 * How to go on after a save lost part of what it needs: back to an earlier save that is whole, or
 * on from the latest without the files it can't bring back. What is missing is lost already, so a
 * choice destroys nothing more: a dialog with its exact effect, and a plain button.
 */
export function RecoverChoices({ session, s, onDone, onLeftOut, onChosen }: { readonly session: string; readonly s: Saves; readonly onDone: () => void; readonly onLeftOut: (files: ReadonlyArray<string>, count: number) => void; readonly onChosen?: () => void }) {
  const [asked, setAsked] = useState<Choice | null>(null);
  const [preview, setPreview] = useState<RecoverAnswer | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  // Each choice opened has its number: a preview is taken only for the choice still shown, never
  // one asked for a choice opened and closed before.
  const reading = useRef(0);

  const open = async (c: Choice, from: HTMLButtonElement) => {
    opener.current = from;
    reading.current += 1;
    const mine = reading.current;
    setAsked(c);
    setPreview(null);
    setFailure(null);
    const r = await recoverSaves(session, c.choice === "earlier" ? { chain: c.chain, choice: "earlier", n: c.n } : { chain: c.chain, choice: "without" });
    if (mine !== reading.current) return;
    if (r.ok && r.data.result === "preview") setPreview(r.data);
    else setFailure(r.ok ? { title: "Mend didn't say what going on this way loses.", detail: "Close this and look again." } : recoverRefusal(r.failure));
  };
  const close = () => {
    reading.current += 1;
    setAsked(null);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const go = async () => {
    if (asked === null || preview === null) return;
    setPending(true);
    const r = await recoverSaves(session, asked.choice === "earlier" ? { chain: asked.chain, choice: "earlier", n: asked.n, confirm: preview.code ?? "" } : { chain: asked.chain, choice: "without", confirm: preview.code ?? "" });
    setPending(false);
    if (r.ok && r.data.result === "chosen") {
      // Said by the tab, which outlives this section: once chosen, no save is lost and it goes.
      if (asked.choice === "without") onLeftOut(preview.files ?? [], preview.files_count ?? (preview.files ?? []).length);
      setAsked(null);
      onChosen?.();
      onDone();
      return;
    }
    setFailure(r.ok ? { title: "Mend didn't go on.", detail: "Close this and look again." } : recoverRefusal(r.failure));
    onDone();
  };

  const count = preview?.files_count ?? (preview?.files ?? []).length;
  const shown = preview?.files ?? [];
  return (
    <section aria-labelledby={`${session}-goon`} className="grid gap-3 rounded-xl border px-4 py-3">
      <h2 id={`${session}-goon`} className="text-row font-semibold text-foreground">
        How to go on
      </h2>
      {(s.recover ?? []).map((r) => (
        <div key={r.chain} className="grid gap-2">
          <p className="text-meta text-foreground-2">{chainName(r.chain)}</p>
          <div className="flex flex-col items-start gap-2">
            {(r.earlier ?? []).slice(0, 3).map((e) => (
              <Button key={e.n} variant="outline" size="sm" className="h-auto min-h-9 text-left whitespace-normal max-lg:min-h-11" onClick={(ev) => void open({ chain: r.chain, choice: "earlier", n: e.n, kind: e.kind, secs: e.secs }, ev.currentTarget)}>
                {earlierWords(r.chain, e)}
              </Button>
            ))}
            <Button variant="outline" size="sm" className="h-auto min-h-9 text-left whitespace-normal max-lg:min-h-11" onClick={(ev) => void open({ chain: r.chain, choice: "without" }, ev.currentTarget)}>
              {withoutWords(r.chain)}
            </Button>
          </div>
        </div>
      ))}
      <AlertDialog open={asked !== null} onOpenChange={(o) => (o ? undefined : close())}>
        {asked === null ? null : (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{asked.choice === "earlier" ? `Go back to ${chainName(asked.chain).replace(/^T/, "t")} as it was ${secsAgo(asked.secs)}?` : preview === null ? "Go on without the files it can't bring back?" : `Go on without ${count === 1 ? "1 file" : `${count.toLocaleString("en")} files`}?`}</AlertDialogTitle>
              <AlertDialogDescription>{preview === null ? (failure === null ? "Reading what going on this way loses…" : "") : preview.lost}</AlertDialogDescription>
            </AlertDialogHeader>
            {preview === null ? null : asked.choice === "earlier" ? (
              <p className="text-row text-foreground-2">The next workspace starts from that save, and the agent goes on from there.</p>
            ) : (
              <div className="grid gap-2">
                <p className="text-row text-foreground-2">These are left out:</p>
                <ul className="max-h-48 overflow-y-auto rounded-md border px-3 py-2 font-mono text-meta" aria-label="Files left out">
                  {shown.map((f) => (
                    <li key={f} className="break-all">
                      {f}
                    </li>
                  ))}
                  {count > shown.length ? <li className="font-sans text-foreground-2">and {(count - shown.length).toLocaleString("en")} more</li> : null}
                </ul>
                <p className="text-row text-foreground">The agent goes on without them. It won't know they're gone unless you tell it.</p>
              </div>
            )}
            {failure === null ? null : (
              <InlineAlert tone="info" title={failure.title} role="alert">
                {failure.detail}
              </InlineAlert>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>Not now</AlertDialogCancel>
              <Button className="max-lg:h-11" disabled={preview === null || pending} onClick={() => void go()}>
                {pending ? "Going on…" : asked.choice === "earlier" ? "Go on from then" : "Go on without them"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </section>
  );
}
