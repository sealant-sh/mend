import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { PencilIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";

import type { SessionSummary } from "#/api/generated.ts";
import { renameSession } from "#/api/routes.ts";
import { useFocusBack } from "#/components/focus-back.ts";
import { useLiveInbox } from "#/components/inbox-provider.tsx";
import { titleOf } from "#/lib/inbox.ts";
import { checkName, renamedWords, renameSessionRefusal } from "#/lib/session-name.ts";
import type { Words } from "#/lib/words.ts";

/**
 * A session's name, renamed by its owner alone: in its page's header, in place, and from its row
 * in the inbox. The new name shows everywhere at once (the list's row is the page's too), and the
 * feed's next frame settles it; a rename made elsewhere comes by the feed.
 */

type Saved = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly words: Words } | { readonly ok: "same" };

/**
 * Sends the typed name for `s`: when the server has it, only the title of the row the list holds
 * then changes, never the row as it was when Save was pressed (a turn may have ended meanwhile).
 */
function useRename(s: SessionSummary) {
  const inbox = useLiveInbox();
  return async (typed: string): Promise<Saved> => {
    const check = checkName(typed, s.title);
    if (check.kind === "same") return { ok: "same" };
    if (check.kind === "refused") return { ok: false, words: check.words };
    const r = await renameSession(s.id, check.name);
    if (!r.ok) return { ok: false, words: renameSessionRefusal(r.failure) };
    inbox.retitle(s.id, check.name);
    return { ok: true, name: check.name };
  };
}

/** The page's heading, and for its owner the control that renames it in place. Drawn with `key={s.id}`: another session's page starts anew. */
export function SessionTitle({ s, mine, meta, onEditing }: { readonly s: SessionSummary; readonly mine: boolean; readonly meta: React.ReactNode; readonly onEditing: (editing: boolean) => void }) {
  const save = useRename(s);
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState("");
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const [said, setSaid] = useState("");
  const back = useFocusBack<HTMLButtonElement>();
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => {
    if (editing) field.current?.select();
    onEditing(editing);
  }, [editing, onEditing]);
  // Gone (another session's page): the header is its own again.
  useEffect(() => () => onEditing(false), [onEditing]);
  const close = () => {
    back.back();
    setEditing(false);
    setFailure(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setPending(true);
    const r = await save(typed);
    setPending(false);
    // A refusal keeps what was typed, and the field open.
    if (r.ok === false) return setFailure(r.words);
    if (r.ok === true) setSaid(renamedWords(r.name));
    close();
  };
  const escape = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    close();
  };
  return (
    <div className="min-w-0 flex-1">
      {editing ? (
        <form onSubmit={(e) => void submit(e)} aria-label="Rename the session" noValidate className="flex items-center gap-2">
          <label htmlFor={`${id}-name`} className="sr-only">
            Session name
          </label>
          <Input
            ref={field}
            id={`${id}-name`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={escape}
            autoComplete="off"
            aria-invalid={failure === null ? undefined : true}
            aria-describedby={failure === null ? undefined : `${id}-why`}
            className="h-8 min-w-0 flex-1 text-lead font-semibold max-lg:h-11"
          />
          <Button type="submit" size="sm" className="max-lg:h-11" disabled={pending}>
            {pending ? "Saving…" : "Save"}
          </Button>
          <Button type="button" size="sm" variant="ghost" className="max-lg:h-11" onClick={close}>
            Cancel
          </Button>
        </form>
      ) : (
        <div className="flex min-w-0 items-center gap-1">
          <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
            {titleOf(s)}
          </h1>
          {mine ? (
            <Button
              ref={back.ref}
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Rename the session"
              title="Rename"
              className="-my-1 shrink-0 text-foreground-2 max-lg:-my-3 max-lg:size-11"
              onClick={() => {
                setTyped(s.title);
                setSaid("");
                setFailure(null);
                setEditing(true);
              }}
            >
              <PencilIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      )}
      {/* While it is renamed, the field has the row: the line under it says only a refusal. */}
      {failure !== null ? (
        <p id={`${id}-why`} role="alert" className="mt-1 text-meta text-destructive">
          {failure.title} {failure.detail}
        </p>
      ) : editing ? null : (
        <p className="truncate text-meta text-foreground-2">{meta}</p>
      )}
      {/* What the header shows now, said once. */}
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
}

/**
 * The inbox row's Rename…: the same name, in a dialog a phone can use. Drawn by the inbox, never by
 * the row, so a row that moves group (its turn ended) keeps the dialog and what was typed; on
 * close, focus goes where the inbox says (`focusAfter`), as the row is then.
 */
export function RenameDialog({ s, onClose, onRenamed, focusAfter }: { readonly s: SessionSummary; readonly onClose: () => void; readonly onRenamed: (said: string) => void; readonly focusAfter: () => HTMLElement | null }) {
  const save = useRename(s);
  const [typed, setTyped] = useState(s.title);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setPending(true);
    const r = await save(typed);
    setPending(false);
    if (r.ok === false) return setFailure(r.words);
    if (r.ok === true) onRenamed(renamedWords(r.name));
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="sm" initialFocus={field} finalFocus={() => focusAfter() ?? true}>
        <form onSubmit={(e) => void submit(e)} noValidate aria-label="Rename the session">
          <DialogHeader>
            <DialogTitle>Rename the session</DialogTitle>
            <DialogDescription>Everyone who sees it sees the new name. Its conversation and work don't change.</DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 mb-6 grid gap-3">
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input ref={field} id={`${id}-name`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" aria-invalid={failure === null ? undefined : true} className="max-lg:h-11" />
            </Field>
            {failure === null ? null : (
              <InlineAlert title={failure.title} role="alert">
                {failure.detail}
              </InlineAlert>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" className="max-lg:h-11" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" className="max-lg:h-11" disabled={pending}>
              {pending ? "Saving…" : "Save the name"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
