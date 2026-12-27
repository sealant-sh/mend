import {
  type FeatureMapAskRequest,
  featureMapRequestOf,
  outlineCounts,
  readAnswer,
  recommendedOption,
} from "@mend/domain/feature-interview";
import { type FeatureMapSnapshot, type Outline } from "@mend/domain/workbench";
import { Banner } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { cn } from "@mend/ui/lib/utils";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckIcon, EllipsisIcon, ExternalLinkIcon } from "lucide-react";
import { type ReactNode, Suspense, useEffect, useState } from "react";

import { SessionComposer } from "#/components/session/composer";
import { type InterviewStage, InterviewStageContext } from "#/components/session/interview-card";
import { useSessionFacts } from "#/components/session/session-facts";
import { waitingRequest } from "#/lib/agent-requests";
import { conversationQuery, heldConversation, type RequestView } from "#/lib/conversation";
import { useConversationStream } from "#/lib/conversation-stream";
import { agentOf } from "#/lib/new-session";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC, useTRPCClient } from "#/lib/trpc";

import { AnswerPreview, FoundInCode, InterviewCanvas, OutlineEditor } from "./interview-canvas.tsx";
import type { Generation } from "./use-generation.ts";

type Scan = NonNullable<Generation["scan"]>;

const STEPS = ["Read the code", "Questions", "Outline", "Mapping"] as const;

const stepOf = (phase: Scan["phase"]): number =>
  phase === "reading" ? 0 : phase === "questions" ? 1 : phase === "outline" ? 2 : 3;

/** A question a person settled in this interview, by the number it was asked under. */
interface Settled {
  readonly number: number;
  readonly topic: string;
  readonly answer: string;
}

const settledOf = (requests: ReadonlyArray<RequestView>): ReadonlyArray<Settled> => {
  const byNumber = new Map<number, Settled>();
  for (const request of requests) {
    const asked = featureMapRequestOf(request.detail);
    if (asked?.kind !== "ask" || request.answers === null) continue;
    byNumber.set(asked.number, {
      number: asked.number,
      topic: asked.topic,
      answer: readAnswer(asked, request.answers).text,
    });
  }
  return [...byNumber.values()].toSorted((a, b) => a.number - b.number);
};

const READING_WORDS = { next: "Next", reading: "Reading", done: "Done" } as const;

/** What the agent reads before it asks anything (Doop A1). */
function Reading({ scan, agent }: { readonly scan: Scan; readonly agent: string }) {
  const sources = scan.reading?.sources ?? [];
  return (
    <section>
      <h3 className="border-b pb-2 text-row font-medium text-muted-foreground">
        What Mend reads before it asks anything
      </h3>
      {sources.length === 0 ? (
        <p role="status" className="py-3 text-row text-muted-foreground">
          {agent} lists what it reads here once it starts.
        </p>
      ) : (
        <ul>
          {sources.map((source) => (
            <li key={source.name} className="flex items-baseline gap-3 border-b py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block font-medium wrap-anywhere">{source.name}</span>
                {source.summary === undefined ? null : (
                  <span className="block text-row text-muted-foreground wrap-anywhere">
                    {source.summary}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  "shrink-0 text-row",
                  source.status === "reading" ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {READING_WORDS[source.status]}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SettledAnswers({
  settled,
  saved,
}: {
  readonly settled: ReadonlyArray<Settled>;
  readonly saved: boolean;
}) {
  if (settled.length === 0) return null;
  return (
    <section>
      <h3 className="border-b pb-2 text-row font-medium text-muted-foreground">
        {saved ? "Settled · saved as the map charter" : "Settled"}
      </h3>
      <ul className={cn(saved && "grid grid-cols-2 gap-x-4")}>
        {settled.map((each) => (
          <li key={each.number} className="flex gap-3 border-b py-2.5">
            <span className="font-mono text-meta leading-6 text-muted-foreground">
              Q{each.number}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{each.topic}</span>
              <span
                title={each.answer}
                className={cn(
                  "block text-row text-muted-foreground",
                  saved ? "truncate" : "wrap-anywhere whitespace-pre-wrap",
                )}
              >
                {each.answer}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Steps({ phase }: { readonly phase: Scan["phase"] }) {
  const current = stepOf(phase);
  return (
    <ol className="flex shrink-0 scroll-strip gap-4 border-b px-4 py-2.5 text-row whitespace-nowrap text-muted-foreground">
      {STEPS.map((step, at) => (
        <li
          key={step}
          aria-current={at === current ? "step" : undefined}
          className={cn(
            "inline-flex items-center gap-1.5",
            at === current && "font-medium text-foreground",
          )}
        >
          {at < current ? <CheckIcon aria-label="Done" className="size-3.5" /> : null}
          {step}
        </li>
      ))}
    </ol>
  );
}

interface StageProps {
  readonly projectId: string;
  readonly snapshot: FeatureMapSnapshot;
  readonly generation: Generation;
  readonly editable: boolean;
  readonly busy: boolean;
  /** The map itself, shown once features are being saved on it. */
  readonly children: ReactNode;
}

/** The canvas and the panel side by side; one column on a phone, the panel around the canvas. */
function Frame({
  generation,
  title,
  status,
  editable,
  busy,
  canvas,
  body,
  dock,
}: {
  readonly generation: Generation;
  readonly title: string;
  readonly status: string;
  readonly editable: boolean;
  readonly busy: boolean;
  readonly canvas: ReactNode;
  readonly body: ReactNode;
  readonly dock: ReactNode;
}) {
  const phone = usePhone();
  const { scan, session } = generation;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {phone ? null : canvas}
      <aside
        aria-label={title}
        className="flex w-full min-w-0 flex-col bg-background lg:w-[25.25rem] lg:shrink-0 lg:border-l"
      >
        <header className="flex shrink-0 items-start gap-2 border-b px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lead font-semibold">{title}</h2>
            <p role="status" className="truncate text-row text-muted-foreground">
              {scan === null ? "" : `${agentOf(scan.harness).label} · `}
              {status}
            </p>
          </div>
          {session === undefined ? null : (
            <Link
              {...sessionLink(session.id)}
              className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")}
            >
              <ExternalLinkIcon aria-hidden className="size-3.5" />
              Open session
            </Link>
          )}
          {editable ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Generation actions"
                    disabled={busy}
                  >
                    <EllipsisIcon className="size-4" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => {
                    if (
                      window.confirm(
                        "Cancel generation? Its session stops. The map you had before stays, and so does its charter.",
                      )
                    )
                      generation.cancel();
                  }}
                >
                  Cancel generation…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </header>
        <Steps phase={scan?.phase} />
        <div className="grid min-h-0 flex-1 content-start gap-5 px-4 py-4 max-lg:flex-none lg:overflow-y-auto">
          {generation.failedEarly ? (
            <Banner
              tone="error"
              layout="stacked"
              title="The agent stopped before it finished."
              actions={
                editable ? (
                  <Button variant="outline" size="sm" disabled={busy} onClick={generation.retry}>
                    Start again
                  </Button>
                ) : undefined
              }
            >
              Send it a message to go on from here, or start again.
            </Banner>
          ) : null}
          {body}
        </div>
        <div className="shrink-0 bg-background px-3 pb-3">{dock}</div>
        {/* A phone reads the question first; what its answers give is under it. */}
        {phone ? (
          <div className="px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">{canvas}</div>
        ) : null}
      </aside>
    </div>
  );
}

/**
 * Generate feature map, beside the map it makes (ADR 0033, Doop A1 to A3): what the agent has read,
 * what is settled, and the session's own composer with the question it waits on. The canvas shows
 * what the highlighted answer would give, then the outline, which is changed there.
 */
export function GenerateStage(props: StageProps) {
  const { generation, snapshot, editable, busy } = props;
  const { scan, session } = generation;
  if (scan === null) return null;
  const agent = agentOf(scan.harness).label;
  const starting = (
    <Frame
      generation={generation}
      title="Generate feature map"
      status="Starting"
      editable={editable}
      busy={busy}
      canvas={<StageCanvas hint={`${agent} is starting.`} />}
      body={<Reading scan={scan} agent={agent} />}
      dock={null}
    />
  );
  if (session === undefined) return starting;
  return (
    <Suspense fallback={starting}>
      <SessionStage {...props} snapshot={snapshot} scan={scan} sessionId={session.id} />
    </Suspense>
  );
}

function StageCanvas({ hint, children }: { readonly hint: string; readonly children?: ReactNode }) {
  return (
    <InterviewCanvas bare={usePhone()} hint={hint}>
      {children}
    </InterviewCanvas>
  );
}

/** The outline as this person sees it: their edits at once, each saved in the order it was made. */
const useOutline = (projectId: string, saved: Outline | undefined) => {
  const trpc = useTRPC();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Outline | null>(null);
  const save = useMutation(
    trpc.projects.editFeatureMapOutline.mutationOptions({
      scope: { id: `outline:${projectId}` },
      onSuccess: async (_saved, { outline }) => {
        await client.invalidateQueries(trpc.projects.featureMap.queryFilter({ id: projectId }));
        setDraft((current) => (current === outline ? null : current));
      },
    }),
  );
  return {
    outline: draft ?? saved,
    saving: save.isPending || save.isError,
    error: save.isError ? failureWords(save.error, "Mend couldn't reach the server.") : null,
    change: (next: Outline) => {
      setDraft(next);
      save.mutate({ id: projectId, outline: next });
    },
    again: () => {
      if (draft !== null) save.mutate({ id: projectId, outline: draft });
    },
  };
};

function SessionStage({
  projectId,
  snapshot,
  generation,
  scan: read,
  sessionId,
  editable,
  busy,
  children,
}: StageProps & { readonly scan: Scan; readonly sessionId: string }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const facts = useSessionFacts(sessionId);
  const conversation = useInfiniteQuery({
    ...conversationQuery(trpc, client, sessionId),
    select: (data) => heldConversation(data.pages),
  });
  useConversationStream(sessionId, facts.agentLive);
  const phone = usePhone();
  const [highlighted, highlight] = useState<{ request: string; label: string } | null>(null);
  const edits = useOutline(projectId, read.outline);

  const held = conversation.isPending || conversation.isError ? undefined : conversation.data;
  const requests = held?.requests ?? [];
  const waiting = waitingRequest(requests);
  const asked = waiting === undefined ? null : featureMapRequestOf(waiting.detail);
  const ask: FeatureMapAskRequest | null = asked?.kind === "ask" ? asked : null;
  const outlineWaits = asked?.kind === "outline";
  // A question reaches this page as it is asked, the map a poll later: what waits says the step.
  const scan: Scan =
    read.mode === "update" || asked === null
      ? read
      : { ...read, phase: asked.kind === "ask" ? "questions" : "outline" };
  const settled = settledOf(requests);
  // An outline is on the map, not in its question: read the map again as each question comes.
  const queryClient = useQueryClient();
  const waitingId = waiting?.id;
  useEffect(() => {
    if (waitingId !== undefined)
      void queryClient.invalidateQueries(trpc.projects.featureMap.queryFilter({ id: projectId }));
  }, [projectId, queryClient, trpc, waitingId]);
  const option =
    ask === null
      ? undefined
      : highlighted?.request === waiting?.id
        ? ask.options.find((each) => each.label === highlighted?.label)
        : recommendedOption(ask.options);
  const preview = option?.outline ?? [];
  const outline = scan.phase === "outline" || scan.phase === "mapping" ? edits.outline : undefined;
  const { agent } = facts;

  const status = generation.failedEarly
    ? "Stopped early"
    : ask !== null
      ? `Question ${ask.number} of ${ask.limit}`
      : outlineWaits
        ? "Outline ready"
        : waiting !== undefined
          ? "Waiting on you"
          : scan.phase === "reading"
            ? "Reading the code"
            : scan.phase === "questions"
              ? "Working out what is still open"
              : scan.phase === "outline"
                ? "Changing the outline"
                : scan.phase === "architecture"
                  ? `Tracing features, ${generation.archDone} of ${generation.archTotal}`
                  : scan.mode === "update"
                    ? "Reading recent changes"
                    : "Mapping the outline";

  const canvasOf = (): ReactNode => {
    // An update keeps the map it changes on screen, whatever it asks.
    if (scan.phase === "architecture" || (scan.mode === "update" && preview.length === 0))
      return phone ? null : <div className="flex min-w-0 flex-1 flex-col">{children}</div>;
    if (outline !== undefined)
      return (
        <StageCanvas
          hint={
            !outlineWaits
              ? scan.phase === "mapping"
                ? `${agent} is mapping these areas.`
                : `${agent} is changing the outline.`
              : editable
                ? "Drag a feature to move it. Double-click a name to change it."
                : "The outline waits for its owner."
          }
        >
          <OutlineEditor
            outline={outline}
            editable={editable && outlineWaits}
            onChange={edits.change}
          />
        </StageCanvas>
      );
    if (preview.length > 0)
      return (
        <StageCanvas hint="The map previews the highlighted answer.">
          <AnswerPreview areas={preview} />
        </StageCanvas>
      );
    return (
      <StageCanvas
        hint={
          scan.phase === "reading"
            ? "Mend is reading. It asks its first question when it has finished."
            : "Areas appear here once an answer decides them."
        }
      >
        <FoundInCode found={scan.reading?.found ?? []} />
      </StageCanvas>
    );
  };

  const stage: InterviewStage = {
    highlight: (label) => {
      if (waiting !== undefined) highlight({ request: waiting.id, label });
    },
    outline: outline === undefined ? null : outlineCounts(outline),
    saving: edits.saving,
  };

  return (
    <InterviewStageContext value={stage}>
      <Frame
        generation={{ ...generation, scan }}
        title={facts.title}
        status={status}
        editable={editable}
        busy={busy}
        canvas={canvasOf()}
        body={
          <>
            {conversation.isError ? (
              <p role="alert" className="text-row text-destructive">
                What the agent asked didn't load.{" "}
                {failureWords(conversation.error, "Open the session to answer it.")}
              </p>
            ) : null}
            {edits.error === null ? null : (
              <Banner
                tone="error"
                layout="stacked"
                title="Your change to the outline wasn't saved."
                actions={
                  <Button variant="outline" size="sm" onClick={edits.again}>
                    Try again
                  </Button>
                }
              >
                {edits.error}
              </Banner>
            )}
            {scan.phase === "reading" ? <Reading scan={scan} agent={agent} /> : null}
            <SettledAnswers
              settled={settled}
              saved={scan.phase !== "questions" && snapshot.map.charter !== undefined}
            />
          </>
        }
        dock={<SessionComposer facts={facts} conversation={held} />}
      />
    </InterviewStageContext>
  );
}
