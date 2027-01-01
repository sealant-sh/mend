import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldError, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@mend/ui/components/ui/radio-group";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { NetworkPolicy } from "#/api/generated.ts";
import { getNetwork, setNetwork } from "#/api/routes.ts";
import { useFocusBack } from "#/components/focus-back.ts";
import { useInbox } from "#/components/inbox-provider.tsx";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { changedWords, drafted, droppedWords, type HostRow, hostLimits, modeSays, modeWord, networkRefusal, type NetworkRefusal, reachWords, rowsOf, settling } from "#/lib/network.ts";
import { failureOf, orgQuery, read } from "#/lib/queries.ts";
import { failureWords } from "#/lib/words.ts";
import { sentence } from "#/lib/words.ts";

/**
 * A project's network policy (docs/blood-git-logins.md, 6): where its workspaces may connect, and
 * how far a change has reached them. Anyone who sees the project reads it; the organization's
 * owners change it, signed in. A change reaches running workspaces within seconds, so the page
 * reads it again every few seconds until each is on it.
 */

export const networkQuery = (project: string) =>
  queryOptions({
    queryKey: ["network", project],
    queryFn: () => read(getNetwork(project)),
    retry: false,
    refetchInterval: (q) => (settling(q.state.data) ? 2_000 : 30_000),
  });

/**
 * `ask`: a count another part of the page raises to open the change, as a repository's new address
 * does for the rules that opened its old one; an owner's form opens, and takes focus.
 */
export function NetworkSection({ project, owner, ask = 0 }: { readonly project: string; readonly owner: boolean; readonly ask?: number }) {
  const policy = useQuery(networkQuery(project));
  const [changing, setChanging] = useState(false);
  useEffect(() => {
    if (ask > 0 && owner) setChanging(true);
  }, [ask, owner]);
  // The form takes the button's place: focus goes back to it once it is drawn again.
  const opener = useFocusBack<HTMLButtonElement>();
  const close = () => {
    opener.back();
    setChanging(false);
  };
  return (
    <SettingSection title="Network" description="Where its workspaces may connect.">
      {policy.isPending ? (
        <QueryPending what="its network policy" />
      ) : policy.data === undefined ? (
        <QueryError failure={failureOf(policy.error)} what="its network policy" retry={() => void policy.refetch()} retrying={policy.isFetching} />
      ) : (
        <>
          {/* A read again that failed keeps what is shown, and an owner's change half made. */}
          {policy.isError ? <QueryStale failure={failureOf(policy.error)} what="its network policy" retry={() => void policy.refetch()} retrying={policy.isFetching} /> : null}
          {changing ? (
            <ChangeForm
              project={project}
              policy={policy.data}
              reread={async () => {
                const r = await policy.refetch();
                // A failed read hands back the cached policy: never that, as the one to decide from.
                return r.isError || r.data === undefined ? { failed: failureOf(r.error) } : { now: r.data };
              }}
              onDone={close}
            />
          ) : (
        <PolicyRows
          p={policy.data}
          control={
            owner ? (
              <Button ref={opener.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => setChanging(true)}>
                Change…
              </Button>
            ) : undefined
          }
          note={owner ? null : <span className="text-muted-foreground">Only an owner of the organization can change it.</span>}
        />
          )}
        </>
      )}
    </SettingSection>
  );
}

function PolicyRows({ p, control, note }: { readonly p: NetworkPolicy; readonly control: React.ReactNode; readonly note: React.ReactNode }) {
  const inbox = useInbox();
  // Who changed it, by name and login, from the organization's people; someone no longer in it isn't named.
  const members = useQuery(orgQuery()).data?.members ?? [];
  const hosts = p.hosts ?? [];
  const behind = p.behind ?? [];
  return (
    <>
      <SettingRow label={modeWord(p.mode)} description={modeSays(p.mode)} note={note} control={control} layout="stack" />
      {p.mode === "restricted" ? (
        <SettingRow
          label="Hosts it reaches"
          description={
            hosts.length === 0 ? (
              "None listed: only what every workspace keeps."
            ) : (
              <ul aria-label="Hosts it reaches" className="grid gap-1">
                {hosts.map((h) => (
                  <li key={h.host}>
                    <span className="font-mono break-all text-foreground">{h.host}</span> · {hostLimits(h)}
                  </li>
                ))}
              </ul>
            )
          }
        />
      ) : null}
      <SettingRow
        label="Where it's in effect"
        description={
          <div className="grid gap-1" role="status">
            {reachWords(p).map((w) => (
              <p key={w}>{w}</p>
            ))}
          </div>
        }
        note={
          behind.length === 0 ? null : (
            <ul aria-label="Not on it yet" className="grid gap-1 text-foreground-2">
              {behind.map((b) => (
                <li key={b.session}>
                  <Link to="/s/$id" params={{ id: b.session }} className="font-medium text-foreground underline-offset-2 hover:underline">
                    {inbox.sessions.get(b.session)?.title ?? "A session"}
                  </Link>
                  : {sentence(b.why)}
                </li>
              ))}
            </ul>
          )
        }
      />
      <SettingRow label="Last changed" description={changedWords(p, members)} />
    </>
  );
}

const EMPTY: HostRow = { host: "", ports: "", paths: "" };

/**
 * An owner's change: the mode, and for Restricted the hosts. The whole policy is sent with the
 * revision it was read at; when another change came first, nothing is saved, and the form is read
 * again from the policy as it is now for the person to decide again, never merged.
 */
function ChangeForm({ project, policy, reread, onDone }: { readonly project: string; readonly policy: NetworkPolicy; readonly reread: () => Promise<{ readonly now: NetworkPolicy } | { readonly failed: Failure }>; readonly onDone: () => void }) {
  const queryClient = useQueryClient();
  const [base, setBase] = useState(policy);
  const [mode, setMode] = useState(policy.mode);
  const [rows, setRows] = useState<ReadonlyArray<HostRow>>(() => (rowsOf(policy).length === 0 ? [EMPTY] : rowsOf(policy)));
  const [wrong, setWrong] = useState<{ readonly row: number; readonly field: "host" | "ports"; readonly words: string } | null>(null);
  const [failure, setFailure] = useState<NetworkRefusal | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const focusAt = useRef<string | null>(null);
  const id = useId();
  // The form takes the place of the button that opened it: focus goes to the mode chosen.
  useEffect(() => {
    form.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
  }, []);
  // A row just added, or a field that can't be read: focus goes to it once it is drawn.
  useEffect(() => {
    if (focusAt.current === null) return;
    document.getElementById(focusAt.current)?.focus();
    focusAt.current = null;
  });
  const field = (i: number, f: "host" | "ports" | "paths") => `${id}-${i}-${f}`;
  const setRow = (i: number, r: Partial<HostRow>) => setRows(rows.map((x, j) => (j === i ? { ...x, ...r } : x)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    const d = drafted(mode, rows, base.revision);
    if (!d.ok) {
      setWrong(d);
      focusAt.current = field(d.row, d.field);
      return;
    }
    setWrong(null);
    setPending(true);
    const r = await setNetwork(project, d.draft);
    setPending(false);
    if (r.ok) {
      queryClient.setQueryData(["network", project], r.data);
      onDone();
    } else setFailure(networkRefusal(r.failure));
  };
  const again = async () => {
    const r = await reread();
    if ("failed" in r) {
      // Still stale: the alert stays, and says the policy couldn't be read.
      setFailure({ title: "The policy couldn't be read again.", detail: `${failureWords(r.failed, "Reading the policy").title} Nothing of yours was saved; read it again when Mend answers.`, stale: true });
      return;
    }
    const now = r.now;
    // As it is now: the person decides again from it.
    setBase(now);
    setMode(now.mode);
    setRows(rowsOf(now).length === 0 ? [EMPTY] : rowsOf(now));
    setFailure(null);
    setWrong(null);
  };
  return (
    <form ref={form} onSubmit={(e) => void submit(e)} aria-label="Change the network policy" className="grid gap-4 border-b py-3.5 max-lg:px-4">
      <div className="grid gap-2">
        <p id={`${id}-mode`} className="font-semibold">
          Its workspaces reach
        </p>
        <RadioGroup value={mode} onValueChange={(v) => setMode(String(v))} aria-labelledby={`${id}-mode`}>
          {(["standard", "restricted"] as const).map((m) => (
            <label key={m} className="flex items-start gap-2 py-1 text-row text-foreground max-lg:min-h-11">
              <RadioGroupItem value={m} className="mt-0.5" />
              {modeWord(m)}: <span className="text-foreground-2">{modeSays(m)}</span>
            </label>
          ))}
        </RadioGroup>
      </div>
      {mode === "restricted" ? (
        <fieldset className="grid gap-3">
          <legend className="mb-2 font-semibold">Hosts</legend>
          <p className="text-meta text-foreground-2">Each exactly as named, in lowercase, with no wildcard. Ports and paths are separated by commas; a host with no port is reached on 443.</p>
          {rows.map((r, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- a row is its place in the list: it has no name until one is typed
            <div key={i} role="group" aria-label={r.host.trim() === "" ? `Host ${i + 1}` : r.host.trim()} className="flex flex-wrap items-start gap-2">
              <Field className="min-w-48 flex-[2]" data-invalid={wrong?.row === i && wrong.field === "host" ? true : undefined}>
                <FieldLabel htmlFor={field(i, "host")}>Host</FieldLabel>
                <Input id={field(i, "host")} value={r.host} onChange={(e) => setRow(i, { host: e.target.value })} placeholder="pypi.org" autoCapitalize="none" spellCheck={false} aria-invalid={wrong?.row === i && wrong.field === "host" ? true : undefined} aria-describedby={wrong?.row === i ? `${id}-${i}-wrong` : undefined} className="max-lg:h-11" />
              </Field>
              <Field className="w-32" data-invalid={wrong?.row === i && wrong.field === "ports" ? true : undefined}>
                <FieldLabel htmlFor={field(i, "ports")}>Ports</FieldLabel>
                <Input id={field(i, "ports")} value={r.ports} onChange={(e) => setRow(i, { ports: e.target.value })} placeholder="443" inputMode="numeric" aria-invalid={wrong?.row === i && wrong.field === "ports" ? true : undefined} aria-describedby={wrong?.row === i ? `${id}-${i}-wrong` : undefined} className="max-lg:h-11" />
              </Field>
              <Field className="min-w-40 flex-1">
                <FieldLabel htmlFor={field(i, "paths")}>Only these paths</FieldLabel>
                <Input id={field(i, "paths")} value={r.paths} onChange={(e) => setRow(i, { paths: e.target.value })} placeholder="Any path" spellCheck={false} className="max-lg:h-11" />
              </Field>
              <Button type="button" variant="ghost" size="sm" className="mt-6 max-lg:h-11" aria-label={`Remove ${r.host.trim() === "" ? `host ${i + 1}` : r.host.trim()}`} onClick={() => setRows(rows.length === 1 ? [EMPTY] : rows.filter((_, j) => j !== i))}>
                Remove
              </Button>
              {wrong?.row === i ? <FieldError id={`${id}-${i}-wrong`} className="basis-full">{wrong.words}</FieldError> : null}
            </div>
          ))}
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              onClick={() => {
                focusAt.current = field(rows.length, "host");
                setRows([...rows, EMPTY]);
              }}
            >
              Add a host
            </Button>
          </div>
        </fieldset>
      ) : null}
      {droppedWords(base, mode) === null ? null : <p className="text-meta text-warning">{droppedWords(base, mode)}</p>}
      <p className="text-meta text-foreground-2">A change reaches its running workspaces within seconds, and connections it no longer allows are closed. A session asleep starts on it.</p>
      {failure === null ? null : (
        <InlineAlert
          tone="info"
          title={failure.title}
          role="alert"
          actions={
            failure.stale ? (
              <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={() => void again()}>
                Read it again
              </Button>
            ) : undefined
          }
        >
          {failure.detail}
        </InlineAlert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="max-lg:h-11" disabled={pending || failure?.stale === true}>
          {pending ? "Saving…" : "Save the policy"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
