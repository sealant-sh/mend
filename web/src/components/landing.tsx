import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { keepPreviousData, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { Landing, PullRequest } from "#/api/generated.ts";
import { answerGit, askPullRequest, land, listLandings, listPullRequests } from "#/api/routes.ts";
import { noStore, ReadQueue } from "#/lib/change.ts";
import { emptyWords, going, landingState, landRefusal, live, pullable, pullRefusal, pullState, readPreview, type Refusal, shortCommit } from "#/lib/landing.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { since } from "#/lib/time.ts";
import { failureWords, sentence } from "#/lib/words.ts";

/**
 * A session's landings and pull requests, on its Change tab (docs/blood-git-logins.md, PR 3 and
 * PR 5). The session's owner lands the change as `mend/<name>` of the project's repository, and
 * asks GitHub for a pull request from a landing that pushed, with a title and body of their own
 * or the landing commit's; everyone who sees the session reads what came of each. Both lists are
 * read again when an event of a landing or a pull request comes (`refresh`), or the session's
 * landing moves on, and what is shown stays until the new list has come.
 */

const TITLE_MAX = 256;
const BODY_MAX = 60_000;

const landingsQuery = (session: string, refresh: string) => queryOptions({ queryKey: ["landings", session, refresh], queryFn: () => read(listLandings(session)), retry: false, placeholderData: keepPreviousData });

const pullsQuery = (session: string, refresh: string) => queryOptions({ queryKey: ["pull-requests", session, refresh], queryFn: () => read(listPullRequests(session)), retry: false, placeholderData: keepPreviousData });

export function LandingPanel({ session, projectId, mine, refresh }: { readonly session: string; readonly projectId: string; readonly mine: boolean; readonly refresh: string }) {
  const landings = useQuery(landingsQuery(session, refresh));
  const pulls = useQuery(pullsQuery(session, refresh));
  const queryClient = useQueryClient();
  const reread = () => {
    void queryClient.invalidateQueries({ queryKey: ["landings", session] });
    void queryClient.invalidateQueries({ queryKey: ["pull-requests", session] });
  };
  const all = landings.data?.landings ?? [];
  const prs = pulls.data?.pull_requests ?? [];
  // A server that keeps no saves lands nothing: the change above says so, once.
  if (landings.isError && noStore(failureOf(landings.error))) return null;
  // Someone else reads what came of the owner's landings, and nothing when there are none.
  if (!mine && all.length === 0 && prs.length === 0) return null;
  return (
    <section aria-labelledby={`${session}-landing`} className="grid gap-3 rounded-xl border bg-card px-4 py-3">
      <h2 id={`${session}-landing`} className="text-row font-semibold text-foreground">
        {mine ? "Land this change" : "Landings"}
      </h2>
      {mine ? <LandForm session={session} projectId={projectId} under={all.find(going) ?? null} onAsked={reread} /> : null}
      {landings.isError ? <p className="text-meta text-warning">{failureWords(failureOf(landings.error), "Reading the landings").title} The landings show when it can be read.</p> : null}
      {pulls.isError ? <p className="text-meta text-warning">{failureWords(failureOf(pulls.error), "Reading the pull requests").title} The pull requests show when they can be read.</p> : null}
      {prs.length === 0 ? null : (
        <div className="grid gap-2">
          <h3 className="text-meta font-medium text-foreground-2">Pull requests</h3>
          <ul className="grid gap-2">
            {prs.map((p) => (
              <PullItem key={p.id} pull={p} />
            ))}
          </ul>
        </div>
      )}
      {all.length === 0 ? null : (
        <div className="grid gap-2">
          <h3 className="text-meta font-medium text-foreground-2">Landings</h3>
          <ul className="grid gap-2">
            {all.map((l) => (
              <LandingItem key={l.id} landing={l} session={session} projectId={projectId} canAsk={mine && pullable(l, prs)} onAsked={reread} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** A refusal, with what fixes it: a link to the person's Git logins, or allowing their login for the project. */
function RefusalAlert({ refusal, projectId, onAllowed }: { readonly refusal: Refusal; readonly projectId: string; readonly onAllowed: () => void }) {
  const [allowing, setAllowing] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const allow = async () => {
    setAllowing(true);
    setFailed(null);
    const r = await answerGit(projectId, { answer: "allow" });
    setAllowing(false);
    if (r.ok) onAllowed();
    else setFailed(`${failureWords(r.failure, "Allowing your login").title} ${failureWords(r.failure, "Allowing your login").detail}`);
  };
  return (
    <InlineAlert tone="info" title={refusal.title} role="alert">
      {refusal.detail}
      {refusal.fix === "logins" ? (
        <span className="mt-2 block">
          <Link to="/settings/logins" className="text-foreground underline underline-offset-2">
            Connect a Git login in Settings
          </Link>
        </span>
      ) : null}
      {refusal.fix === "allow" ? (
        <span className="mt-2 block">
          <Button variant="outline" size="sm" className="max-lg:h-11" disabled={allowing} onClick={() => void allow()}>
            {allowing ? "Allowing…" : "Allow my Git login for this project"}
          </Button>
        </span>
      ) : null}
      {failed === null ? null : <span className="mt-2 block text-warning">{failed}</span>}
    </InlineAlert>
  );
}

function LandForm({ session, projectId, under, onAsked }: { readonly session: string; readonly projectId: string; readonly under: Landing | null; readonly onAsked: () => void }) {
  const [name, setName] = useState("");
  // One operation for one name: a landing asked again after no answer is the same landing.
  const [op, setOp] = useState<{ readonly name: string; readonly id: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [said, setSaid] = useState("");
  const nameId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const asked = name.trim();
    const id = op !== null && op.name === asked ? op.id : newOperation();
    setOp({ name: asked, id });
    setPending(true);
    setRefusal(null);
    setSaid("");
    const r = await land(session, { name: asked }, id);
    setPending(false);
    if (r.ok) {
      setOp(null);
      setSaid(`Landing to ${r.data.branch}: ${sentence(r.data.words)}`);
      onAsked();
      return;
    }
    const why = landRefusal(r.failure);
    // A refusal is the server's word on this ask; only one with no answer is asked again the same.
    if (!why.again) setOp(null);
    setRefusal(why);
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate aria-label="Land this change" className="grid gap-3">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={nameId}>Branch</FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            <span aria-hidden className="font-mono text-meta text-foreground-2">
              mend/
            </span>
            <Input id={nameId} className="max-w-64 font-mono max-lg:h-11" spellCheck={false} autoCapitalize="off" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} placeholder="where it went last" aria-describedby={`${nameId}-hint`} />
            <Button type="submit" className="max-lg:h-11" disabled={pending || under !== null} aria-describedby={under === null ? undefined : `${nameId}-under`}>
              {pending ? "Landing…" : "Land"}
            </Button>
          </div>
          <FieldDescription id={`${nameId}-hint`}>Pushed as mend/ and this name to the project's repository. Leave it empty for where the last landing went.</FieldDescription>
          {/* One landing of a session at a time: said before the click, not only refused after. */}
          {under === null ? null : (
            <p id={`${nameId}-under`} className="text-meta text-foreground-2">
              A landing to {under.branch} is under way. Another can be asked once it ends.
            </p>
          )}
        </Field>
      </FieldGroup>
      {refusal === null ? null : <RefusalAlert refusal={refusal} projectId={projectId} onAllowed={() => setRefusal({ title: "Your login is allowed for this project.", detail: "Land again.", fix: null, again: false })} />}
      <p role="status" className="text-meta text-foreground-2">
        {said}
      </p>
    </form>
  );
}

function LandingItem({ landing: l, session, projectId, canAsk, onAsked }: { readonly landing: Landing; readonly session: string; readonly projectId: string; readonly canAsk: boolean; readonly onAsked: () => void }) {
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const warn = l.state === "refused" || l.state === "failed";
  const why = l.why ?? "";
  const commit = l.commit ?? "";
  const done = l.done_at ?? "";
  return (
    <li className="grid gap-1 rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-meta text-foreground">{l.branch}</span>
        <span className={warn ? "text-meta text-warning" : "text-meta text-foreground-2"}>
          {landingState(l)}
          {going(l) ? " …" : ""}
        </span>
        <span className="ml-auto text-meta text-foreground-2">{since(done !== "" ? done : l.asked_at)}</span>
      </div>
      {why !== "" && !going(l) && l.state !== "pushed" ? (
        <p className="text-meta text-foreground-2">
          {sentence(why)}
          {l.state === "failed" ? " Land again to try again." : ""}
        </p>
      ) : null}
      {commit !== "" ? (
        <p className="text-meta text-foreground-2">
          Commit <span className="font-mono">{shortCommit(commit)}</span>
          {l.mend_commit === true ? ", which Mend wrote for the work left uncommitted" : ", the agent's own"}
          {l.repository === undefined || l.repository === "" ? "." : `, to ${l.repository}.`}
        </p>
      ) : null}
      {canAsk && !asking ? (
        <div>
          <Button ref={opener} variant="outline" size="sm" className="max-lg:h-11" onClick={() => setAsking(true)}>
            Open a pull request
          </Button>
        </div>
      ) : null}
      {asking ? (
        <PullForm
          session={session}
          projectId={projectId}
          landing={l}
          onClose={(asked) => {
            setAsking(false);
            if (asked) onAsked();
            // Back to where the form was asked from, once it is there again.
            else requestAnimationFrame(() => opener.current?.focus());
          }}
        />
      ) : null}
    </li>
  );
}

function PullForm({ session, projectId, landing, onClose }: { readonly session: string; readonly projectId: string; readonly landing: Landing; readonly onClose: (asked: boolean) => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState("");
  const [op, setOp] = useState<{ readonly draft: string; readonly id: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // What an ask would send, read when the form opens: the person sees the words before asking,
  // and changes them if they like. Mend's own words (no commit of the agent's) say so.
  const [preview, setPreview] = useState<"reading" | "read" | "mend" | "failed">("reading");
  const titleRef = useRef<HTMLInputElement>(null);
  // Which fields the person has touched: the preview fills each one they haven't.
  const edited = useRef({ title: false, body: false, base: false });
  const [from, setFrom] = useState<"commits" | "mend" | null>(null);
  const id = useId();
  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    let open = true;
    // The preview takes one of the person's diff slots on the server: a busy one is read again.
    void new ReadQueue(1).run(() => readPreview(session, landing.id, "")).then((r) => {
      if (!open) return;
      if (r.ok) {
        if (!edited.current.title) setTitle(r.data.title);
        if (!edited.current.body) setBody(r.data.body);
        if (!edited.current.base) setBase(r.data.base ?? "");
        setFrom(r.data.from === "mend" ? "mend" : "commits");
        setPreview(r.data.from === "mend" ? "mend" : "read");
      } else {
        setPreview("failed");
        setRefusal(pullRefusal(r.failure));
      }
    });
    return () => {
      open = false;
    };
  }, [session, landing.id]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const draft = { landing: landing.id, base: base.trim(), title: title.trim(), body };
    const key = JSON.stringify(draft);
    const opId = op !== null && op.draft === key ? op.id : newOperation();
    setOp({ draft: key, id: opId });
    setPending(true);
    setRefusal(null);
    const r = await askPullRequest(session, draft, opId);
    setPending(false);
    if (r.ok) {
      onClose(true);
      return;
    }
    const why = pullRefusal(r.failure);
    if (!why.again) setOp(null);
    setRefusal(why);
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate aria-label={`A pull request from ${landing.branch}`} className="mt-2 grid gap-3 border-t pt-3">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}-title`}>Title</FieldLabel>
          <Input id={`${id}-title`} ref={titleRef} maxLength={TITLE_MAX} value={title}
            onChange={(e) => {
              edited.current.title = true;
              setTitle(e.target.value);
            }}
            placeholder="The agent's own words, when it has some"
            aria-describedby={title.trim() === "" && preview !== "reading" ? `${id}-title-empty ${id}-words` : `${id}-words`}
            className="max-lg:h-11"
          />
          {/* The server fills an empty field: what is sent is said before the ask. */}
          {title.trim() === "" && preview !== "reading" ? (
            <p id={`${id}-title-empty`} className="text-meta text-foreground-2">
              {emptyWords(from)}
            </p>
          ) : null}
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-body`}>Description</FieldLabel>
          <Textarea id={`${id}-body`} maxLength={BODY_MAX} rows={8} value={body}
            onChange={(e) => {
              edited.current.body = true;
              setBody(e.target.value);
            }}
            aria-describedby={body.trim() === "" && preview !== "reading" ? `${id}-body-empty ${id}-words` : `${id}-words`}
          />
          {body.trim() === "" && preview !== "reading" ? (
            <p id={`${id}-body-empty`} className="text-meta text-foreground-2">
              {emptyWords(from)}
            </p>
          ) : null}
          <FieldDescription id={`${id}-words`} aria-live="polite">
            {preview === "reading"
              ? "Reading what it would say…"
              : preview === "mend"
                ? "No commit of the agent's says more, so these are Mend's own words. Write better ones before you ask."
                : preview === "read"
                  ? "From the agent's own commits, already pushed. Change either before you ask."
                  : "What it would say couldn't be read. Write your own, or leave a field empty for the server's."}
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-base`}>Into</FieldLabel>
          <Input id={`${id}-base`} className="max-w-64 font-mono max-lg:h-11" spellCheck={false} autoCapitalize="off" autoComplete="off" value={base}
            onChange={(e) => {
              edited.current.base = true;
              setBase(e.target.value);
            }} placeholder="the default branch" />
        </Field>
      </FieldGroup>
      {refusal === null ? null : <RefusalAlert refusal={refusal} projectId={projectId} onAllowed={() => setRefusal({ title: "Your login is allowed for this project.", detail: "Ask again.", fix: null, again: false })} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="max-lg:h-11" disabled={pending}>
          {pending ? "Asking GitHub…" : "Ask GitHub for it"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" disabled={pending} onClick={() => onClose(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function PullItem({ pull: p }: { readonly pull: PullRequest }) {
  const warn = p.state === "refused" || p.state === "failed";
  const number = p.number ?? 0;
  const url = p.url ?? "";
  const why = p.why ?? "";
  const name = number > 0 ? `#${number} ${p.title}` : p.title;
  return (
    <li className="grid gap-1 rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {url !== "" ? (
          <a href={url} target="_blank" rel="noreferrer" className="text-row text-foreground underline underline-offset-2">
            {name}
            <span className="sr-only"> (opens GitHub in a new tab)</span>
          </a>
        ) : (
          <span className="text-row text-foreground">{name}</span>
        )}
        <span className={warn ? "text-meta text-warning" : "text-meta text-foreground-2"}>{pullState(p)}</span>
        <span className="ml-auto text-meta text-foreground-2">{since(p.asked_at)}</span>
      </div>
      <p className="font-mono text-meta text-foreground-2">
        {p.head} into {p.base === "" ? "the default branch" : p.base}
      </p>
      {why !== "" && (warn || live(p)) ? <p className="text-meta text-foreground-2">{sentence(why)}</p> : null}
      {p.body === "" ? null : (
        <details className="text-meta text-foreground-2">
          <summary className="cursor-pointer">What it says</summary>
          <p className="mt-1 whitespace-pre-wrap">{p.body}</p>
        </details>
      )}
    </li>
  );
}
