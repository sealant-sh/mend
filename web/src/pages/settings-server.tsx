import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import type { OrgMade } from "#/api/generated.ts";
import { operatorCreateOrg, operatorDisable, operatorEnable, operatorInviteOwner, operatorLimit, operatorOrgs, operatorPeople, operatorReports, operatorReset, setReports } from "#/api/routes.ts";
import { Coded } from "#/components/coded.tsx";
import { AccountDeleteDialog, OrgDeleteDialog } from "#/components/deletion-dialogs.tsx";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { useFocusBack } from "#/components/focus-back.ts";
import { ShownOnce } from "#/components/shown-once.tsx";
import { accountDeletedWords, orgDeletedWords } from "#/lib/deletion.ts";
import { type Account, accountLine, accountName, accountsMatching, FIND_FROM, invitationDays, limitOf, type OperatorOrg, operatorRefusal, orgLine } from "#/lib/operator.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { countsLine, dialogWords, keptOffSaid, machinesLine, OFF_SAID, reportsRefusal, reportsState, SECTION_DESCRIPTION } from "#/lib/reports.ts";
import { meQuery } from "#/lib/session.ts";
import { day } from "#/lib/time.ts";
import type { Words } from "#/lib/words.ts";

/**
 * Settings → Server, for the server's operator alone
 * (docs/blood-access.md, "The operator"): its organizations, made here with their first owner's
 * invitation, their limits and another owner's invitation; and its accounts, a reset link for any
 * and disabling one. None of it reads what an organization holds. The server's own settings (error
 * reports, when 4.1d adds the switch) come as sections of their own on this page.
 */

const orgsQuery = () => queryOptions({ queryKey: ["operator", "organizations"], queryFn: () => read(operatorOrgs()), retry: false });
const peopleQuery = () => queryOptions({ queryKey: ["operator", "people"], queryFn: () => read(operatorPeople()), retry: false });
const reportsQuery = () => queryOptions({ queryKey: ["operator", "error-reporting"], queryFn: () => read(operatorReports()), retry: false });

export function ServerSettings() {
  const me = useSuspenseQuery(meQuery()).data;
  return (
    <SettingsPage page="server" intro="This server's organizations, its accounts, and whether it sends its error reports. You make an organization with its first owner's invitation, and can give any account a reset link; what an organization holds stays its own.">
      {me.operator ? (
        <>
          <Organizations currentOrgId={me.organization} />
          <Accounts self={me.person} />
          <ErrorReports />
        </>
      ) : (
        <SettingRow label="Only this server's operator manages its organizations and accounts." description="Ask them if an organization needs an owner, or an account a reset link." />
      )}
    </SettingsPage>
  );
}

function Failed({ failure }: { readonly failure: Words | null }) {
  return failure === null ? null : (
    <InlineAlert tone="info" title={failure.title} role="alert">
      {failure.detail}
    </InlineAlert>
  );
}

function Organizations({ currentOrgId }: { readonly currentOrgId: string }) {
  const orgs = useQuery(orgsQuery());
  const [said, setSaid] = useState("");
  const statusRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (said !== "") statusRef.current?.focus();
  }, [said]);
  return (
    <SettingSection title="Organizations" description="Each has its own people, projects and machines.">
      <MakeOrganization />
      {said === "" ? null : (
        <p ref={statusRef} role="status" tabIndex={-1} className="border-b py-3 text-row text-foreground outline-none max-lg:px-4">
          {said}
        </p>
      )}
      {orgs.isPending ? (
        <QueryPending what="the organizations" />
      ) : orgs.data === undefined ? (
        <QueryError failure={failureOf(orgs.error)} what="the organizations" retry={() => void orgs.refetch()} retrying={orgs.isFetching} />
      ) : (
        <>
          {orgs.isError ? <QueryStale failure={failureOf(orgs.error)} what="the organizations" retry={() => void orgs.refetch()} retrying={orgs.isFetching} /> : null}
          {orgs.data.organizations.map((o) => (
            <OrgRow key={o.id} o={o} currentOrgId={currentOrgId} onDeleted={setSaid} />
          ))}
        </>
      )}
    </SettingSection>
  );
}

function MakeOrganization() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState("7");
  const [made, setMade] = useState<OrgMade | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  // "Make an organization" comes back when the form or the link closes: focus goes back to it.
  const opener = useFocusBack<HTMLButtonElement>();
  const id = useId();
  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    if (name.trim() === "") {
      setFailure({ title: "Name the organization.", detail: "Its people see the name, in the console and in mend." });
      first.current?.focus();
      return;
    }
    setPending(true);
    // What it sends is what it says after: the days as the server keeps them, 1 to 30, whole.
    const r = await operatorCreateOrg({ name: name.trim(), days: invitationDays(days) });
    setPending(false);
    if (r.ok) {
      setMade(r.data);
      setOpen(false);
      setName("");
      void queryClient.invalidateQueries({ queryKey: ["operator"] });
    } else setFailure(operatorRefusal(r.failure, "Making the organization"));
  };
  return (
    <div className="grid gap-3 border-b py-3.5 max-lg:px-4">
      {made === null ? null : (
        <ShownOnce key={made.id} what="link" value={made.link} said={`This link makes whoever you give it to the first owner of ${made.name}, for ${invitationDays(days) === 1 ? "a day" : `${invitationDays(days)} days`}.`} onDone={() => {
            opener.back();
            setMade(null);
          }}
        />
      )}
      {open ? (
        <form onSubmit={(e) => void submit(e)} className="grid gap-3" aria-label="Make an organization" noValidate>
          <div className="flex flex-wrap items-end gap-3">
            <Field className="min-w-56 flex-1">
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input ref={first} id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="Acme" className="max-lg:h-11" />
            </Field>
            <Field className="w-40">
              <FieldLabel htmlFor={`${id}-days`}>Its invitation works for</FieldLabel>
              <Input id={`${id}-days`} type="number" inputMode="numeric" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} aria-describedby={`${id}-days-hint`} className="max-lg:h-11" />
              <FieldDescription id={`${id}-days-hint`}>Days, up to 30.</FieldDescription>
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="max-lg:h-11" disabled={pending}>
              {pending ? "Making it…" : "Make it, with its first owner's invitation"}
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
            Make an organization
          </Button>
        </div>
      ) : null}
      <Failed failure={failure} />
    </div>
  );
}

function OrgRow({ o, currentOrgId, onDeleted }: { readonly o: OperatorOrg; readonly currentOrgId: string; readonly onDeleted: (words: string) => void }) {
  const queryClient = useQueryClient();
  const [link, setLink] = useState<string | null>(null);
  const [limiting, setLimiting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [limit, setLimit] = useState(o.max_open_sessions < 0 ? "" : String(o.max_open_sessions));
  const [failure, setFailure] = useState<Words | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => {
    if (limiting) field.current?.focus();
  }, [limiting]);
  const invite = async () => {
    setFailure(null);
    const r = await operatorInviteOwner(o.id);
    if (r.ok) setLink(r.data.link);
    else setFailure(operatorRefusal(r.failure, "The invitation"));
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const n = limitOf(limit);
    if (n === null) {
      setFailure({ title: `${limit.trim()} isn't a number of sessions.`, detail: "Give a whole number, or leave it empty for no limit." });
      field.current?.focus();
      return;
    }
    setFailure(null);
    const r = await operatorLimit(o.id, { max_open_sessions: n });
    if (r.ok) {
      setLimiting(false);
      void queryClient.invalidateQueries({ queryKey: ["operator", "organizations"] });
    } else setFailure(operatorRefusal(r.failure, "The limit"));
  };
  return (
    <SettingRow
      label={o.name}
      description={`${orgLine(o)} · made ${day(o.created_at)}`}
      layout="stack"
      note={
        <>
          {link === null ? null : <ShownOnce key={link} what="link" value={link} said={`This link makes whoever you give it to an owner of ${o.name}, for 7 days.`} onDone={() => setLink(null)} />}
          {limiting ? (
            <form onSubmit={(e) => void save(e)} className="mt-2 flex flex-wrap items-end gap-2" aria-label={`The limit of ${o.name}`}>
              <Field className="w-44">
                <FieldLabel htmlFor={`${id}-limit`}>Sessions open at once</FieldLabel>
                <Input ref={field} id={`${id}-limit`} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="No limit" aria-describedby={`${id}-limit-hint`} className="max-lg:h-11" />
                <FieldDescription id={`${id}-limit-hint`}>Empty for no limit. A session over it waits.</FieldDescription>
              </Field>
              <Button type="submit" size="sm" className="max-lg:h-11">
                Save
              </Button>
              <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={() => setLimiting(false)}>
                Cancel
              </Button>
            </form>
          ) : null}
          <Failed failure={failure} />
        </>
      }
      control={
        <>
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => void invite()} aria-label={`Invite an owner of ${o.name}`}>
            Invite an owner
          </Button>
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => setLimiting(true)} aria-label={`Limit of ${o.name}…`}>
            Limit…
          </Button>
          <Button variant="outline" size="sm" className="text-destructive max-lg:h-11" onClick={() => setDeleting(true)} aria-label={`Delete ${o.name}…`}>
            Delete…
          </Button>
          {deleting ? (
            <OrgDeleteDialog
              asOperator
              orgId={o.id}
              orgName={o.name}
              onClose={() => setDeleting(false)}
              onDeleted={(r) => {
                setDeleting(false);
                if (o.id === currentOrgId) {
                  window.location.assign("/sign-in?reason=deleted_org");
                  return;
                }
                void queryClient.invalidateQueries({ queryKey: ["operator"] });
                void queryClient.invalidateQueries({ queryKey: ["me"] });
                onDeleted(orgDeletedWords(o.name, r));
              }}
            />
          ) : null}
        </>
      }
    />
  );
}

function Accounts({ self }: { readonly self: string }) {
  const people = useQuery(peopleQuery());
  const [find, setFind] = useState("");
  const [said, setSaid] = useState("");
  const statusRef = useRef<HTMLParagraphElement>(null);
  const id = useId();
  useEffect(() => {
    if (said !== "") statusRef.current?.focus();
  }, [said]);
  const all = people.data?.people ?? [];
  const shown = accountsMatching(all, find);
  return (
    <SettingSection title="Accounts" description="Everyone with an account on this server, in any organization or none.">
      {said === "" ? null : (
        <p ref={statusRef} role="status" tabIndex={-1} className="border-b py-3 text-row text-foreground outline-none max-lg:px-4">
          {said}
        </p>
      )}
      {people.isPending ? (
        <QueryPending what="the accounts" />
      ) : people.data === undefined ? (
        <QueryError failure={failureOf(people.error)} what="the accounts" retry={() => void people.refetch()} retrying={people.isFetching} />
      ) : (
        <>
          {people.isError ? <QueryStale failure={failureOf(people.error)} what="the accounts" retry={() => void people.refetch()} retrying={people.isFetching} /> : null}
          {all.length > FIND_FROM ? (
            <div className="grid gap-1 border-b py-3 max-lg:px-4">
              <label htmlFor={`${id}-find`} className="text-row font-medium text-foreground">
                Find an account
              </label>
              <Input id={`${id}-find`} type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="A name or a login" aria-describedby={`${id}-found`} className="max-lg:h-11" />
              <p id={`${id}-found`} role="status" className="text-meta text-foreground-2">
                {find.trim() === "" ? `${all.length.toLocaleString("en")} accounts.` : shown.length === 0 ? `No account has “${find.trim()}” in its name or login.` : `${shown.length.toLocaleString("en")} of ${all.length.toLocaleString("en")} accounts.`}
              </p>
            </div>
          ) : null}
          {shown.map((a) => (
            <AccountRow key={a.id} a={a} self={a.id === self} onDeleted={setSaid} />
          ))}
        </>
      )}
    </SettingSection>
  );
}

function AccountRow({ a, self, onDeleted }: { readonly a: Account; readonly self: boolean; readonly onDeleted: (words: string) => void }) {
  const queryClient = useQueryClient();
  const [link, setLink] = useState<string | null>(null);
  const [asking, setAsking] = useState<"disable" | "enable" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  // Disabling puts "Enable…" in the button's place, and enabling "Disable…": focus goes to it once drawn.
  const disabler = useFocusBack<HTMLButtonElement>();
  const enabler = useFocusBack<HTMLButtonElement>();
  // After a change, the dialog leaves focus alone as it closes: the button it opened from is gone,
  // and the new one takes focus once drawn. After a cancel or a refusal it goes back as usual.
  const changed = useRef(false);
  const named = accountName(a);
  const reset = async () => {
    setFailure(null);
    const r = await operatorReset(a.id);
    if (r.ok) setLink(r.data.link);
    else setFailure(operatorRefusal(r.failure, "The reset link"));
  };
  const change = async (to: "disable" | "enable") => {
    const r = to === "disable" ? await operatorDisable(a.id) : await operatorEnable(a.id);
    changed.current = r.ok;
    setAsking(null);
    if (r.ok) {
      (to === "disable" ? enabler : disabler).back();
      void queryClient.invalidateQueries({ queryKey: ["operator", "people"] });
    } else {
      setFailure(operatorRefusal(r.failure, to === "disable" ? "Disabling the account" : "Enabling the account"));
      // Already as asked (someone else did it first): read the accounts again.
      if (r.failure.kind === "refused" && r.failure.code === "not_disabled") void queryClient.invalidateQueries({ queryKey: ["operator", "people"] });
    }
  };
  const open = (which: "disable" | "enable") => {
    changed.current = false;
    setAsking(which);
  };
  const close = (o: boolean) => {
    if (!o) setAsking(null);
  };
  return (
    <SettingRow
      label={self ? `${named}, you` : named}
      description={accountLine(a)}
      layout="stack"
      note={
        <>
          {link === null ? null : <ShownOnce key={link} what="link" value={link} said={`This link sets a new password for ${named}, for 24 hours; only the newest works, using it ends their sign-ins, and each of their organizations' logs records it.`} onDone={() => setLink(null)} />}
          <Failed failure={failure} />
        </>
      }
      control={
        self ? undefined : (
          <>
            {a.disabled ? (
              <>
                <Button ref={enabler.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => open("enable")} aria-label={`Enable ${named}…`}>
                  Enable…
                </Button>
                <AlertDialog open={asking === "enable"} onOpenChange={close}>
                  <AlertDialogContent finalFocus={() => !changed.current}>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Enable {named} again?</AlertDialogTitle>
                      <AlertDialogDescription>What happens:</AlertDialogDescription>
                    </AlertDialogHeader>
                    <ul className="grid list-disc gap-1 pl-5 text-row text-foreground-2">
                      <li>Their login and password open the account again, in their organizations, with the roles they had.</li>
                      <li>Their sessions are theirs again, stopped: each goes on at its next prompt. Their agent and Git logins are lent again.</li>
                      <li>Their old access keys and reset links stay revoked: they make new keys, and you can give a reset link.</li>
                    </ul>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep it disabled</AlertDialogCancel>
                      <Button className="max-lg:h-11" onClick={() => void change("enable")}>
                        Enable {named}
                      </Button>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            ) : (
              <>
                <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => void reset()} aria-label={`Reset link for ${named}`}>
                  Reset link
                </Button>
                <Button ref={disabler.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => open("disable")} aria-label={`Disable ${named}…`}>
                  Disable…
                </Button>
                <AlertDialog open={asking === "disable"} onOpenChange={close}>
                  <AlertDialogContent finalFocus={() => !changed.current}>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Disable {named}?</AlertDialogTitle>
                      <AlertDialogDescription>What happens:</AlertDialogDescription>
                    </AlertDialogHeader>
                    <ul className="grid list-disc gap-1 pl-5 text-row text-foreground-2">
                      <li>They can't sign in; their access keys and reset links are revoked, and what they have open ends within a second.</li>
                      <li>Their sessions are saved and stopped, never discarded, and stay for whoever sees their projects. Their logins are lent to nothing.</li>
                      <li>Each of their organizations' logs records it. You can enable the account again; their old keys and reset links stay revoked.</li>
                    </ul>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep the account</AlertDialogCancel>
                      <Button variant="destructive" className="max-lg:h-11" onClick={() => void change("disable")}>
                        Disable {named}
                      </Button>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            )}
            {a.operator ? null : (
              <>
                <Button variant="outline" size="sm" className="text-destructive max-lg:h-11" onClick={() => setDeleting(true)} aria-label={`Delete ${named}…`}>
                  Delete…
                </Button>
                {deleting ? (
                  <AccountDeleteDialog
                    self={false}
                    personId={a.id}
                    label={named}
                    onClose={() => setDeleting(false)}
                    onDeleted={(r) => {
                      setDeleting(false);
                      void queryClient.invalidateQueries({ queryKey: ["operator"] });
                      onDeleted(accountDeletedWords(named, r));
                    }}
                  />
                ) : null}
              </>
            )}
          </>
        )
      }
    />
  );
}

/**
 * Settings → Server → Error reports (docs/blood-error-reporting.md): the one switch, in words that
 * name where reports go or that there is nowhere; why they are off; what a report holds, asked
 * before they go on; the counts since the server started, and the machines that send nothing.
 */
function ErrorReports() {
  const queryClient = useQueryClient();
  const reports = useQuery(reportsQuery());
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const opener = useFocusBack<HTMLButtonElement>();
  const v = reports.data;
  const change = async (on: boolean) => {
    if (v === undefined) return;
    setFailure(null);
    setSaid(null);
    setPending(true);
    const r = await setReports({ on, to: on ? v.found : "", revision: v.revision });
    if (r.ok) {
      queryClient.setQueryData(reportsQuery().queryKey, r.data);
      if (!on) setSaid(v.why_off === "changed_destination" ? keptOffSaid(v.agreed ?? "") : OFF_SAID);
    } else if (r.failure.kind === "refused" && r.failure.code === "not_in_effect") {
      // Kept, and not in effect yet: read again by itself for a few seconds, and said only if
      // it is still not so.
      const want = on ? v.found : "off";
      let now = v;
      for (let i = 0; i < 10 && now.to !== want; i++) {
        await new Promise((done) => setTimeout(done, 500));
        const again = await operatorReports();
        if (again.ok) now = again.data;
      }
      queryClient.setQueryData(reportsQuery().queryKey, now);
      if (now.to !== want) setFailure(reportsRefusal(r.failure));
      else if (!on) setSaid(OFF_SAID);
    } else {
      setFailure(reportsRefusal(r.failure));
      if (r.failure.kind === "refused" && r.failure.code === "changed") void queryClient.invalidateQueries({ queryKey: reportsQuery().queryKey });
    }
    setPending(false);
    setAsking(false);
    opener.back();
  };
  if (reports.isPending) {
    return (
      <SettingSection title="Error reports" description={SECTION_DESCRIPTION}>
        <QueryPending what="the error reports setting" />
      </SettingSection>
    );
  }
  if (v === undefined) {
    return (
      <SettingSection title="Error reports" description={SECTION_DESCRIPTION}>
        <QueryError failure={failureOf(reports.error)} what="the error reports setting" retry={() => void reports.refetch()} retrying={reports.isFetching} />
      </SettingSection>
    );
  }
  const state = reportsState(v);
  const dialog = dialogWords(v);
  const counts = countsLine(v);
  const machines = machinesLine(v);
  return (
    <SettingSection title="Error reports" description={SECTION_DESCRIPTION}>
      {reports.isError ? <QueryStale failure={failureOf(reports.error)} what="the error reports setting" retry={() => void reports.refetch()} retrying={reports.isFetching} /> : null}
      <SettingRow
        label={state.label}
        description={<Coded text={said ?? state.detail} />}
        layout="stack"
        note={<Failed failure={failure} />}
        control={
          state.action === "on" ? (
            <>
              <Button ref={opener.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => setAsking(true)} disabled={pending}>
                Turn on…
              </Button>
              {state.keepOff === true ? (
                <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => void change(false)} disabled={pending}>
                  Keep them off
                </Button>
              ) : null}
              <AlertDialog open={asking} onOpenChange={(o) => setAsking(o)}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{dialog.title}</AlertDialogTitle>
                  </AlertDialogHeader>
                  <ul className="grid list-disc gap-1 pl-5 text-row text-foreground-2">
                    {dialog.lines.map((l) => (
                      <li key={l}>
                        <Coded text={l} />
                      </li>
                    ))}
                  </ul>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <Button className="max-lg:h-11" onClick={() => void change(true)} disabled={pending}>
                      Turn on
                    </Button>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          ) : state.action === "off" ? (
            <Button ref={opener.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => void change(false)} disabled={pending}>
              Turn off
            </Button>
          ) : state.keepOff === true ? (
            <Button ref={opener.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => void change(false)} disabled={pending}>
              Keep them off
            </Button>
          ) : undefined
        }
      />
      {counts === null ? null : <SettingRow label="Reports since the server started" description={counts} />}
      {machines === null ? null : <SettingRow label="Machines that send no reports" description={machines} />}
    </SettingSection>
  );
}

