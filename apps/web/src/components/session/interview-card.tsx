import {
  type AskOption,
  type FeatureMapAskRequest,
  type FeatureMapRequest,
  recommendedOption,
  SKIP_QUESTION,
  START_MAPPING,
} from "@mend/domain/feature-interview";
import { PromptInput } from "@mend/ui/components/prompt-input";
import { Question } from "@mend/ui/components/question";
import { Button } from "@mend/ui/components/ui/button";
import { Link } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

import { OTHER } from "#/lib/agent-requests";
import { markShownWaiting } from "#/lib/answered-here";
import type { RequestView } from "#/lib/conversation";

import { NotSent, type PromptBase, type Size, useRespond } from "./request-card";

// What Generate feature map asks (ADR 0033), in the same composer card as any question of the
// agent's: with the facts it read under the question, its recommendation already picked, so Enter
// accepts it, and Skip. Beside the map (`InterviewStage`) the map shows what each answer would
// give; anywhere else the card lists its areas.

/** The map the card is answered beside, when it is. */
export interface InterviewStage {
  /** The answer the pointer is over, or the one picked: the map previews it. */
  readonly highlight: (label: string) => void;
  /** The outline as the person has edited it, while it waits. */
  readonly outline: { readonly areas: number; readonly features: number } | null;
  /** An edit to the outline is still being saved: starting now could map the one before it. */
  readonly saving: boolean;
}

export const InterviewStageContext = createContext<InterviewStage | null>(null);

const CHANGE_OUTLINE = "mend:change-outline";

/** How long a description fits beside its label: in the panel beside the map, and in a session. */
const BESIDE_LABEL = { panel: 24, session: 64 } as const;

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The areas an answer would give, where there is no map to show them on. */
function AnswerAreas({ option, number }: { readonly option: AskOption; readonly number: number }) {
  const areas = option.outline ?? [];
  if (areas.length === 0) return null;
  return (
    <div className="grid gap-1.5 px-4.5 pt-4 pb-3">
      <p className="text-meta text-muted-foreground">Answer {number} gives these areas</p>
      <ul className="flex flex-wrap gap-1.5">
        {areas.map((area) => (
          <li
            key={area.name}
            className="rounded-lg border border-dashed border-primary/50 px-2.5 py-1 text-row"
          >
            {area.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Focus the field when a question appears and nothing else has the focus, so Enter answers it. */
const useAnswerFocus = (id: string | undefined, size: Size) => {
  useEffect(() => {
    if (size === "touch" || id === undefined) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    document.getElementById(id)?.focus({ preventScroll: true });
  }, [id, size]);
};

export function InterviewComposer({
  request,
  asked,
  session,
  base,
  size,
}: {
  readonly request: RequestView;
  readonly asked: FeatureMapRequest;
  readonly session: { readonly id: string; readonly projectId: string };
  readonly base: PromptBase;
  readonly size: Size;
}) {
  markShownWaiting(request.id);
  useAnswerFocus(base.id, size);
  const stage = useContext(InterviewStageContext);
  const respond = useRespond(session.id);
  const words = base.value ?? "";
  const send = (values: ReadonlyArray<string>, note: string) =>
    respond.mutate(
      {
        requestId: request.id,
        response: { answers: { [request.questions?.[0]?.id ?? "answer"]: [...values] } },
      },
      // Not sent: the words go back into the field, so nothing is lost.
      { onError: () => base.onValueChange?.(note) },
    );
  const card = {
    base: { ...base, blocked: base.blocked || respond.isPending },
    size,
    words,
    stage,
    send,
    notSent: respond.isError ? (
      <NotSent
        error={respond.error}
        size={size}
        kept="Your answer is kept, so nothing is lost."
        onRetry={() => respond.mutate(respond.variables)}
      />
    ) : null,
    openMap:
      stage === null ? (
        <Link
          to="/projects/$projectId/features"
          params={{ projectId: session.projectId }}
          className="text-meta text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          Open feature map
        </Link>
      ) : null,
    sending: respond.isPending,
  };
  return asked.kind === "ask" ? (
    <AskCard {...card} name={request.id} asked={asked} />
  ) : (
    <OutlineCard {...card} name={request.id} asked={asked} />
  );
}

interface CardProps {
  readonly name: string;
  readonly base: PromptBase;
  readonly size: Size;
  readonly words: string;
  readonly stage: InterviewStage | null;
  readonly send: (values: ReadonlyArray<string>, note: string) => void;
  readonly notSent: ReactNode;
  readonly openMap: ReactNode;
  readonly sending: boolean;
}

function Sending({ on }: { readonly on: boolean }) {
  return on ? (
    <p role="status" className="sr-only">
      Sending your answer…
    </p>
  ) : null;
}

/** One question of the interview: the facts, the choices and Skip. */
function AskCard({
  name,
  asked,
  base,
  size,
  words,
  stage,
  send,
  notSent,
  openMap,
  sending,
}: CardProps & { readonly asked: FeatureMapAskRequest }) {
  const recommended = recommendedOption(asked.options);
  // The recommendation is picked for them, so words written over it are an answer of their own.
  // Beside an answer they picked themselves, words are a note that goes with it.
  const [chosen, setChosen] = useState<string | null>(null);
  const picked =
    chosen ?? (words.trim() === "" && recommended !== undefined ? recommended.label : OTHER);
  const own = picked === OTHER;
  const at = asked.options.findIndex((option) => option.label === picked);
  const option = asked.options[at];
  const submit = (note: string) => {
    if (base.blocked || (own && note === "")) return;
    send([...(own ? [] : [picked]), ...(note === "" ? [] : [note])], note);
  };
  const choices = asked.options.map((each) => ({
    value: each.label,
    label: each.label,
    description: [each === recommended ? "Recommended" : null, each.description ?? null]
      .filter((part) => part !== null)
      .join(" · "),
  }));
  const room = stage === null ? BESIDE_LABEL.session : BESIDE_LABEL.panel;
  const others = asked.options.length > 1 ? "or a number for another answer" : "or write your own";
  return (
    <>
      {notSent}
      {stage === null && option !== undefined ? (
        <AnswerAreas option={option} number={at + 1} />
      ) : null}
      <Question
        size={size}
        name={`answer-${name}`}
        title={asked.question}
        description={asked.facts.join(" ")}
        {...(stage === null ? { step: `${asked.number} of ${asked.limit}` } : {})}
        choices={choices}
        stacked={choices.some(
          (each) => each.description.length > room || (stage !== null && each.label.length > 24),
        )}
        other={{ value: OTHER, label: "Something else…" }}
        value={picked}
        onValueChange={(value) => {
          setChosen(value);
          stage?.highlight(value);
          if (value === OTHER) document.getElementById(base.id ?? "")?.focus();
        }}
        onHighlight={(value) => stage?.highlight(value ?? picked)}
        onSubmit={() => submit(words.trim())}
        hint={
          own
            ? words.trim() === ""
              ? "Write your answer below, then press Enter."
              : "Press Enter to send your own answer."
            : words.trim() !== ""
              ? "Press Enter to send your answer with the note."
              : picked === recommended?.label
                ? `Press Enter to accept the recommendation, ${others}.`
                : "Press Enter to send your answer."
        }
        actions={
          <>
            {openMap}
            <Button
              type="button"
              variant="ghost"
              size={size === "touch" ? "touch" : "sm"}
              disabled={base.blocked}
              onClick={() => send([SKIP_QUESTION], words)}
            >
              Skip
            </Button>
          </>
        }
      />
      <PromptInput
        {...base}
        placeholder={
          own
            ? "Write your own answer"
            : chosen === null
              ? "Or write your own answer"
              : "Add a note (optional)"
        }
        allowEmpty={!own}
        onSubmit={submit}
      />
      <Sending on={sending} />
    </>
  );
}

/** The outline, waiting: start mapping, change it on the map, or say what to change. */
function OutlineCard({
  name,
  asked,
  base,
  size,
  words,
  stage,
  send,
  notSent,
  openMap,
  sending,
}: CardProps & { readonly asked: Extract<FeatureMapRequest, { readonly kind: "outline" }> }) {
  const [picked, setPicked] = useState<string>(START_MAPPING);
  const { areas, features } = stage?.outline ?? asked;
  const starts = picked === START_MAPPING;
  const blocked = base.blocked || stage?.saving === true;
  const submit = (note: string) => {
    // Words always ask for a change: only Start mapping by itself starts it.
    if (blocked || (!starts && note === "")) return;
    send(note === "" ? [START_MAPPING] : [note], note);
  };
  return (
    <>
      {notSent}
      <Question
        size={size}
        name={`answer-${name}`}
        title={`Map ${areas === 1 ? "this" : "these"} ${count(areas, "area")} and ${count(features, "feature")}?`}
        description="Mend maps the areas once you start. Nothing is mapped before that."
        choices={[
          { value: START_MAPPING, label: "Start mapping", description: "Recommended" },
          {
            value: CHANGE_OUTLINE,
            label: "Change the outline",
            description: "Move, merge or split",
          },
        ]}
        other={{ value: OTHER, label: "Something else…" }}
        value={picked}
        onValueChange={(value) => {
          setPicked(value);
          if (value === OTHER) document.getElementById(base.id ?? "")?.focus();
        }}
        onSubmit={() => submit(words.trim())}
        hint={
          stage?.saving === true
            ? "Saving your changes to the outline…"
            : words.trim() !== ""
              ? "Press Enter to ask for this change."
              : starts
                ? "Press Enter to start mapping."
                : picked === CHANGE_OUTLINE && stage !== null
                  ? "Change it on the map, then start mapping."
                  : "Say what to change below, then press Enter."
        }
        actions={openMap}
      />
      <PromptInput
        {...base}
        blocked={blocked}
        placeholder="Or say what to change"
        allowEmpty={starts}
        onSubmit={submit}
      />
      <Sending on={sending} />
    </>
  );
}
