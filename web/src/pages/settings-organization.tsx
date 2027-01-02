import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import { renameOrg } from "#/api/routes.ts";
import { OrgDeleteDialog } from "#/components/deletion-dialogs.tsx";
import { useFocusBack } from "#/components/focus-back.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { failureOf, orgQuery } from "#/lib/queries.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * Settings › Organization: its name, as everyone in it and everyone it invites reads it, renamed by
 * its owners (`RenameOrg`, audited with the old name and the new). Its people are the next page.
 */

/** What a refused rename says. */
export const orgRenameRefusal = (f: Failure): Words => {
  if (f.kind === "refused" && f.code === "invalid") return { title: "That name can't be used.", detail: sentence(f.message) };
  if (f.kind === "refused" && (f.status === 403 || f.status === 404)) return { title: "Only an owner of the organization renames it.", detail: "Its name is as it was." };
  return failureWords(f, "Renaming the organization");
};

export function OrganizationSettings() {
  const org = useQuery(orgQuery());
  return (
    <SettingsPage page="organization" intro="Its name, as everyone in it reads it, and everyone it invites.">
      {org.isError && org.data !== undefined ? <QueryStale failure={failureOf(org.error)} what="the organization" retry={() => void org.refetch()} retrying={org.isFetching} /> : null}
      {org.isPending ? (
        <QueryPending what="the organization" />
      ) : org.data === undefined ? (
        <QueryError failure={failureOf(org.error)} what="the organization" retry={() => void org.refetch()} retrying={org.isFetching} />
      ) : (
        <>
          <OrgNameRow name={org.data.name} owner={org.data.role === "owner"} />
          {org.data.role === "owner" ? <OrgDeleteSection id={org.data.id} name={org.data.name} /> : null}
        </>
      )}
    </SettingsPage>
  );
}

function OrgNameRow({ name: now, owner }: { readonly name: string; readonly owner: boolean }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(now);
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
    if (n === now) return close();
    setPending(true);
    const r = await renameOrg(n);
    setPending(false);
    if (!r.ok) return setFailure(orgRenameRefusal(r.failure));
    await queryClient.invalidateQueries({ queryKey: ["org"] });
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    setSaid(`Renamed to ${n}.`);
    close();
  };
  if (!editing) {
    return (
      <SettingRow
        label="Name"
        description={
          <>
            <span className="text-foreground">{now}</span>
            {said === "" ? null : (
              <span role="status" className="block text-muted-foreground">
                {said}
              </span>
            )}
          </>
        }
        note={owner ? undefined : <span className="text-muted-foreground">Only an owner of the organization can rename it.</span>}
        control={
          owner ? (
            <Button
              ref={back.ref}
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              onClick={() => {
                setName(now);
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
    <form onSubmit={(e) => void submit(e)} aria-label="Rename the organization" noValidate className="grid gap-3 border-b py-3.5 max-lg:px-4">
      <Field>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input ref={field} id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" className="max-w-md max-lg:h-11" />
        <FieldDescription>Everyone in it sees the new name, and so does everyone it invites. The activity log keeps the old one.</FieldDescription>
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

function OrgDeleteSection({ id, name }: { readonly id: string; readonly name: string }) {
  const [asking, setAsking] = useState(false);
  return (
    <SettingSection title="Deleting">
      <div className="flex items-start gap-8 border-b py-3.5 max-lg:flex-col max-lg:gap-3 max-lg:px-4">
        <p className="flex-1 text-row text-muted-foreground">Every project, session, machine, invitation, and key in it goes permanently. Repositories on Git hosts aren't touched. This can't be undone.</p>
        <Button variant="outline" size="sm" className="text-destructive max-lg:h-11" onClick={() => setAsking(true)}>
          Delete organization…
        </Button>
      </div>
      {asking ? (
        <OrgDeleteDialog
          asOperator={false}
          orgId={id}
          orgName={name}
          onClose={() => setAsking(false)}
          onDeleted={() => {
            window.location.assign("/sign-in?reason=deleted_org");
          }}
        />
      ) : null}
    </SettingSection>
  );
}
