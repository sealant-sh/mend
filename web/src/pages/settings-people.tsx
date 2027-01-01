import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { queryOptions, type UseQueryResult, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import type { Invitation, InvitationList } from "#/api/generated.ts";
import { changeRole, createInvitation, leaveOrg, listInvitations, removeMember, resetLink, revokeInvitation } from "#/api/routes.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { useFocusAfterChange, useFocusBack } from "#/components/focus-back.ts";
import { ShownOnce } from "#/components/shown-once.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { invitationState, leavingWords, type Member, peopleRefusal, type PeopleRefusal, removalWords, roleWord, who } from "#/lib/people.ts";
import { failureOf, orgQuery, read } from "#/lib/queries.ts";
import { meQuery } from "#/lib/session.ts";
import { day } from "#/lib/time.ts";

/**
 * People: the organization's members, its invitations, and leaving it (docs/blood-access.md,
 * "Organizations"). Everyone in it reads who is in it; its owners invite, change roles, give
 * reset links and remove. Two people may share a name, so each is said with their login.
 */

const invitationsQuery = () => queryOptions({ queryKey: ["invitations"], queryFn: () => read(listInvitations()), retry: false });

export function PeopleSettings() {
  const org = useQuery(orgQuery());
  const me = useSuspenseQuery(meQuery()).data;
  const owner = org.data?.role === "owner";
  const invitations = useQuery({ ...invitationsQuery(), enabled: owner });
  // "Make someone an owner" goes to the first member who isn't you; with no one else, to an invitation.
  const roleOf = useRef<HTMLSelectElement | null>(null);
  const [inviting, setInviting] = useState(false);
  const name = org.data?.name ?? me.organization_name;
  const other = org.data?.members.find((m) => m.person !== me.person)?.person ?? null;
  return (
    <SettingsPage page="people" intro={`Who is in ${name}, and the links that bring someone in. Its owners invite, change roles and remove; everyone in it sees who is.`}>
      {org.isPending ? (
        <QueryPending what="the organization's people" />
      ) : org.data === undefined ? (
        <QueryError failure={failureOf(org.error)} what="the organization's people" retry={() => void org.refetch()} retrying={org.isFetching} />
      ) : (
        <>
          {org.isError ? <QueryStale failure={failureOf(org.error)} what="the organization's people" retry={() => void org.refetch()} retrying={org.isFetching} /> : null}
          {owner ? <InviteSection org={name} invitations={invitations} open={inviting} setOpen={setInviting} /> : null}
          <SettingSection title="Members" description={`${org.data.members.length === 1 ? "1 person" : `${org.data.members.length} people`} in ${name}.`}>
            {org.data.members.map((m) => (
              <MemberRow key={m.person} m={m} org={name} self={m.person === me.person} owner={owner} roleRef={m.person === other ? roleOf : undefined} />
            ))}
          </SettingSection>
          <LeaveSection org={name} alone={other === null} onMakeOwner={() => (other === null ? setInviting(true) : roleOf.current?.focus())} />
        </>
      )}
    </SettingsPage>
  );
}

function InviteSection({
  org,
  invitations,
  open,
  setOpen,
}: {
  readonly org: string;
  readonly invitations: UseQueryResult<InvitationList>;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const first = useRef<HTMLSelectElement>(null);
  // "Invite someone" comes back when the form or the link closes: focus goes back to it.
  const opener = useFocusBack<HTMLButtonElement>();
  // The form takes the place of the button that opened it: focus goes to its first field.
  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);
  const [role, setRole] = useState("member");
  const [days, setDays] = useState("7");
  const [note, setNote] = useState("");
  const [made, setMade] = useState<Invitation | null>(null);
  const [failure, setFailure] = useState<PeopleRefusal | null>(null);
  const [pending, setPending] = useState(false);
  const id = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setFailure(null);
    const r = await createInvitation({ role, days: Number(days), note: note.trim() });
    setPending(false);
    if (r.ok) {
      setMade(r.data);
      setOpen(false);
      setNote("");
      void queryClient.invalidateQueries({ queryKey: ["invitations"] });
    } else setFailure(peopleRefusal(r.failure, "The invitation"));
  };
  const revoke = async (i: Invitation) => {
    const r = await revokeInvitation(i.id);
    if (r.ok) {
      // A revoked link brings no one in: the one just made is no longer on offer.
      if (made?.id === i.id) setMade(null);
      void queryClient.invalidateQueries({ queryKey: ["invitations"] });
    } else setFailure(peopleRefusal(r.failure, "Revoking the invitation"));
  };
  const waiting = (invitations.data?.invitations ?? []).filter((i) => i.state === "open");
  return (
    <SettingSection title="Invitations" description="A link that brings one person in. Each works once, until it expires or is revoked.">
      <div className="grid gap-3 border-b py-3.5 max-lg:px-4">
        {made === null || (made.link ?? "") === "" ? null : <ShownOnce key={made.id} what="link" value={made.link ?? ""} said={`This link brings whoever you give it to into ${org} as ${made.role === "owner" ? "an owner" : "a member"}, until ${day(made.expires_at)}.`} onDone={() => {
              opener.back();
              setMade(null);
            }} />}
        {open ? (
          <form onSubmit={(e) => void submit(e)} className="grid gap-3" aria-label="Invite someone">
            <div className="flex flex-wrap items-end gap-3">
              <Field className="w-40">
                <FieldLabel htmlFor={`${id}-role`}>As</FieldLabel>
                <NativeSelect id={`${id}-role`} ref={first} value={role} onChange={(e) => setRole(e.target.value)}>
                  <NativeSelectOption value="member">A member</NativeSelectOption>
                  <NativeSelectOption value="owner">An owner</NativeSelectOption>
                </NativeSelect>
              </Field>
              <Field className="w-32">
                <FieldLabel htmlFor={`${id}-days`}>Days it works</FieldLabel>
                <Input id={`${id}-days`} type="number" inputMode="numeric" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} className="max-lg:h-11" />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor={`${id}-note`}>Note (for you)</FieldLabel>
              <Input id={`${id}-note`} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Who it's for" aria-describedby={`${id}-note-hint`} className="max-lg:h-11" />
              <FieldDescription id={`${id}-note-hint`}>Only the organization's owners read it, in this list.</FieldDescription>
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="max-lg:h-11" disabled={pending}>
                {pending ? "Making the link…" : "Make the link"}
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
              Invite someone
            </Button>
          </div>
        ) : null}
        {failure === null ? null : (
          <InlineAlert tone="info" title={failure.title} role="alert">
            {failure.detail}
          </InlineAlert>
        )}
      </div>
      {invitations.isPending ? (
        <QueryPending what="the invitations" />
      ) : invitations.data === undefined ? (
        <QueryError failure={failureOf(invitations.error)} what="the invitations" retry={() => void invitations.refetch()} retrying={invitations.isFetching} />
      ) : (
        <>
          {invitations.isError ? <QueryStale failure={failureOf(invitations.error)} what="the invitations" retry={() => void invitations.refetch()} retrying={invitations.isFetching} /> : null}
          {waiting.length === 0 ? null : (
        <ul aria-label="Invitations waiting">
          {waiting.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-3 max-lg:px-4">
              <span className="text-row text-foreground">{(i.note ?? "") === "" ? "An invitation" : i.note}</span>
              <span className="text-meta text-foreground-2">
                As {i.role === "owner" ? "an owner" : "a member"} · {invitationState(i)}, until {day(i.expires_at)}
              </span>
              <Button variant="outline" size="sm" className="ml-auto max-lg:h-11" onClick={() => void revoke(i)} aria-label={`Revoke the invitation${(i.note ?? "") === "" ? "" : ` for ${i.note}`}`}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
          )}
        </>
      )}
    </SettingSection>
  );
}

function MemberRow({ m, org, self, owner, roleRef }: { readonly m: Member; readonly org: string; readonly self: boolean; readonly owner: boolean; readonly roleRef?: React.RefObject<HTMLSelectElement | null> | undefined }) {
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<PeopleRefusal | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [stepping, setStepping] = useState(false);
  // A removed person's row goes, and so does the role control of someone who stepped down as owner:
  // focus goes to the list of members once it is read again (`useFocusAfterChange`).
  const removal = useFocusAfterChange<HTMLButtonElement>();
  const stepDown = useFocusAfterChange<HTMLSelectElement>();
  const [pending, setPending] = useState(false);
  const id = useId();
  const named = who(m);
  const setRole = async (role: string): Promise<boolean> => {
    setFailure(null);
    const r = await changeRole(m.person, { role });
    if (r.ok) {
      // Your own role is also what the console knows of you.
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["org"] }), self ? queryClient.invalidateQueries({ queryKey: ["me"] }) : Promise.resolve()]);
    } else setFailure(peopleRefusal(r.failure, "The change"));
    return r.ok;
  };
  // Stepping down from owner yourself can't be taken back by you: it asks first.
  const choose = (role: string) => {
    if (!(self && m.role === "owner" && role !== "owner")) return void setRole(role);
    stepDown.arm();
    setStepping(true);
  };
  const bindSelect = (el: HTMLSelectElement | null) => {
    stepDown.ref.current = el;
    if (roleRef !== undefined) roleRef.current = el;
  };
  const reset = async () => {
    setFailure(null);
    const r = await resetLink(m.person);
    if (r.ok) setLink(r.data.link);
    else setFailure(peopleRefusal(r.failure, "The reset link"));
  };
  const remove = async () => {
    setPending(true);
    const r = await removeMember(m.person);
    if (r.ok) {
      await queryClient.invalidateQueries({ queryKey: ["org"] });
      removal.made();
    } else setFailure(peopleRefusal(r.failure, "Removing them"));
    setPending(false);
    setRemoving(false);
  };
  return (
    <SettingRow
      label={self ? `${named}, you` : named}
      description={`${roleWord(m.role)} · joined ${day(m.joined_at)}`}
      layout="stack"
      note={
        <>
          {link === null ? null : <ShownOnce key={link} what="link" value={link} said={`This link sets a new password for ${named}, for 24 hours; only the newest works, and using it ends their sign-ins.`} onDone={() => setLink(null)} />}
          {failure === null ? null : (
            <InlineAlert tone="info" title={failure.title} role="alert">
              {failure.detail}
            </InlineAlert>
          )}
        </>
      }
      control={
        owner ? (
          <>
            <label className="sr-only" htmlFor={`${id}-role`}>
              Role of {named}
            </label>
            <NativeSelect id={`${id}-role`} ref={bindSelect} value={m.role} onChange={(e) => choose(e.target.value)}>
              <NativeSelectOption value="member">Member</NativeSelectOption>
              <NativeSelectOption value="owner">Owner</NativeSelectOption>
            </NativeSelect>
            {self ? (
              <AlertDialog
                open={stepping}
                onOpenChange={(o) => {
                  setStepping(o);
                  if (!o) stepDown.cancelled();
                }}
              >
                <AlertDialogContent finalFocus={stepDown.finalFocus}>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Stop being an owner of {org}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      You stop being an owner of {org}. Only another owner can make you one again.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Stay an owner</AlertDialogCancel>
                    <Button
                      variant="destructive"
                      className="max-lg:h-11"
                      disabled={pending}
                      onClick={() => {
                        setPending(true);
                        void setRole("member").then((ok) => {
                          if (ok) stepDown.made();
                          setPending(false);
                          setStepping(false);
                        });
                      }}
                    >
                      {pending ? "Stepping down…" : "Become a member"}
                    </Button>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : null}
            {self ? null : (
              <>
                <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => void reset()} aria-label={`Reset link for ${named}`}>
                  Reset link
                </Button>
                <Button
                  ref={removal.ref}
                  variant="outline"
                  size="sm"
                  className="max-lg:h-11"
                  onClick={() => {
                    removal.arm();
                    setRemoving(true);
                  }}
                  aria-label={`Remove ${named}…`}
                >
                  Remove…
                </Button>
                <AlertDialog open={removing} onOpenChange={setRemoving}>
                  <AlertDialogContent finalFocus={removal.finalFocus}>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        Remove {named} from {org}?
                      </AlertDialogTitle>
                      <AlertDialogDescription>What happens:</AlertDialogDescription>
                    </AlertDialogHeader>
                    <ul className="grid list-disc gap-1 pl-5 text-row text-foreground-2">
                      {removalWords(org).map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep {m.name}</AlertDialogCancel>
                      <Button variant="destructive" className="max-lg:h-11" disabled={pending} onClick={() => void remove()}>
                        {pending ? "Removing…" : `Remove ${named}`}
                      </Button>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            )}
          </>
        ) : (
          <span className="text-meta text-foreground-2">{roleWord(m.role)}</span>
        )
      }
    />
  );
}

function LeaveSection({ org, alone, onMakeOwner }: { readonly org: string; readonly alone: boolean; readonly onMakeOwner: () => void }) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<PeopleRefusal | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const leave = async () => {
    const r = await leaveOrg();
    setOpen(false);
    if (r.ok) {
      // In no organization now, or another: the page starts again from what the server says.
      window.location.assign("/");
      return;
    }
    setFailure(peopleRefusal(r.failure, "Leaving"));
    requestAnimationFrame(() => opener.current?.focus());
  };
  return (
    <SettingSection title="Leaving">
      <SettingRow
        label={`Leave ${org}`}
        description="You stop seeing its projects and sessions."
        layout="stack"
        note={
          failure === null ? null : (
            <InlineAlert tone="info" title={failure.title} role="alert">
              {failure.fix === "owner" && alone ? `No one else is in ${org} yet: invite someone, then make them an owner.` : failure.detail}
              {failure.fix === "owner" ? (
                <span className="mt-2 block">
                  <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onMakeOwner}>
                    {alone ? "Invite someone" : "Make someone an owner"}
                  </Button>
                </span>
              ) : null}
            </InlineAlert>
          )
        }
        control={
          <>
            <Button ref={opener} variant="outline" className="max-lg:h-11" onClick={() => setOpen(true)}>
              Leave…
            </Button>
            <AlertDialog
              open={open}
              onOpenChange={(o) => {
                setOpen(o);
                if (!o) requestAnimationFrame(() => opener.current?.focus());
              }}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Leave {org}?</AlertDialogTitle>
                  <AlertDialogDescription>What happens:</AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="grid list-disc gap-1 pl-5 text-row text-foreground-2">
                  {leavingWords(org).map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
                <AlertDialogFooter>
                  <AlertDialogCancel>Stay</AlertDialogCancel>
                  <Button variant="destructive" className="max-lg:h-11" onClick={() => void leave()}>
                    Leave {org}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        }
      />
    </SettingSection>
  );
}
