import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import type { Key } from "#/api/generated.ts";
import { createKey, listKeys, revokeKey } from "#/api/routes.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { useFocusAfterChange, useFocusBack } from "#/components/focus-back.ts";
import { ShownOnce } from "#/components/shown-once.tsx";
import { type AccessKey, KEY_DAYS, keyLine, keyRefusal, keysInOrder, madeWords } from "#/lib/keys.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { meQuery } from "#/lib/session.ts";
import type { Words } from "#/lib/words.ts";

/**
 * Settings → Access keys: the keys that let a program, or mend on another computer, act as the
 * person without their password (docs/blood-access.md). A new key is shown once; a revoked one
 * opens nothing, at once.
 */

const keysQuery = () => queryOptions({ queryKey: ["keys"], queryFn: () => read(listKeys()), retry: false });

export function KeysSettings() {
  const me = useSuspenseQuery(meQuery()).data;
  const keys = useQuery(keysQuery());
  const orgName = (id: string): string | null => (id === me.organization ? null : ((me.organizations ?? []).find((o) => o.id === id)?.name ?? "another organization"));
  return (
    <SettingsPage page="keys" intro={`A key lets a program, or mend on another computer, act as you in ${me.organization_name} without your password. Make one for each place you use it, and revoke it when that place is gone.`}>
      <MakeKey org={me.organization_name} />
      <SettingSection title="Your keys">
        {keys.isPending ? (
          <QueryPending what="your keys" />
        ) : keys.data === undefined ? (
          <QueryError failure={failureOf(keys.error)} what="your keys" retry={() => void keys.refetch()} retrying={keys.isFetching} />
        ) : (
          <>
            {keys.isError ? <QueryStale failure={failureOf(keys.error)} what="your keys" retry={() => void keys.refetch()} retrying={keys.isFetching} /> : null}
            {keys.data.keys.length === 0 ? <SettingRow label="No keys yet" description="The mend CLI makes one for itself when you run mend login." /> : keysInOrder(keys.data.keys).map((k) => <KeyRow key={k.id} k={k} org={orgName(k.organization)} />)}
          </>
        )}
      </SettingSection>
    </SettingsPage>
  );
}

function MakeKey({ org }: { readonly org: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
  const [made, setMade] = useState<Key | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  // "Make a key" comes back when the form or the key closes: focus goes back to it.
  const opener = useFocusBack<HTMLButtonElement>();
  const id = useId();
  // The form takes the place of the button that opened it: focus goes to its first field.
  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    if (name.trim() === "") {
      setFailure({ title: "Name the key.", detail: "Say where it's used, such as the computer or the program, so you know which to revoke." });
      first.current?.focus();
      return;
    }
    setPending(true);
    const r = await createKey({ name: name.trim(), days: Number(days) });
    setPending(false);
    if (r.ok) {
      setMade(r.data);
      setOpen(false);
      setName("");
      void queryClient.invalidateQueries({ queryKey: ["keys"] });
    } else setFailure(keyRefusal(r.failure, "Making the key"));
  };
  return (
    <SettingSection title="A new key">
      <div className="grid gap-3 border-b py-3.5 max-lg:px-4">
        {made === null || (made.key ?? "") === "" ? null : (
          <ShownOnce key={made.id} what="key" value={made.key ?? ""} said={madeWords(org, made.expires_at ?? "")} onDone={() => {
              opener.back();
              setMade(null);
            }}>
            <p className="text-meta text-foreground-2">
              For mend on another computer: run <code className="font-mono text-foreground">mend login {window.location.origin} --key-stdin</code> there, and paste it.
            </p>
          </ShownOnce>
        )}
        {open ? (
          <form onSubmit={(e) => void submit(e)} className="grid gap-3" aria-label="Make a key" noValidate>
            <div className="flex flex-wrap items-end gap-3">
              <Field className="min-w-56 flex-1">
                <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
                <Input ref={first} id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Laptop" aria-describedby={`${id}-name-hint`} className="max-lg:h-11" />
                <FieldDescription id={`${id}-name-hint`}>Where it's used, so you know which to revoke.</FieldDescription>
              </Field>
              <Field className="w-40">
                <FieldLabel htmlFor={`${id}-days`}>Works for</FieldLabel>
                <NativeSelect id={`${id}-days`} value={days} onChange={(e) => setDays(e.target.value)}>
                  {KEY_DAYS.map((d) => (
                    <NativeSelectOption key={d.days} value={String(d.days)}>
                      {d.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="max-lg:h-11" disabled={pending}>
                {pending ? "Making the key…" : "Make the key"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="max-lg:h-11"
                onClick={() => {
                  opener.back();
                  setOpen(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : made === null ? (
          <div>
            <Button ref={opener.ref} className="max-lg:h-11" onClick={() => setOpen(true)}>
              Make a key
            </Button>
          </div>
        ) : null}
        {failure === null ? null : (
          <InlineAlert tone="info" title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )}
      </div>
    </SettingSection>
  );
}

function KeyRow({ k, org }: { readonly k: AccessKey; readonly org: string | null }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  // A revoked key's row has no Revoke…: focus goes to the list it is in, once it is read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  const revoke = async () => {
    setPending(true);
    const r = await revokeKey(k.id);
    if (r.ok) {
      await queryClient.invalidateQueries({ queryKey: ["keys"] });
      after.made();
    } else setFailure(keyRefusal(r.failure, "Revoking the key"));
    setPending(false);
    setAsking(false);
  };
  return (
    <SettingRow
      label={k.name}
      description={org === null ? keyLine(k) : `${keyLine(k)} · in ${org}`}
      layout="stack"
      note={
        failure === null ? null : (
          <InlineAlert tone="info" title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )
      }
      control={
        k.state === "live" ? (
          <>
            <Button
              ref={after.ref}
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              onClick={() => {
                after.arm();
                setAsking(true);
              }}
              aria-label={`Revoke ${k.name}…`}
            >
              Revoke…
            </Button>
            <AlertDialog open={asking} onOpenChange={setAsking}>
              <AlertDialogContent finalFocus={after.finalFocus}>
                <AlertDialogHeader>
                  <AlertDialogTitle>Revoke {k.name}?</AlertDialogTitle>
                  <AlertDialogDescription>Whatever uses it stops at once: its open streams end within a second, and its next request is refused. A revoked key can't be used again; make a new one instead.</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep it</AlertDialogCancel>
                  <Button variant="destructive" className="max-lg:h-11" disabled={pending} onClick={() => void revoke()}>
                    {pending ? "Revoking…" : `Revoke ${k.name}`}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        ) : undefined
      }
    />
  );
}
