import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@mend/ui/components/ui/radio-group";
import { type FormEvent, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { AnswerDraft } from "#/api/generated.ts";
import { answerRequest } from "#/api/routes.ts";
import type { Request } from "#/lib/conversation.ts";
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
export const answerWords = (f: Parameters<typeof failureWords>[0], approval: boolean): Words => {
  if (f.kind === "refused" && f.status === 409) return { title: "The request no longer waits.", detail: f.message === "" ? "It was answered, or withdrawn, before your answer arrived." : sentence(f.message) };
  if (f.kind === "unreachable" || (f.kind === "refused" && (f.status === 502 || f.status === 504))) {
    return { title: "Mend doesn't know whether your answer arrived.", detail: "The server didn't answer. Trying again is safe: the server takes an answer once." };
  }
  const refused = failureWords(f, "Sending the answer");
  return { title: "Your answer wasn't sent.", detail: `${refused.detail}${approval ? " Nothing ran. Try again, or Deny." : " Your answer is kept here."}` };
};

export function RequestCard({ sessionId, request, owner, ownerName }: { readonly sessionId: string; readonly request: Request; readonly owner: boolean; readonly ownerName: string }) {
  const outcome = requestOutcome(request);
  return (
    <section aria-label={request.ask === "question" ? "The agent's question" : "The agent asks to go on"} className="grid gap-3 rounded-xl border bg-card px-4 py-3 shadow-card">
      <div>
        <p className="text-row font-semibold text-foreground">{request.ask === "question" ? "The agent has a question" : "The agent asks first"}</p>
        {request.title === "" ? null : <p className="mt-1 font-mono text-sm break-words whitespace-pre-wrap text-foreground">{request.title}</p>}
        {request.reason === "" ? null : <p className="mt-1 text-row text-foreground-2">{sentence(request.reason)}</p>}
      </div>
      {outcome !== null ? (
        <p className="text-row text-foreground-2">{outcome}</p>
      ) : !owner ? (
        <p className="text-row text-foreground-2">Waiting for {ownerName} to answer.</p>
      ) : request.ask === "question" ? (
        <Questions sessionId={sessionId} request={request} />
      ) : (
        <Approval sessionId={sessionId} request={request} />
      )}
    </section>
  );
}

/** Sends an answer, under one operation id while it is the same answer. */
const useAnswer = (sessionId: string, approval: boolean) => {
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
    if (!r.ok) setFailure(answerWords(r.failure, approval));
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
