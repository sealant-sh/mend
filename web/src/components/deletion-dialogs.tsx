import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { Switch } from "@mend/ui/components/ui/switch";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import type { AccountDeleted, AccountDeletion, OrgDeleted, OrgDeletion } from "#/api/generated.ts";
import { deleteAccount, deleteOrg, getAccountDeletion, getOrgDeletion, operatorDeleteOrg, operatorDeletePerson, operatorOrgDeletion, operatorPersonDeletion } from "#/api/routes.ts";
import { accountBlockers, accountConfirmTarget, accountDeletionRefusal, accountImpacts, orgBlockers, orgDeletionRefusal, orgImpacts } from "#/lib/deletion.ts";
import { failureWords, type Words } from "#/lib/words.ts";

/**
 * Preview-and-confirm dialogs for permanently deleting an account or an organization
 * (`docs/blood-deletion.md`). Follows `DeleteDialog` in `project-actions.tsx`: reads the live
 * preview on open, names any blocker (`sole_owner`, `last_operator`, `last_organization`, `busy`),
 * requires explicit opt-in for unsaved workspace work (`discard_unsaved`), asks the person to type
 * the login or organization name, and asks for their current password on self-account and owner-org
 * deletion.
 */

type AccountPreview = { readonly state: "reading" } | { readonly state: "failed"; readonly words: Words } | { readonly state: "ready"; readonly d: AccountDeletion };

export function AccountDeleteDialog({ self, personId, label, onClose, onDeleted }: { readonly self: boolean; readonly personId: string; readonly label: string; readonly onClose: () => void; readonly onDeleted: (r: AccountDeleted) => void }) {
  const [preview, setPreview] = useState<AccountPreview>({ state: "reading" });
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [discard, setDiscard] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const deleted = useRef(false);
  const id = useId();

  const read = useCallback(async () => {
    setPreview({ state: "reading" });
    const r = self ? await getAccountDeletion() : await operatorPersonDeletion(personId);
    setPreview(r.ok ? { state: "ready", d: r.data } : { state: "failed", words: failureWords(r.failure, "Reading what would go") });
  }, [personId, self]);

  useEffect(() => {
    void read();
  }, [read]);

  const d = preview.state === "ready" ? preview.d : null;
  const blockers = d === null ? [] : accountBlockers(d, self);
  const unsaved = d?.unsaved ?? [];
  const target = d === null ? label : accountConfirmTarget(d);
  const ready = d !== null && blockers.length === 0 && typed === target && (unsaved.length === 0 || discard) && (!self || password !== "") && !pending;

  const remove = async () => {
    if (d === null) return;
    setPending(true);
    setFailure(null);
    const r = self
      ? await deleteAccount({ code: d.code, discard_unsaved: discard, password })
      : await operatorDeletePerson(personId, { code: d.code, discard_unsaved: discard });
    setPending(false);
    if (!r.ok) {
      const f = accountDeletionRefusal(r.failure, self);
      setFailure(f);
      if (f.wrongPassword) setPassword("");
      if (f.changed) {
        setDiscard(false);
        await read();
      }
      return;
    }
    deleted.current = true;
    onDeleted(r.data);
  };

  return (
    <AlertDialog open onOpenChange={(o) => (o ? undefined : onClose())}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto" finalFocus={() => !deleted.current}>
        <AlertDialogHeader>
          <AlertDialogTitle>{self ? "Delete your account?" : `Delete ${label}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {self
              ? "Your account, personal data, and private projects go permanently. This can't be undone."
              : "Their account, personal data, and private projects go permanently. This can't be undone."}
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
            {blockers.map((b) => (
              <InlineAlert key={b.kind} title={b.title} role="alert">
                {b.detail}
              </InlineAlert>
            ))}
            <ul aria-label="What happens" className="grid list-disc gap-1 pl-5 text-row text-muted-foreground">
              {accountImpacts(preview.d, self).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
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
            {blockers.length === 0 ? (
              <div className="grid gap-3">
                <Field>
                  <FieldLabel htmlFor={`${id}-confirm`}>Type {target} to delete it</FieldLabel>
                  <Input id={`${id}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className="max-lg:h-11" />
                </Field>
                {self ? (
                  <Field>
                    <FieldLabel htmlFor={`${id}-password`}>Current password</FieldLabel>
                    <Input id={`${id}-password`} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="max-lg:h-11" />
                  </Field>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
        {failure === null ? null : (
          <InlineAlert title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )}
        <AlertDialogFooter>
          {blockers.length > 0 || preview.state === "failed" ? (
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
                {pending ? "Deleting…" : self ? "Delete my account" : `Delete ${label}`}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type OrgPreview = { readonly state: "reading" } | { readonly state: "failed"; readonly words: Words } | { readonly state: "ready"; readonly d: OrgDeletion };

export function OrgDeleteDialog({ asOperator, orgId, orgName, onClose, onDeleted }: { readonly asOperator: boolean; readonly orgId: string; readonly orgName: string; readonly onClose: () => void; readonly onDeleted: (r: OrgDeleted) => void }) {
  const [preview, setPreview] = useState<OrgPreview>({ state: "reading" });
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [discard, setDiscard] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const deleted = useRef(false);
  const id = useId();

  const read = useCallback(async () => {
    setPreview({ state: "reading" });
    const r = asOperator ? await operatorOrgDeletion(orgId) : await getOrgDeletion();
    setPreview(r.ok ? { state: "ready", d: r.data } : { state: "failed", words: failureWords(r.failure, "Reading what would go") });
  }, [asOperator, orgId]);

  useEffect(() => {
    void read();
  }, [read]);

  const d = preview.state === "ready" ? preview.d : null;
  const name = d === null || d.name === "" ? orgName : d.name;
  const blockers = d === null ? [] : orgBlockers(d);
  const unsaved = d?.unsaved ?? [];
  const ready = d !== null && blockers.length === 0 && typed === name && (unsaved.length === 0 || discard) && (asOperator || password !== "") && !pending;

  const remove = async () => {
    if (d === null) return;
    setPending(true);
    setFailure(null);
    const r = asOperator
      ? await operatorDeleteOrg(orgId, { code: d.code, discard_unsaved: discard })
      : await deleteOrg({ code: d.code, discard_unsaved: discard, password });
    setPending(false);
    if (!r.ok) {
      const f = orgDeletionRefusal(r.failure, asOperator);
      setFailure(f);
      if (f.wrongPassword) setPassword("");
      if (f.changed) {
        setDiscard(false);
        await read();
      }
      return;
    }
    deleted.current = true;
    onDeleted(r.data);
  };

  return (
    <AlertDialog open onOpenChange={(o) => (o ? undefined : onClose())}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto" finalFocus={() => !deleted.current}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
          <AlertDialogDescription>Every project, session, machine, invitation, and key in this organization goes permanently. This can't be undone.</AlertDialogDescription>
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
            {blockers.map((b) => (
              <InlineAlert key={b.kind} title={b.title} role="alert">
                {b.detail}
              </InlineAlert>
            ))}
            <ul aria-label="What happens" className="grid list-disc gap-1 pl-5 text-row text-muted-foreground">
              {orgImpacts(preview.d).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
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
            {blockers.length === 0 ? (
              <div className="grid gap-3">
                <Field>
                  <FieldLabel htmlFor={`${id}-confirm`}>Type {name} to delete it</FieldLabel>
                  <Input id={`${id}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className="max-lg:h-11" />
                </Field>
                {asOperator ? null : (
                  <Field>
                    <FieldLabel htmlFor={`${id}-password`}>Current password</FieldLabel>
                    <Input id={`${id}-password`} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="max-lg:h-11" />
                  </Field>
                )}
              </div>
            ) : null}
          </div>
        )}
        {failure === null ? null : (
          <InlineAlert title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )}
        <AlertDialogFooter>
          {blockers.length > 0 || preview.state === "failed" ? (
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
                {pending ? "Deleting…" : `Delete ${name}`}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
