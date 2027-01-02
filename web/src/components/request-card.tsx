import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@mend/ui/components/ui/radio-group";
import { TriangleAlertIcon } from "lucide-react";
import { type FormEvent, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { AnswerDraft } from "#/api/generated.ts";
import { answerRequest } from "#/api/routes.ts";
import { Mark, MARKS_DRAWN_IN_LIST, Shown, ShownText } from "#/components/marked.tsx";
import { besideMoreWords } from "#/lib/change.ts";
import type { Landed, PublishAsk, Request } from "#/lib/conversation.ts";
import { shortCommit } from "#/lib/landing.ts";
import { pathParts } from "#/lib/marks.ts";
import { BASE_DEFAULT_UNREAD, baseDefaultUnread, baseNotDefault, commitsWords, descriptionWords, filesCount, firstMarks, forgeRunsCount, forgeRunsWords, linksUnknownWords, moreWords, noAnswerWords, notifiesWords, opensPull, publishOutcome, type PublishPart, savedAt, saysNothingCame, sharedLogin, yesWords } from "#/lib/publish.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * What the agent asked of its person, where it asked it (main's `request-card.tsx`): an approval,
 * approved once, for the session, or denied; or questions, each answered by a choice or in words.
 * Only the session's owner answers; anyone else reads that it waits for them. The answer goes under
 * one operation id while it is unchanged (docs/blood-api.md), and one that wasn't sent is kept.
 * Once answered, or withdrawn, the card says how.
 */

const DECISIONS: Readonly<Record<string, string>> = {
  accept: "Approved once.",
  accept_for_session: "Approved for the rest of the session.",
  decline: "Denied.",
  cancel: "Cancelled.",
};

/** What became of a request that is no longer open, in words. */
export const requestOutcome = (r: Request): string | null => {
  if (r.answer !== null) {
    if (r.answer.by === "server") return r.answer.reason === undefined || r.answer.reason === "" ? "Nobody answered in time." : `Nobody answered in time: ${r.answer.reason}`;
    if (r.answer.decision !== undefined && r.answer.decision !== "") return DECISIONS[r.answer.decision] ?? `Answered: ${r.answer.decision}.`;
    return "Answered.";
  }
  if (r.closed !== null) return r.closed === "" ? "The request was withdrawn." : `The request was withdrawn: ${r.closed}`;
  return null;
};

/**
 * What a failed answer says. A refusal is the server's word that it did not take the answer (one
 * that no longer waits was answered or withdrawn meanwhile). With no answer at all, the server may
 * have taken it and the agent may be acting on it, so the words don't say otherwise: trying again
 * is safe, as it goes under the same operation id and the server acts once.
 */
export const answerWords = (f: Parameters<typeof failureWords>[0], approval: boolean, publish = false): Words => {
  if (f.kind === "refused" && f.status === 409) return { title: "The request no longer waits.", detail: f.message === "" ? "It was answered, or withdrawn, before your answer arrived." : sentence(f.message) };
  if (f.kind === "unreachable" || (f.kind === "refused" && (f.status === 502 || f.status === 504))) {
    return { title: "Mend doesn't know whether your answer arrived.", detail: "The server didn't answer. Trying again is safe: the server takes an answer once." };
  }
  const refused = failureWords(f, "Sending the answer");
  return { title: "Your answer wasn't sent.", detail: `${refused.detail}${publish ? " Nothing was pushed. Try again, or Don't." : approval ? " Nothing ran. Try again, or Deny." : " Your answer is kept here."}` };
};

/**
 * Drawn again only when what it shows changes: a long ask to publish (10,000 files, a description
 * of 65,536 characters) isn't worked out again for each piece of text the turn streams.
 */
export const RequestCard = memo(function RequestCard({ sessionId, request, owner, ownerName, landed, onSeeChange }: { readonly sessionId: string; readonly request: Request; readonly owner: boolean; readonly ownerName: string; readonly landed?: Landed | undefined; readonly onSeeChange?: ((checkpoint: number, savedAt: string) => void) | undefined }) {
  if (request.kind === "publish") {
    // A yes is for exactly what was shown: an ask the page can't read (none sent, a newer shape) is
    // never answered by the ordinary approval card, whose yes would push what nobody saw.
    if (request.publish === null) return <UnreadablePublish sessionId={sessionId} request={request} owner={owner} ownerName={ownerName} />;
    return <PublishCard sessionId={sessionId} request={request} publish={request.publish} landed={landed} owner={owner} ownerName={ownerName} onSeeChange={onSeeChange} />;
  }
  const outcome = requestOutcome(request);
  return (
    <section aria-label={request.ask === "question" ? "The agent's question" : "The agent asks to go on"} className="grid gap-3 rounded-xl border bg-card px-4 py-3 shadow-card">
      <div>
        <p className="text-row font-semibold text-foreground">{request.ask === "question" ? "The agent has a question" : "The agent asks first"}</p>
        {/* A question's own words are its questions, below: an agent's title for one is a field's name ("questions"). */}
        {request.title === "" || request.ask === "question" ? null : <p className="mt-1 font-mono text-sm break-words whitespace-pre-wrap text-foreground">{request.title}</p>}
        {request.reason === "" ? null : <p className="mt-1 text-row text-foreground-2">{sentence(request.reason)}</p>}
      </div>
      {outcome !== null ? (
        <>
          {request.ask === "question" ? <Asked request={request} /> : null}
          <p className="text-row text-foreground-2">{outcome}</p>
        </>
      ) : !owner ? (
        <p className="text-row text-foreground-2">Waiting for {ownerName} to answer.</p>
      ) : request.ask === "question" ? (
        <Questions sessionId={sessionId} request={request} />
      ) : (
        <Approval sessionId={sessionId} request={request} />
      )}
    </section>
  );
});

/** What was asked and what was chosen, kept on a question's card once it is answered. */
function Asked({ request }: { readonly request: Request }) {
  const answers = request.answer?.answers ?? [];
  if (request.questions.length === 0) return null;
  return (
    <dl className="grid gap-2">
      {request.questions.map((q) => {
        const chosen = answers.find((a) => a.question === q.id || a.question === q.text)?.answer ?? "";
        return (
          <div key={q.id}>
            <dt className="text-row text-foreground">
              {(q.header ?? "") === "" ? null : <span className="font-medium">{q.header}: </span>}
              {q.text}
            </dt>
            <dd className="text-row text-foreground-2">{chosen === "" ? "No answer given." : chosen}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Sends an answer, under one operation id while it is the same answer. */
const useAnswer = (sessionId: string, approval: boolean, publish = false) => {
  const [sent, setSent] = useState<{ readonly key: string; readonly op: string } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const answer = async (draft: AnswerDraft) => {
    const key = JSON.stringify(draft);
    const op = sent !== null && sent.key === key ? sent.op : newOperation();
    setSent({ key, op });
    setPending(draft.decision ?? "answer");
    setFailure(null);
    const r = await answerRequest(sessionId, draft, op);
    setPending(null);
    if (!r.ok) setFailure(answerWords(r.failure, approval, publish));
  };
  return { answer, pending, failure };
};

function Approval({ sessionId, request }: { readonly sessionId: string; readonly request: Request }) {
  const { answer, pending, failure } = useAnswer(sessionId, true);
  return (
    <div className="grid gap-2">
      {failure === null ? null : (
        <InlineAlert title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "accept" })}>
          {pending === "accept" ? "Approving…" : "Approve once"}
        </Button>
        <Button variant="outline" className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "accept_for_session" })}>
          {pending === "accept_for_session" ? "Approving…" : "Always allow in this session"}
        </Button>
        <Button variant="ghost" className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "decline" })}>
          {pending === "decline" ? "Denying…" : "Deny"}
        </Button>
      </div>
    </div>
  );
}

/** "Something else": a choice of the person's own words. */
const OTHER = "\u0000other";

function Questions({ sessionId, request }: { readonly sessionId: string; readonly request: Request }) {
  const { answer, pending, failure } = useAnswer(sessionId, false);
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [words, setWords] = useState<Readonly<Record<string, string>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const valueOf = (qid: string, hasOptions: boolean): string => {
    const p = picked[qid] ?? "";
    return !hasOptions || p === OTHER ? (words[qid] ?? "").trim() : p;
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const answers = request.questions.map((q) => ({ question: q.id, answer: valueOf(q.id, (q.options ?? []).length > 0) }));
    if (answers.some((a) => a.answer === "")) {
      setProblem(request.questions.length === 1 ? "Pick an answer, or write one." : "Answer each question.");
      return;
    }
    setProblem(null);
    void answer({ request: request.id, answers });
  };
  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      {request.questions.map((q) => {
        const options = q.options ?? [];
        const inputId = `answer-${request.id}-${q.id}`;
        return (
          <fieldset key={q.id} className="grid gap-2">
            <legend className="text-row text-foreground">
              {q.header === undefined || q.header === "" ? null : <span className="mr-1 font-semibold">{q.header}:</span>}
              {q.text}
            </legend>
            {options.length === 0 ? null : (
              <RadioGroup value={picked[q.id] ?? ""} onValueChange={(v) => setPicked({ ...picked, [q.id]: String(v) })} aria-label={q.text}>
                {[...options, OTHER].map((o) => (
                  <label key={o} className="flex min-h-9 items-center gap-2 text-row text-foreground max-lg:min-h-11">
                    <RadioGroupItem value={o} />
                    {o === OTHER ? "Something else" : o}
                  </label>
                ))}
              </RadioGroup>
            )}
            {options.length === 0 || picked[q.id] === OTHER ? (
              <Field>
                <FieldLabel htmlFor={inputId} className="sr-only">
                  Your answer
                </FieldLabel>
                <Input id={inputId} value={words[q.id] ?? ""} onChange={(e) => setWords({ ...words, [q.id]: e.target.value })} placeholder="Your answer" />
              </Field>
            ) : null}
          </fieldset>
        );
      })}
      {problem === null ? null : <p className="text-row text-destructive">{problem}</p>}
      {failure === null ? null : (
        <InlineAlert title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
      <div>
        <Button type="submit" className="max-lg:h-11" disabled={pending !== null}>
          {pending !== null ? "Sending…" : "Send answer"}
        </Button>
      </div>
    </form>
  );
}

/** Something of the agent's, or the server's, in mono: a branch, a login, a commit. A short one stays on one line. */
const Mono = ({ children, short = false }: { readonly children: ReactNode; readonly short?: boolean }) => <code className={`rounded-sm bg-muted px-1.25 py-px font-mono text-meta text-foreground ${short ? "whitespace-nowrap" : "break-words"}`}>{children}</code>;

/** How many of a long list of files are drawn in the card: the rest are in the change. */
const FILES_DRAWN = 500;

/**
 * The agent asks to publish (docs/blood-git-logins.md, 8): to push a branch, or open a pull
 * request, with the owner's own Git login. It says exactly what a yes publishes: the branch, where,
 * under whose login, the change as it was saved; the files its host may run with the repository's
 * secrets, set apart first; for a pull request its words exactly as the host will get them; the
 * files. Each hidden character is marked. A yes is for exactly that; each is asked on its own, so
 * there is no "always". Once answered, it says what came of the push.
 */
function PublishCard({ sessionId, request, publish: p, landed, owner, ownerName, onSeeChange }: { readonly sessionId: string; readonly request: Request; readonly publish: PublishAsk; readonly landed: Landed | undefined; readonly owner: boolean; readonly ownerName: string; readonly onSeeChange: ((checkpoint: number, savedAt: string) => void) | undefined }) {
  const outcome = publishOutcome(request, p, landed);
  const pull = opensPull(p);
  const parts = p.parts ?? [];
  const several = parts.length > 0;
  const skipped = p.skipped ?? [];
  const beside = p.beside ?? [];
  const besideMore = besideMoreWords(p.beside_more, p.beside_cut);
  const marks = useMemo(() => firstMarks(p), [p]);
  const runs = p.forge_runs ?? [];
  const runsCount = forgeRunsCount(p);
  const runsMore = runsCount - runs.length;
  const unknown = p.forge_runs_unknown === true;
  const commits = commitsWords(p);
  const earlier = p.earlier ?? [];
  const notifies = p.notifies ?? [];
  const links = p.links ?? [];
  const commonLogin = several ? sharedLogin(parts) : null;

  // The ask can end while it is open here: answered in another tab, or its turn ended. Its buttons
  // go; focus, if it was on them, goes to what the ask came to, not to the page's start.
  const onButtons = useRef(false);
  const said = useRef<HTMLParagraphElement>(null);
  const ended = outcome !== null;
  useEffect(() => {
    if (!ended || !onButtons.current) return;
    onButtons.current = false;
    if (document.activeElement === null || document.activeElement === document.body) said.current?.focus({ preventScroll: true });
  }, [ended]);

  const loginSpan = (who: string) =>
    who === "" ? null : owner ? (
      <>
        under your Git login <Mono short>{who}</Mono>,{" "}
      </>
    ) : (
      <>
        under the Git login <Mono short>{who}</Mono> of {ownerName},{" "}
      </>
    );
  // A repository on the server's own disk takes no Git login: then none is named.
  const login = loginSpan(several ? (commonLogin ?? "") : p.login);
  const at = savedAt(p.saved_at);
  const saved = several ? (
    <>with the change {at === "" ? "as it was saved" : `saved at ${at}`}.</>
  ) : (
    <>
      with the change {at === "" ? "as it was saved" : `saved at ${at}`} (commit <Mono short>{shortCommit(p.commit)}</Mono>).
    </>
  );
  return (
    // Found by its landing, and focused, when the change view sends the person back to answer it.
    <section id={`publish-${p.landing}`} tabIndex={-1} aria-label={pull ? "The agent asks to open a pull request" : "The agent asks to push a branch"} className="grid min-w-0 gap-3 rounded-xl border bg-card px-4 py-3 shadow-card outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <p className="text-row text-foreground">
        {pull ? (
          <>
            <strong className="font-semibold">The agent wants to open a pull request</strong> on <bdi dir="ltr">{p.repository}</bdi>, from <Mono><ShownText text={p.branch} ltr limit={MARKS_DRAWN_IN_LIST} /></Mono> into <Mono><ShownText text={p.base ?? ""} ltr limit={MARKS_DRAWN_IN_LIST} /></Mono>
            {baseDefaultUnread(p) ? <strong className="font-semibold"> ({BASE_DEFAULT_UNREAD})</strong> : null}
            {baseNotDefault(p) ? (
              <strong className="font-semibold">
                {" "}
                (not the default branch, <Mono><ShownText text={p.base_default ?? ""} ltr limit={MARKS_DRAWN_IN_LIST} /></Mono>)
              </strong>
            ) : null}
            , {login}
            {saved}
          </>
        ) : several ? (
          <>
            <strong className="font-semibold">The agent wants to push</strong> <Mono><ShownText text={p.branch} ltr limit={MARKS_DRAWN_IN_LIST} /></Mono> to {parts.length === 1 ? "1 repository" : `${parts.length} repositories`}, {login}
            {saved}
          </>
        ) : (
          <>
            <strong className="font-semibold">The agent wants to push</strong> <Mono><ShownText text={p.branch} ltr limit={MARKS_DRAWN_IN_LIST} /></Mono> to <bdi dir="ltr">{p.repository}</bdi>, {login}
            {saved}
          </>
        )}
      </p>
      {several ? (
        <div className="grid gap-3">
          {onSeeChange === undefined ? null : (
            <div className="flex justify-end">
              <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => onSeeChange(p.checkpoint, p.saved_at)}>
                See the change
              </Button>
            </div>
          )}
          <div className="grid divide-y border-t">
            {parts.map((part) => (
              <PublishPartSection key={part.name} part={part} showLogin={commonLogin === null} owner={owner} ownerName={ownerName} />
            ))}
          </div>
          {skipped.length === 0 ? null : (
            <p className="text-meta text-foreground-2">
              <span className="font-medium text-foreground">Unchanged or removed (not pushed):</span>{" "}
              {skipped.map((s, i) => (
                // oxlint-disable-next-line react/no-array-index-key -- fixed list from one ask
                <span key={i}>
                  {i === 0 ? null : ", "}
                  <ShownText text={s} limit={MARKS_DRAWN_IN_LIST} />
                </span>
              ))}
              .
            </p>
          )}
        </div>
      ) : (
        <>
          {runs.length === 0 && !unknown ? null : (
            // What a push may set off, apart from the rest and first: found over every file, not only those the ask lists.
            <div role="group" aria-label="Files the host may run" className="grid gap-1.5 rounded-md border border-warning/60 bg-warning/5 px-3 py-2">
              <p className="flex gap-2 text-row font-semibold text-foreground">
                <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                {unknown ? linksUnknownWords(p.repository) : forgeRunsWords(p.repository, runsCount)}
              </p>
              {runs.length === 0 ? null : (
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too
                <ul tabIndex={0} aria-label="The files the host may run" className="grid max-h-40 gap-0.5 overflow-y-auto pl-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                  {runs.slice(0, FILES_DRAWN).map((f) => (
                    <li key={f.path_hex ?? f.path} className="font-mono text-meta break-words text-foreground">
                      <Shown parts={pathParts(f.path, f.path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} />
                    </li>
                  ))}
                  {runsMore > 0 || runs.length > FILES_DRAWN ? <li className="text-meta text-foreground-2">And {(runsCount - Math.min(runs.length, FILES_DRAWN)).toLocaleString("en")} more.</li> : null}
                </ul>
              )}
            </div>
          )}
          {commits === null ? null : earlier.length === 0 ? (
            <p className="text-row text-foreground">{commits}</p>
          ) : (
            // A file an earlier commit holds goes with the push, though the change as a whole doesn't show it.
            <div role="group" aria-label="Files earlier commits hold" className="grid gap-1.5 rounded-md border border-warning/60 bg-warning/5 px-3 py-2">
              <p className="flex gap-2 text-row font-semibold text-foreground">
                <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                {commits}
              </p>
              {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too */}
              <ul tabIndex={0} aria-label="The files earlier commits hold" className="grid max-h-40 gap-0.5 overflow-y-auto pl-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                {earlier.slice(0, FILES_DRAWN).map((e, i) => (
                  // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
                  <li key={i} className="font-mono text-meta break-words text-foreground">
                    <ShownText text={e} ltr limit={MARKS_DRAWN_IN_LIST} />
                  </li>
                ))}
                {p.earlier_cut === true || earlier.length > FILES_DRAWN ? <li className="text-meta text-foreground-2">And more.</li> : null}
              </ul>
            </div>
          )}
          {pull ? (
            <>
              <div className="grid gap-1">
                <p className="text-row font-semibold text-foreground">Title</p>
                <Raw label="The title" text={p.title ?? ""} />
              </div>
              <div className="grid gap-1">
                <p className="text-row text-foreground">
                  <span className="font-semibold">Description</span>, {descriptionWords(p.repository)}
                </p>
                {(p.body ?? "") === "" ? <p className="text-row text-foreground-2">None.</p> : <Raw label="The description" text={p.body ?? ""} />}
              </div>
              {notifies.length === 0 ? null : (
                // Whom what goes out would notify, or what it would close: a pull request's text and, for either, the pushed commits' messages.
                <p className="text-row text-foreground">
                  <span className="font-semibold">{notifiesWords(p)}</span>{" "}
                  {notifies.map((n, i) => (
                    // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
                    <span key={i}>
                      {i === 0 ? null : ", "}
                      <ShownText text={n} limit={MARKS_DRAWN_IN_LIST} />
                    </span>
                  ))}
                  {moreWords(p.notifies_count, notifies.length)}
                </p>
              )}
              {links.length === 0 ? null : (
                <div className="grid gap-1">
                  <p className="text-row font-semibold text-foreground">Its links go to:</p>
                  <ul className="grid gap-0.5 text-row text-foreground">
                    {links.map((l, i) => (
                      // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
                      <li key={i} className="break-words">
                        {l.image === true ? "An image, " : null}“<ShownText text={l.words} limit={MARKS_DRAWN_IN_LIST} />” →{" "}
                        <span className="font-mono text-meta">
                          <ShownText text={l.address} ltr limit={MARKS_DRAWN_IN_LIST} />
                        </span>
                      </li>
                    ))}
                    {moreWords(p.links_count, links.length) === "" ? null : <li>{moreWords(p.links_count, links.length).replace(/^, /, "")}</li>}
                  </ul>
                </div>
              )}
            </>
          ) : null}
          {pull || notifies.length === 0 ? null : (
            // Whom what goes out would notify, or what it would close: a pull request's text and, for either, the pushed commits' messages.
            <p className="text-row text-foreground">
              <span className="font-semibold">{notifiesWords(p)}</span>{" "}
              {notifies.map((n, i) => (
                // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
                <span key={i}>
                  {i === 0 ? null : ", "}
                  <ShownText text={n} limit={MARKS_DRAWN_IN_LIST} />
                </span>
              ))}
              {moreWords(p.notifies_count, notifies.length)}
            </p>
          )}
          <FileList files={p.files} total={filesCount(p)} cut={p.cut === true} checkpoint={p.checkpoint} at={p.saved_at} onSeeChange={onSeeChange} />
        </>
      )}
      {beside.length === 0 ? null : (
        <p className="text-meta text-foreground-2">
          <span className="font-medium text-foreground">Not landed (files in no repository):</span>{" "}
          {beside.map((b, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- fixed list from one ask
            <span key={i}>
              {i === 0 ? null : ", "}
              <span className="font-mono">
                <ShownText text={b} ltr limit={MARKS_DRAWN_IN_LIST} />
              </span>
            </span>
          ))}
          {besideMore}.
        </p>
      )}
      {marks.char === null && marks.byte === null ? null : (
        // What a mark is, by one this ask holds: never one that sends a person looking for it.
        <p className="text-meta text-foreground-2">
          {marks.char === null ? null : (
            <>
              <Mark>{marks.char}</Mark> marks a character that would otherwise be hidden or change how the text reads{marks.byte === null ? "." : ", and "}
            </>
          )}
          {marks.byte === null ? null : (
            <>
              <Mark>{marks.byte}</Mark> {marks.char === null ? "marks a byte that isn't text." : "a byte that isn't text."}
            </>
          )}
        </p>
      )}
      {/* Said as it changes: answered here or elsewhere, pushing, then how the push ended. */}
      <div aria-live="polite" className="grid gap-2">
        {outcome !== null ? (
          <p ref={said} tabIndex={-1} className={`flex gap-2 text-row outline-none ${outcome.tone === "warning" ? "text-foreground" : "text-foreground-2"}`}>
            {outcome.tone === "warning" ? <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" /> : null}
            {outcome.words}
          </p>
        ) : !owner ? (
          <p className="text-row text-foreground-2">Waiting for {ownerName} to answer. {noAnswerWords(p)}</p>
        ) : (
          <div
            onFocus={() => {
              onButtons.current = true;
            }}
            onBlur={(e) => {
              // Left for somewhere else on the page; a button taken away leaves focus nowhere.
              if (e.relatedTarget !== null && !e.currentTarget.contains(e.relatedTarget)) onButtons.current = false;
            }}
          >
            <PublishAnswer sessionId={sessionId} request={request} yes={yesWords(p)} noAnswer={noAnswerWords(p)} />
          </div>
        )}
      </div>
    </section>
  );
}

/** One repository's part of a multi-repository `land` ask: hairline-separated, only non-empty warnings shown. */
function PublishPartSection({ part, showLogin, owner, ownerName }: { readonly part: PublishPart; readonly showLogin: boolean; readonly owner: boolean; readonly ownerName: string }) {
  const files = part.files ?? [];
  const total = filesCount(part);
  const runs = part.forge_runs ?? [];
  const runsCount = forgeRunsCount(part);
  const runsMore = runsCount - runs.length;
  const unknown = part.forge_runs_unknown === true;
  const commits = commitsWords(part);
  const earlier = part.earlier ?? [];
  const notifies = part.notifies ?? [];
  const login = part.login ?? "";
  const commit = part.commit ?? "";
  const known = total > files.length || part.cut !== true;
  const count = known ? `${total.toLocaleString("en")} ${total === 1 ? "file" : "files"}` : `more than ${files.length.toLocaleString("en")} files`;
  const drawn = files.slice(0, FILES_DRAWN);
  const rest = total - drawn.length;
  return (
    <div className="grid gap-2 py-3 first:pt-2 last:pb-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-row">
        <span className="font-mono font-semibold text-foreground">
          <ShownText text={part.name} ltr limit={MARKS_DRAWN_IN_LIST} />
        </span>{" "}
        <span className="min-w-0 text-meta break-all text-foreground-2">
          <bdi dir="ltr">
            <ShownText text={part.repository} ltr limit={MARKS_DRAWN_IN_LIST} />
          </bdi>
        </span>
        {commit === "" ? null : (
          <>
            {" "}
            <span className="text-meta text-foreground-2">
              commit <Mono short>{shortCommit(commit)}</Mono>
            </span>
          </>
        )}
        {!showLogin || login === "" ? null : (
          <>
            {" "}
            <span className="text-meta text-foreground-2">
              {owner ? "under your Git login " : `under ${ownerName}'s Git login `}
              <Mono short>{login}</Mono>
            </span>
          </>
        )}
      </div>
      {runs.length === 0 && !unknown ? null : (
        <div role="group" aria-label={`Files the host may run in ${part.name}`} className="grid gap-1.5 rounded-md border border-warning/60 bg-warning/5 px-3 py-2">
          <p className="flex gap-2 text-row font-semibold text-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            {unknown ? linksUnknownWords(part.repository) : forgeRunsWords(part.repository, runsCount)}
          </p>
          {runs.length === 0 ? null : (
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too
            <ul tabIndex={0} aria-label={`The files the host may run in ${part.name}`} className="grid max-h-36 gap-0.5 overflow-y-auto pl-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
              {runs.slice(0, FILES_DRAWN).map((f) => (
                <li key={f.path_hex ?? f.path} className="font-mono text-meta break-words text-foreground">
                  <Shown parts={pathParts(f.path, f.path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} />
                </li>
              ))}
              {runsMore > 0 || runs.length > FILES_DRAWN ? <li className="text-meta text-foreground-2">And {(runsCount - Math.min(runs.length, FILES_DRAWN)).toLocaleString("en")} more.</li> : null}
            </ul>
          )}
        </div>
      )}
      {commits === null ? null : earlier.length === 0 ? (
        <p className="text-meta text-foreground">{commits}</p>
      ) : (
        <div role="group" aria-label={`Files earlier commits hold in ${part.name}`} className="grid gap-1.5 rounded-md border border-warning/60 bg-warning/5 px-3 py-2">
          <p className="flex gap-2 text-row font-semibold text-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            {commits}
          </p>
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too */}
          <ul tabIndex={0} aria-label={`The files earlier commits hold in ${part.name}`} className="grid max-h-36 gap-0.5 overflow-y-auto pl-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            {earlier.slice(0, FILES_DRAWN).map((e, i) => (
              // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
              <li key={i} className="font-mono text-meta break-words text-foreground">
                <ShownText text={e} ltr limit={MARKS_DRAWN_IN_LIST} />
              </li>
            ))}
            {part.earlier_cut === true || earlier.length > FILES_DRAWN ? <li className="text-meta text-foreground-2">And more.</li> : null}
          </ul>
        </div>
      )}
      {notifies.length === 0 ? null : (
        <p className="text-meta text-foreground">
          <span className="font-semibold">Its commits' messages would notify, or close:</span>{" "}
          {notifies.map((n, i) => (
            // oxlint-disable-next-line no-array-index-key -- the ask doesn't change while it is shown
            <span key={i}>
              {i === 0 ? null : ", "}
              <ShownText text={n} limit={MARKS_DRAWN_IN_LIST} />
            </span>
          ))}
          {moreWords(part.notifies_count, notifies.length)}
        </p>
      )}
      <div className="grid gap-1">
        <p className="text-meta font-medium text-foreground-2">{files.length === 0 ? "Changes no files." : `Changes ${count}:`}</p>
        {files.length === 0 ? null : (
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too
          <ul tabIndex={0} aria-label={`Files changed in ${part.name}`} className="max-h-36 overflow-y-auto rounded-md border px-3 py-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            {drawn.map((f) => (
              <li key={f.path_hex ?? f.path} className="font-mono text-meta break-words text-foreground">
                {f.old_path === undefined || f.old_path === "" ? null : (
                  <span className="text-foreground-2">
                    <Shown parts={pathParts(f.old_path, f.old_path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} /> →{" "}
                  </span>
                )}
                <Shown parts={pathParts(f.path, f.path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} />
              </li>
            ))}
            {rest > 0 || part.cut === true ? <li className="py-1 text-meta text-foreground-2">And {known ? `${rest.toLocaleString("en")} more` : "more"}.</li> : null}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Text the agent wrote, exactly as it will be sent: in mono, never rendered, each hidden character marked. */
function Raw({ label, text }: { readonly label: string; readonly text: string }) {
  return (
    // Long lines wrap, and a long text scrolls in its box: the box takes focus, so a keyboard scrolls it too.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre tabIndex={0} role="group" aria-label={label} className="max-h-64 overflow-y-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-meta break-words whitespace-pre-wrap text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <ShownText text={text} />
    </pre>
  );
}

/**
 * The files a publish changes, with "See the change" beside. A long list scrolls in a box of its
 * own, so what comes after it, the buttons above all, stays close. Drawn once: the ask doesn't change.
 */
const FileList = memo(function FileList({ files, total, cut, checkpoint, at, onSeeChange }: { readonly files: PublishAsk["files"]; readonly total: number; readonly cut: boolean; readonly checkpoint: number; readonly at: string; readonly onSeeChange: ((checkpoint: number, savedAt: string) => void) | undefined }) {
  // The count in all, as the server gives it; an older server's cut list says only "more than".
  const known = total > files.length || !cut;
  const count = known ? `${total.toLocaleString("en")} ${total === 1 ? "file" : "files"}` : `more than ${files.length.toLocaleString("en")} files`;
  const drawn = files.slice(0, FILES_DRAWN);
  const rest = total - drawn.length;
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-row font-semibold text-foreground">{files.length === 0 ? "It changes no files." : `It changes ${count}:`}</p>
        {onSeeChange === undefined ? null : (
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => onSeeChange(checkpoint, at)}>
            See the change
          </Button>
        )}
      </div>
      {files.length === 0 ? null : (
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls in its box, by keyboard too
        <ul tabIndex={0} aria-label="The files it changes" className="max-h-48 overflow-y-auto rounded-md border px-3 py-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          {drawn.map((f) => (
            <li key={f.path_hex ?? f.path} className="font-mono text-meta break-words text-foreground">
              {f.old_path === undefined || f.old_path === "" ? null : (
                <span className="text-foreground-2">
                  <Shown parts={pathParts(f.old_path, f.old_path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} /> →{" "}
                </span>
              )}
              <Shown parts={pathParts(f.path, f.path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} />
            </li>
          ))}
          {rest > 0 || cut ? <li className="py-1 text-meta text-foreground-2">And {known ? `${rest.toLocaleString("en")} more` : "more"}: See the change lists {!known || total > 10_000 ? "the first 10,000" : "them all"}.</li> : null}
        </ul>
      )}
    </div>
  );
});

function PublishAnswer({ sessionId, request, yes, noAnswer }: { readonly sessionId: string; readonly request: Request; readonly yes: string; readonly noAnswer: string }) {
  const { answer, pending, failure } = useAnswer(sessionId, true, true);
  return (
    <div className="grid gap-2">
      {failure === null ? null : (
        <InlineAlert title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
      <p className="text-meta text-foreground-2">{noAnswer}</p>
      <div className="flex flex-wrap gap-2">
        <Button className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "accept" })}>
          {pending === "accept" ? "Sending…" : yes}
        </Button>
        <Button variant="outline" className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "decline" })}>
          {pending === "decline" ? "Sending…" : "Don't"}
        </Button>
      </div>
    </div>
  );
}

/** What an ask to publish came to when the page can't show the ask itself: the answer and the turn's end only. */
export const unreadableOutcome = (r: Request): string | null => {
  if (r.answer !== null) {
    if (r.answer.by === "server") return "Nobody answered in time: nothing was pushed.";
    if (r.answer.decision === "decline") return "Declined: nothing was pushed.";
    if (r.answer.decision === "accept") return "Accepted.";
    return "Answered.";
  }
  if (r.closed !== null) return r.closed === "" ? "The request was withdrawn: nothing was pushed." : saysNothingCame(r.closed) ? sentence(r.closed) : `${sentence(r.closed).replace(/\.$/, "")}: nothing was pushed.`;
  return null;
};

/**
 * An ask to publish the page can't read: it says so, and offers no yes. Don't is still offered, so
 * the agent isn't left waiting; `mend answer` shows an ask this version of the console can't.
 */
function UnreadablePublish({ sessionId, request, owner, ownerName }: { readonly sessionId: string; readonly request: Request; readonly owner: boolean; readonly ownerName: string }) {
  const outcome = unreadableOutcome(request);
  const { answer, pending, failure } = useAnswer(sessionId, true, true);
  return (
    <section aria-label="The agent asks to publish" className="grid min-w-0 gap-3 rounded-xl border bg-card px-4 py-3 shadow-card">
      <p className="text-row text-foreground">
        <strong className="font-semibold">The agent asks to publish its work.</strong> Mend can't show what this asks, so it can't be accepted here.
      </p>
      {request.title === "" ? null : (
        <p className="font-mono text-meta break-words text-foreground-2">
          <ShownText text={request.title} />
        </p>
      )}
      <div aria-live="polite" className="grid gap-2">
        {outcome !== null ? (
          <p className="text-row text-foreground-2">{outcome}</p>
        ) : !owner ? (
          <p className="text-row text-foreground-2">Waiting for {ownerName} to answer.</p>
        ) : (
          <>
            {failure === null ? null : (
              <InlineAlert title={failure.title} role="alert">
                {failure.detail}
              </InlineAlert>
            )}
            <div>
              <Button variant="outline" className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer({ request: request.id, decision: "decline" })}>
                {pending === "decline" ? "Sending…" : "Don't"}
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
