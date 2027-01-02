import { InlineAlert } from "@mend/ui/components/banner";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@mend/ui/components/ui/radio-group";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { keepPreviousData, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { Landing, PullRequest } from "#/api/generated.ts";
import { answerGit, askPullRequest, land, listLandings, listPullRequests, mergePullRequest } from "#/api/routes.ts";
import { useFocusAfterChange, useFocusBack } from "#/components/focus-back.ts";
import { MARKS_DRAWN_IN_LIST, ShownText } from "#/components/marked.tsx";
import { besideMoreWords, noStore, ReadQueue } from "#/lib/change.ts";
import { bodyNote, draftBody, emptyWords, forgeName, forgeOf, going, groupPullRequests, landingState, landRefusal, live, mergeRefusal, movedWords, numbered, partGoing, partPullable, partState, pullable, pullRefusal, pullState, readPreview, type Refusal, requestNoun, shortCommit, wayChoice, waysOf } from "#/lib/landing.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { since } from "#/lib/time.ts";
import { failureWords, sentence } from "#/lib/words.ts";

/**
 * A session's landings and pull requests, on its Change tab (docs/blood-git-logins.md, PR 3 and
 * PR 5). The session's owner lands the change as `mend/<name>` of the project's repository, and
 * asks for a pull request on GitHub, or a merge request on GitLab, from a landing that pushed, with a title and body of their own
 * or the landing commit's; everyone who sees the session reads what came of each. Both lists are
 * read again when an event of a landing or a pull request comes (`refresh`), or the session's
 * landing moves on, and what is shown stays until the new list has come.
 */

const TITLE_MAX = 256;
const BODY_MAX = 60_000;

const landingsQuery = (session: string, refresh: string) => queryOptions({ queryKey: ["landings", session, refresh], queryFn: () => read(listLandings(session)), retry: false, placeholderData: keepPreviousData });

const pullsQuery = (session: string, refresh: string) => queryOptions({ queryKey: ["pull-requests", session, refresh], queryFn: () => read(listPullRequests(session)), retry: false, placeholderData: keepPreviousData });

/** One repository's summary from `ChangeView`, used to show what a multi-repository landing will touch. */
export interface LandingRepoSummary {
  readonly repository: string;
  readonly state: string;
  readonly files: number;
}

/** Files outside every repository, which no landing takes. */
export interface BesideInfo {
  readonly files: ReadonlyArray<string>;
  readonly more?: number | null | undefined;
  readonly cut?: boolean | null | undefined;
}

/** Renders a list of files outside every repository with hidden-character marks. */
function BesideLine({ prefix, beside }: { readonly prefix: string; readonly beside: BesideInfo }) {
  if (beside.files.length === 0) return null;
  const more = besideMoreWords(beside.more, beside.cut);
  return (
    <p className="text-meta text-foreground-2">
      {prefix}{" "}
      {beside.files.map((f, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- fixed list from one server response
        <span key={i}>
          {i === 0 ? null : ", "}
          <span className="font-mono">
            <ShownText text={f} ltr limit={MARKS_DRAWN_IN_LIST} />
          </span>
        </span>
      ))}
      {more}.
    </p>
  );
}

export function LandingPanel({ session, projectId, mine, refresh, ownerName = "", repositories = [], beside = null, onConversation }: { readonly session: string; readonly projectId: string; readonly mine: boolean; readonly refresh: string; readonly ownerName?: string; readonly repositories?: ReadonlyArray<LandingRepoSummary>; readonly beside?: BesideInfo | null; readonly onConversation?: ((landing: string) => void) | undefined }) {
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
  const repoOrder = repositories.length > 0 ? repositories.map((r) => r.repository) : (all.find((l) => (l.parts ?? []).length > 0)?.parts ?? []).map((p) => p.repository);
  const groupedPrs = groupPullRequests(prs, repoOrder);
  const prHeading = prs.every((p) => forgeOf(p) === "gitlab") ? "Merge requests" : prs.some((p) => forgeOf(p) === "gitlab") ? "Pull and merge requests" : "Pull requests";
  return (
    <section aria-labelledby={`${session}-landing`} className="grid gap-3 rounded-xl border bg-card px-4 py-3">
      <h2 id={`${session}-landing`} className="text-row font-semibold text-foreground">
        {mine ? "Land this change" : "Landings"}
      </h2>
      {mine ? <LandForm session={session} projectId={projectId} under={all.find(going) ?? null} unnamedTo={landings.data?.unnamed_to ?? ""} subject={landings.data?.subject ?? ""} repositories={repositories} beside={beside} onAsked={reread} onConversation={onConversation} /> : null}
      {landings.isError ? <p className="text-meta text-warning">{failureWords(failureOf(landings.error), "Reading the landings").title} The landings show when it can be read.</p> : null}
      {pulls.isError ? <p className="text-meta text-warning">{failureWords(failureOf(pulls.error), "Reading the pull requests").title} The pull requests show when they can be read.</p> : null}
      {prs.length === 0 ? null : (
        <div className="grid gap-2">
          <h3 className="text-meta font-medium text-foreground-2">{prHeading}</h3>
          {groupedPrs === null ? (
            <ul className="grid gap-2">
              {prs.map((p) => (
                <PullItem key={p.id} pull={p} session={session} projectId={projectId} mine={mine} onAsked={reread} />
              ))}
            </ul>
          ) : (
            <div className="grid gap-3">
              {groupedPrs.map((g) => (
                <div key={g.repository} className="grid gap-1.5">
                  {g.repository === "" ? null : <h4 className="font-mono text-meta font-semibold text-foreground">{g.repository}</h4>}
                  <ul className="grid gap-2">
                    {g.pulls.map((p) => (
                      <PullItem key={p.id} pull={p} session={session} projectId={projectId} mine={mine} onAsked={reread} />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {all.length === 0 ? null : (
        <div className="grid gap-2">
          <h3 className="text-meta font-medium text-foreground-2">Landings</h3>
          <ul className="grid gap-2">
            {all.map((l) => (
              <LandingItem key={l.id} landing={l} pulls={prs} mine={mine} ownerName={ownerName} session={session} projectId={projectId} canAsk={mine && pullable(l, prs)} noun={prs.length === 0 ? "pull or merge request" : requestNoun(forgeOf(prs[0] ?? {}))} onAsked={reread} />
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

/**
 * What the branch's box says it does: where a landing with no name goes, as the server says it.
 * The branch stays on one line: at a phone's width, "mend/s-" and its id apart read as two things.
 */
function UnnamedTo({ to, target }: { readonly to: string; readonly target: string }) {
  if (to === "") return <>Pushed as mend/ and this name to {target}.</>;
  return (
    <>
      Pushed as mend/ and this name to {target}. Left empty, it goes to <span className="whitespace-nowrap">{to}</span>.
    </>
  );
}

const repoBrief = (r: LandingRepoSummary): string => {
  if (r.state === "gone") return "removed";
  if (r.state === "refused") return "checkpoint refused";
  if (r.state === "making") return "checkpoint being made";
  if (r.files === 0) return "no changes";
  return r.files === 1 ? "1 file" : `${r.files} files`;
};

function LandForm({ session, projectId, under, unnamedTo, subject, repositories, beside, onAsked, onConversation }: { readonly session: string; readonly projectId: string; readonly under: Landing | null; readonly unnamedTo: string; readonly subject: string; readonly repositories: ReadonlyArray<LandingRepoSummary>; readonly beside: BesideInfo | null; readonly onAsked: () => void; readonly onConversation: ((landing: string) => void) | undefined }) {
  const [name, setName] = useState("");
  const [onlyRepo, setOnlyRepo] = useState("");
  // One operation for one (name, repository): a landing asked again after no answer is the same landing.
  const [op, setOp] = useState<{ readonly key: string; readonly id: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [said, setSaid] = useState("");
  const nameId = useId();
  const repoId = useId();
  const several = repositories.length > 1;
  const activeRepo = several && repositories.some((r) => r.repository === onlyRepo) ? onlyRepo : "";
  const target = !several ? "the project's repository" : activeRepo === "" ? "each changed repository" : activeRepo;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const asked = name.trim();
    const key = `${asked}\0${activeRepo}`;
    const id = op !== null && op.key === key ? op.id : newOperation();
    setOp({ key, id });
    setPending(true);
    setRefusal(null);
    setSaid("");
    const r = await land(session, { name: asked, ...(activeRepo === "" ? {} : { repository: activeRepo }) }, id);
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
            <Input id={nameId} className="max-w-64 font-mono max-lg:h-11" spellCheck={false} autoCapitalize="off" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} placeholder={unnamedTo.replace(/^mend\//, "")} aria-describedby={`${nameId}-hint`} />
            {several ? (
              <NativeSelect id={repoId} value={activeRepo} onChange={(e) => setOnlyRepo(e.target.value)} aria-label="Which repositories to land" className="max-lg:h-11">
                <NativeSelectOption value="">All with changes</NativeSelectOption>
                {repositories.map((r) => (
                  <NativeSelectOption key={r.repository} value={r.repository}>
                    {r.repository}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : null}
            <Button type="submit" className="max-lg:h-11" disabled={pending || under !== null} aria-describedby={under === null ? undefined : `${nameId}-under`}>
              {pending ? "Landing…" : "Land"}
            </Button>
          </div>
          <FieldDescription id={`${nameId}-hint`}>
            <UnnamedTo to={unnamedTo} target={target} />
            {/* What a commit it writes is titled, as the server writes it: often the prompt's first words, pushed where others read. */}
            {subject === "" ? null : ` Work left uncommitted is committed as “${subject}”. To change that, rename the session first.`}
          </FieldDescription>
          {several && activeRepo === "" ? (
            <div className="grid gap-1">
              <p className="text-meta text-foreground-2">
                Repositories:{" "}
                {repositories.map((r, i) => (
                  <span key={r.repository}>
                    {i === 0 ? null : ", "}
                    <span className="font-mono text-foreground">{r.repository}</span> ({repoBrief(r)})
                  </span>
                ))}
                .{repositories.some((r) => r.state === "made" && r.files === 0) ? " Unchanged repositories are skipped and need no Git login." : ""}
              </p>
              {beside !== null && beside.files.length > 0 ? <BesideLine prefix="Not landed (in no repository):" beside={beside} /> : null}
            </div>
          ) : null}
          {/* One landing of a session at a time: said before the click, not only refused after. */}
          {under === null ? null : (
            <p id={`${nameId}-under`} className="text-meta text-foreground-2">
              {under.state === "asking" ? (
                // The agent's call waits for the person's answer, which is given on its card.
                <>
                  The agent is asking to push {under.branch}. Answer it in the{" "}
                  {onConversation === undefined ? (
                    "conversation"
                  ) : (
                    <button type="button" onClick={() => onConversation(under.id)} className="rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                      conversation
                    </button>
                  )}{" "}
                  first.
                </>
              ) : (
                <>A landing to {under.branch} is under way. Another can be asked once it ends.</>
              )}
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

function LandingItem({ landing: l, pulls, mine, ownerName, session, projectId, canAsk, noun, onAsked }: { readonly landing: Landing; readonly pulls: ReadonlyArray<PullRequest>; readonly mine: boolean; readonly ownerName: string; readonly session: string; readonly projectId: string; readonly canAsk: boolean; readonly noun: string; readonly onAsked: () => void }) {
  const [asking, setAsking] = useState(false);
  const [askingRepo, setAskingRepo] = useState<string | null>(null);
  const opener = useFocusBack<HTMLButtonElement>();
  const parts = l.parts ?? [];
  const several = parts.length > 0;
  const warn = l.state === "refused" || l.state === "failed" || l.state === "partial";
  const why = l.why ?? "";
  const commit = l.commit ?? "";
  const done = l.done_at ?? "";
  const beside = l.beside ?? [];
  return (
    <li className="grid gap-1 rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-meta text-foreground">{l.branch}</span>
        <span className={warn ? "text-meta text-warning" : "text-meta text-foreground-2"}>
          {/* An agent's call waits for its person's answer: said in the console's words, not the server's. */}
          {l.state === "asking" ? (mine ? "Waiting for your answer: the agent wants to push this." : `Waiting for ${ownerName === "" ? "the owner" : ownerName} to answer.`) : landingState(l)}
          {going(l) && l.state !== "asking" ? " …" : ""}
        </span>
        <span className="ml-auto text-meta text-foreground-2">{since(done !== "" ? done : l.asked_at)}</span>
      </div>
      {l.state === "partial" ? <p className="text-meta text-foreground-2">Some repositories pushed and others didn't. Land again to push only the rest.</p> : null}
      {why !== "" && !going(l) && l.state !== "pushed" && !several ? (
        <p className="text-meta text-foreground-2">
          {sentence(why)}
          {l.state === "failed" ? " Land again to try again." : ""}
        </p>
      ) : null}
      {why !== "" && several && l.state !== "pushed" && l.state !== "partial" && !going(l) ? <p className="text-meta text-foreground-2">{sentence(why)}</p> : null}
      {!several && commit !== "" ? (
        <p className="text-meta text-foreground-2">
          Commit <span className="font-mono">{shortCommit(commit)}</span>
          {l.mend_commit === true ? ", which Mend wrote for the work left uncommitted" : ", the agent's own"}
          {l.repository === undefined || l.repository === "" ? "." : `, to ${l.repository}.`}
        </p>
      ) : null}
      {several ? (
        <ul aria-label="Repositories in this landing" className="mt-1 grid divide-y border-t">
          {parts.map((part) => {
            const pWarn = part.state === "refused" || part.state === "failed";
            const pWhy = part.why ?? "";
            const pCommit = part.commit ?? "";
            const pCanAsk = mine && partPullable(l, part, pulls);
            const pOpen = askingRepo === part.repository;
            return (
              <li key={part.repository} className="grid gap-1 py-2 first:pt-2 last:pb-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-mono text-meta font-medium text-foreground">{part.repository}</span>
                  <span className={part.state === "failed" ? "text-meta text-destructive" : pWarn ? "text-meta text-warning" : "text-meta text-foreground-2"}>
                    {partState(part)}
                    {partGoing(part) ? " …" : ""}
                  </span>
                  {pCommit !== "" ? (
                    <span className="text-meta text-foreground-2">
                      Commit <span className="font-mono">{shortCommit(pCommit)}</span>
                      {part.mend_commit === true ? " (Mend commit)" : " (agent's commit)"}
                    </span>
                  ) : null}
                </div>
                {pWhy !== "" && !partGoing(part) && part.state !== "pushed" && part.state !== "nothing" ? <p className="text-meta text-foreground-2">{sentence(pWhy)}</p> : null}
                {pCanAsk && !pOpen ? (
                  <div className="pt-0.5">
                    <Button variant="outline" size="sm" className="max-lg:h-11" aria-label={`Open a ${noun} for ${part.repository}…`} onClick={() => setAskingRepo(part.repository)}>
                      Open a {noun}…
                    </Button>
                  </div>
                ) : null}
                {pOpen ? (
                  <PullForm
                    session={session}
                    projectId={projectId}
                    landing={l}
                    repository={part.repository}
                    noun={noun}
                    onClose={(asked) => {
                      setAskingRepo(null);
                      if (asked) onAsked();
                    }}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {beside.length > 0 ? (
        <div className={several ? "border-t pt-2" : undefined}>
          <BesideLine prefix="Not landed (in no repository):" beside={{ files: beside, more: l.beside_more, cut: l.beside_cut }} />
        </div>
      ) : null}
      {canAsk && !asking ? (
        <div>
          <Button ref={opener.ref} variant="outline" size="sm" className="max-lg:h-11" onClick={() => setAsking(true)}>
            Open a {noun}…
          </Button>
        </div>
      ) : null}
      {asking ? (
        <PullForm
          session={session}
          projectId={projectId}
          landing={l}
          noun={noun}
          onClose={(asked) => {
            // Back to where the form was asked from, once it is drawn again.
            if (!asked) opener.back();
            setAsking(false);
            if (asked) onAsked();
          }}
        />
      ) : null}
    </li>
  );
}

function PullForm({ session, projectId, landing, repository = "", noun, onClose }: { readonly session: string; readonly projectId: string; readonly landing: Landing; readonly repository?: string; readonly noun: string; readonly onClose: (asked: boolean) => void }) {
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
  // Which forge the ask goes to, once the preview says: the Git login that would make it decides.
  const [to, setTo] = useState<"github" | "gitlab" | null>(null);
  const id = useId();
  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    let open = true;
    // The preview takes one of the person's diff slots on the server: a busy one is read again.
    void new ReadQueue(1).run(() => readPreview(session, landing.id, "", repository)).then((r) => {
      if (!open) return;
      if (r.ok) {
        if (!edited.current.title) setTitle(r.data.title);
        if (!edited.current.body) setBody(r.data.body);
        if (!edited.current.base) setBase(r.data.base ?? "");
        setFrom(r.data.from === "mend" ? "mend" : "commits");
        if (r.data.forge === "github" || r.data.forge === "gitlab") setTo(r.data.forge);
        setPreview(r.data.from === "mend" ? "mend" : "read");
      } else {
        setPreview("failed");
        setRefusal(pullRefusal(r.failure));
      }
    });
    return () => {
      open = false;
    };
  }, [session, landing.id, repository]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // A description left out gets the server's words; one sent as "" goes with none.
    const sent = draftBody(body, preview === "read" || preview === "mend", edited.current.body);
    const draft = { landing: landing.id, ...(repository === "" ? {} : { repository }), base: base.trim(), title: title.trim(), ...(sent === undefined ? {} : { body: sent }) };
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
    <form onSubmit={(e) => void submit(e)} noValidate aria-label={repository === "" ? `A ${to === null ? noun : requestNoun(to)} from ${landing.branch}` : `A ${to === null ? noun : requestNoun(to)} for ${repository} from ${landing.branch}`} className="mt-2 grid gap-3 border-t pt-3">
      {to === null ? null : (
        <p className="text-row text-foreground">
          {repository === "" ? `It goes to ${forgeName(to)}, as a ${requestNoun(to)}.` : `For ${repository}: it goes to ${forgeName(to)}, as a ${requestNoun(to)}.`}
        </p>
      )}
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
              {bodyNote(from, preview !== "read" && preview !== "mend" && !edited.current.body)}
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
          {pending ? "Asking…" : "Ask for it"}
        </Button>
        <Button type="button" variant="outline" className="max-lg:h-11" disabled={pending} onClick={() => onClose(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function PullItem({ pull: p, session, projectId, mine, onAsked }: { readonly pull: PullRequest; readonly session: string; readonly projectId: string; readonly mine: boolean; readonly onAsked: () => void }) {
  const warn = p.state === "refused" || p.state === "failed";
  const number = p.number ?? 0;
  const url = p.url ?? "";
  const why = p.why ?? "";
  const mergeWhy = p.merge_why ?? "";
  const forge = forgeOf(p);
  const name = number > 0 ? `${numbered(forge, number)} ${p.title}` : p.title;
  return (
    <li className="grid gap-1 rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {url !== "" ? (
          <a href={url} target="_blank" rel="noreferrer" className="text-row text-foreground underline underline-offset-2">
            {name}
            <span className="sr-only"> (opens {forgeName(forge)} in a new tab)</span>
          </a>
        ) : (
          <span className="text-row text-foreground">{name}</span>
        )}
        <span className={warn ? "text-meta text-warning" : "text-meta text-foreground-2"}>
          {pullState(p)}
          {p.state === "merging" ? " …" : ""}
        </span>
        <span className="ml-auto text-meta text-foreground-2">{since(p.asked_at)}</span>
      </div>
      <p className="font-mono text-meta text-foreground-2">
        {p.head} into {p.base === "" ? "the default branch" : p.base}
      </p>
      {/* Someone pushed to the branch since the session's last landing: what it holds now isn't only the session's. */}
      {(p.pushed_since ?? "") !== "" && live(p) ? <p className="text-meta text-warning">{sentence(p.pushed_since ?? "")}</p> : null}
      {/* Why the last merge asked wasn't done: kept until another is asked, whatever the forge says meanwhile. */}
      {mergeWhy !== "" && p.state === "open" ? <p className="text-meta text-warning">Not merged: {sentence(mergeWhy)}</p> : null}
      {why !== "" && (warn || live(p)) ? <p className="text-meta text-foreground-2">{sentence(why)}</p> : null}
      {mine && p.state === "open" ? <MergeControl session={session} projectId={projectId} pull={p} onAsked={onAsked} /> : null}
      {p.body === "" ? null : (
        <details className="text-meta text-foreground-2">
          <summary className="cursor-pointer">What it says</summary>
          <p className="mt-1 whitespace-pre-wrap">{p.body}</p>
        </details>
      )}
    </li>
  );
}

/**
 * Merging an open pull request on GitHub, or merge request on GitLab, the session's owner alone (docs/blood-git-logins.md,
 * PR 6): only the ways its repository allows (`methods`), never one picked for them when there are
 * several; with the head they saw (`head_sha`); after a confirmation that names it, its base and
 * the way, since Mend can't undo a merge. A head that moved since is read again, and said.
 */
function MergeControl({ session, projectId, pull: p, onAsked }: { readonly session: string; readonly projectId: string; readonly pull: PullRequest; readonly onAsked: () => void }) {
  const ways = waysOf(p);
  const methods = ways.map((w) => w.way);
  const wordsOf = (way: string): string => ways.find((w) => w.way === way)?.words ?? way;
  const forge = forgeOf(p);
  const head = p.head_sha ?? "";
  const [chosen, setChosen] = useState<string | null>(null);
  // What the confirmation shows, copied when it opens: the very pull request, head, base and way
  // the person reads there are what is sent, whatever a read of the list brings meanwhile.
  const [shown, setShown] = useState<{ readonly pull: PullRequest; readonly head: string; readonly base: string; readonly method: string } | null>(null);
  const [op, setOp] = useState<{ readonly key: string; readonly id: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<(Refusal & { readonly reread: boolean }) | null>(null);
  // The pull request as it was when a merge was refused as moved: what changed is said once it is read again.
  const [seen, setSeen] = useState<PullRequest | null>(null);
  // Merged, this control goes once the list is read again (`state` is no longer open): focus goes
  // to the landing's section then, not to a button about to go (`useFocusAfterChange`).
  const after = useFocusAfterChange<HTMLButtonElement>();
  const opener = after.ref;
  const id = useId();
  // One way allowed needs no choice; none read yet leaves it to the server, which reads them first.
  // A way chosen that a read of the list no longer allows is no choice.
  const method = methods.length === 1 ? (methods[0] ?? "") : methods.length === 0 ? "" : chosen !== null && methods.includes(chosen) ? chosen : null;
  const number = p.number ?? 0;
  const what = number > 0 ? numbered(forge, number) : `this ${requestNoun(forge)}`;
  const repoName = p.repository_name ?? "";

  const merge = async (asked: { readonly pull: PullRequest; readonly head: string; readonly method: string }) => {
    // The copy the confirmation showed, never the live pull request.
    const key = `${asked.pull.id}:${asked.method}:${asked.head}`;
    const opId = op !== null && op.key === key ? op.id : newOperation();
    setOp({ key, id: opId });
    setPending(true);
    setRefusal(null);
    setSeen(null);
    const r = await mergePullRequest(session, { pull: asked.pull.id, method: asked.method, head: asked.head }, opId);
    setPending(false);
    if (r.ok) {
      setOp(null);
      after.leave();
      onAsked();
      return;
    }
    const why = mergeRefusal(r.failure);
    if (!why.again) setOp(null);
    if (r.failure.kind === "refused" && r.failure.code === "moved") setSeen(asked.pull);
    setRefusal(why);
    if (why.reread) onAsked();
    requestAnimationFrame(() => opener.current?.focus());
  };

  const changed = seen === null ? "" : movedWords(seen, p);
  return (
    <div className="mt-1 grid gap-2 border-t pt-2">
      {methods.length > 1 ? (
        <div className="grid gap-1">
          <p id={`${id}-how`} className="text-meta font-medium text-foreground-2">
            How to merge it
          </p>
          <RadioGroup value={chosen ?? ""} onValueChange={(v) => setChosen(String(v))} aria-labelledby={`${id}-how`}>
            {methods.map((m) => (
              <label key={m} className="flex min-h-9 items-center gap-2 text-row text-foreground max-lg:min-h-11">
                <RadioGroupItem value={m} />
                {wayChoice(wordsOf(m))}
              </label>
            ))}
          </RadioGroup>
        </div>
      ) : methods.length === 1 ? (
        <p className="text-meta text-foreground-2">Its repository allows one way: {wordsOf(methods[0] ?? "")}.</p>
      ) : (
        <p className="text-meta text-foreground-2">{forgeName(forge)} hasn't said yet which ways its repository allows. Mend reads them before it merges, and asks you to choose if there are several.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button ref={opener} variant="outline" size="sm" className="max-lg:h-11" disabled={pending || method === null || head === ""} aria-describedby={method === null ? `${id}-choose` : head === "" ? `${id}-unread` : undefined} onClick={() => {
          if (method === null) return;
          after.arm();
          setShown({ pull: p, head, base: p.base, method });
        }}>
          {pending ? `Asking ${forgeName(forge)}…` : `Merge ${what}…`}
        </Button>
        {method === null ? (
          <span id={`${id}-choose`} className="text-meta text-foreground-2">
            Choose how first.
          </span>
        ) : null}
        {head === "" ? (
          <span id={`${id}-unread`} className="text-meta text-foreground-2">
            Its head hasn't been read from {forgeName(forge)} yet.
          </span>
        ) : null}
      </div>
      {refusal === null ? null : (
        <RefusalAlert
          refusal={changed === "" ? refusal : { ...refusal, detail: `${changed} ${refusal.detail}` }}
          projectId={projectId}
          onAllowed={() => setRefusal({ title: "Your login is allowed for this project.", detail: "Merge again.", fix: null, again: false, reread: false })}
        />
      )}
      <AlertDialog
        open={shown !== null}
        onOpenChange={(open) => {
          if (open) return;
          setShown(null);
          requestAnimationFrame(() => opener.current?.focus());
        }}
      >
        {shown === null ? null : (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Merge {what} into {shown.base}
                {repoName === "" ? "" : ` in ${repoName}`}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                “{shown.pull.title}” goes into {shown.base} on {forgeName(forge)}{shown.method === "" ? "" : `, ${wordsOf(shown.method)}`}, as its head {shortCommit(shown.head)} was when you looked. Mend can't undo a merge.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {(shown.pull.pushed_since ?? "") === "" ? null : <p className="text-row text-warning">{sentence(shown.pull.pushed_since ?? "")}</p>}
            {/* Changed under the open dialog: what it says is no longer so, and nothing is merged from it. */}
            {changedSince(shown, p) === "" ? null : (
              <p role="alert" className="text-row text-warning">
                {changedSince(shown, p)} Close this and look again.
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={changedSince(shown, p) !== ""}
                onClick={() => {
                  const asked = shown;
                  setShown(null);
                  void merge(asked);
                }}
              >
                Merge {what}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}

/** What changed on a pull request since a confirmation showed it: its state, base or head. */
const changedSince = (shown: { readonly pull: PullRequest; readonly head: string; readonly base: string }, now: PullRequest): string => {
  if (now.state !== shown.pull.state) return `It is ${pullState(now).toLowerCase()} now.`;
  if (now.base !== shown.base) return `It goes into ${now.base} now, not ${shown.base}.`;
  const head = now.head_sha ?? "";
  if (head !== shown.head) return `Its head is ${shortCommit(head)} now, not ${shortCommit(shown.head)}.`;
  return "";
};
