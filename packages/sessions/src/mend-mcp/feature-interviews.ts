import { createHash, randomUUID } from "node:crypto";

import { ConversationRequestsRepo, ProjectSettingsRepo, SessionsRepo } from "@mend/db";
import type { ProjectId, SessionId } from "@mend/domain";
import {
  applyOutlineProposal,
  askQuestions,
  type FeatureMapAskInput,
  type FeatureMapOutlineInput,
  type FeatureMapReadingInput,
  type FeatureMapRequest,
  featureMapRequestOf,
  inInterview,
  outlineCounts,
  outlineQuestions,
  readAnswer,
  readOutlineAnswer,
} from "@mend/domain/feature-interview";
import {
  type AgentRequest,
  FEATURE_MAP_ASK_TOOL,
  FEATURE_MAP_OUTLINE_TOOL,
  FEATURE_MAP_QUESTION_LIMIT,
  FEATURE_MAP_SAVE_TOOL,
  type FeatureMap,
  type Outline,
} from "@mend/domain/workbench";
import { Clock, Context, Duration, Effect, Layer } from "effect";
import { McpSchema } from "effect/ai";

import { ProtocolTurns } from "../protocol-host/turns.ts";
import { type Caller, MEND_MCP_STILL_WAITING, MEND_MCP_WAIT_HOLD } from "./caller.ts";
import { settleInterviewRequest, writeFeatureMap } from "./feature-map-writes.ts";

const NOT_GENERATING =
  "This session is not the active Feature Map generation session for this project. Stop here.";

const WITHDRAWN =
  "The question was withdrawn before anyone answered it. Stop here and wait for the person.";

/** How often a waiting call looks whether its request was answered. */
const ANSWER_POLL = Duration.millis(400);

const textResult = (text: string, isError = false): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  });

/**
 * Not answered yet. The workspace's bridge asks again on its own for as long as the harness waits;
 * a harness that shows this to its agent tells it to do the same.
 */
const stillWaiting = (tool: string): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [
      {
        type: "text",
        text: `Nobody has answered yet. Call ${tool} again with the same input to keep waiting. Do not go on without the answer.`,
      },
    ],
    _meta: { [MEND_MCP_STILL_WAITING]: true },
  });

const acceptedText = (outline: Outline): string =>
  `The person accepted the outline. Map exactly these areas and features, and save them with ${FEATURE_MAP_SAVE_TOOL}: ${JSON.stringify(
    outline.areas.map((area) => ({
      area: area.name,
      features: area.features.map((feature) => ({
        name: feature.name,
        ...(feature.summary === undefined ? {} : { summary: feature.summary }),
      })),
    })),
  )}`;

export interface FeatureInterviewsShape {
  /** What the agent has read so far, for the person watching. */
  readonly reading: (
    caller: Caller,
    input: FeatureMapReadingInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  /** Ask a person one question, and answer the agent once they did. */
  readonly ask: (
    caller: Caller,
    input: FeatureMapAskInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  /** Propose the outline, and answer the agent once a person accepted it or asked for another. */
  readonly proposeOutline: (
    caller: Caller,
    input: FeatureMapOutlineInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
}

/** A request of the interview, with what it asked. */
type Asked<K extends FeatureMapRequest["kind"]> = {
  readonly request: AgentRequest;
  readonly asked: Extract<FeatureMapRequest, { readonly kind: K }>;
};

const askedOf = (requests: ReadonlyArray<AgentRequest>) => {
  const asks: Asked<"ask">[] = [];
  const outlines: Asked<"outline">[] = [];
  for (const request of requests) {
    const asked = featureMapRequestOf(request.detail);
    if (asked?.kind === "ask") asks.push({ request, asked });
    if (asked?.kind === "outline") outlines.push({ request, asked });
  }
  return { asks, outlines };
};

const topicKey = (topic: string) => topic.trim().toLowerCase();

/**
 * The interview a Feature Map generation holds with a person (ADR 0033). Each question is an
 * ordinary waiting request of the session's running turn (`ProtocolTurns.askPerson`), so it is
 * answered beside the map, in the session, on the phone, in T3 Code or in Slack alike. The call
 * that asked holds until then, and one repeated after a timeout finds the same request.
 */
export class FeatureInterviews extends Context.Service<FeatureInterviews, FeatureInterviewsShape>()(
  "@mend/sessions/mend-mcp/FeatureInterviews",
) {
  static readonly make: Effect.Effect<
    FeatureInterviewsShape,
    never,
    ConversationRequestsRepo | ProjectSettingsRepo | ProtocolTurns | SessionsRepo
  > = Effect.gen(function* () {
    const requests = yield* ConversationRequestsRepo;
    const settings = yield* ProjectSettingsRepo;
    const sessions = yield* SessionsRepo;
    const turns = yield* ProtocolTurns;

    const repos = <A, E>(
      effect: Effect.Effect<A, E, ProjectSettingsRepo | SessionsRepo>,
    ): Effect.Effect<A, E> =>
      effect.pipe(
        Effect.provideService(ProjectSettingsRepo, settings),
        Effect.provideService(SessionsRepo, sessions),
      );

    /** The project whose map the calling session generates; null when it generates none. */
    const generating = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (session === null) return null;
      const { map } = yield* settings.featureMap(session.projectId);
      return map.discovery?.session === sessionId
        ? { projectId: session.projectId, map, discovery: map.discovery }
        : null;
    });

    const update = (
      projectId: ProjectId,
      sessionId: SessionId,
      change: (map: FeatureMap, discovery: NonNullable<FeatureMap["discovery"]>) => FeatureMap,
    ) =>
      repos(
        writeFeatureMap(projectId, (map) =>
          map.discovery?.session === sessionId
            ? { map: change(map, map.discovery), output: null }
            : { error: NOT_GENERATING },
        ),
      );

    /**
     * The request once a person has settled it, or null when nobody has within one hold. The
     * bridge asks again, so a restart of Mend or a cut connection only starts the hold over.
     */
    const settled = Effect.fnUntraced(function* (request: AgentRequest) {
      const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(MEND_MCP_WAIT_HOLD);
      let current: AgentRequest | null = request;
      while (current?.status === "pending") {
        if ((yield* Clock.currentTimeMillis) >= until) return null;
        yield* Effect.sleep(ANSWER_POLL);
        current = yield* requests.byRequestId(request.id);
      }
      return current ?? request;
    });

    const reading = Effect.fn("FeatureInterviews.reading")(function* (
      caller: Caller,
      input: FeatureMapReadingInput,
    ) {
      const now = yield* generating(caller.sessionId);
      if (now === null) return textResult(NOT_GENERATING, true);
      const written = yield* update(now.projectId, caller.sessionId, (map, discovery) => ({
        ...map,
        discovery: {
          ...discovery,
          reading: {
            sources: input.sources,
            found: input.found ?? discovery.reading?.found ?? [],
          },
        },
      }));
      return written.ok ? textResult("Saved.") : textResult(written.error, true);
    });

    const answered = (asked: FeatureMapAskInput, request: AgentRequest, left: number) => {
      if (request.answers === null) return textResult(WITHDRAWN, true);
      const answer = readAnswer(asked, request.answers);
      const said = answer.skipped
        ? `They skipped "${asked.topic}": go with your recommendation, "${answer.option?.label ?? ""}".${
            answer.words === "" ? "" : ` They added: ${answer.words}`
          }`
        : answer.option === null
          ? `They answered "${asked.topic}" in their own words: ${answer.words}`
          : `They answered "${asked.topic}": ${answer.option.label}.${
              answer.words === "" ? "" : ` They added: ${answer.words}`
            }`;
      return textResult(
        `${said}\nThe answer is saved in the map charter. ${
          left > 0
            ? `You may ask ${left} more, only if a choice is still open.`
            : "That was the last question."
        }`,
      );
    };

    const ask = Effect.fn("FeatureInterviews.ask")(function* (
      caller: Caller,
      input: FeatureMapAskInput,
    ) {
      const { sessionId } = caller;
      const now = yield* generating(sessionId);
      if (now === null) return textResult(NOT_GENERATING, true);
      const { asks } = askedOf(yield* requests.listRequests(sessionId, false).pipe(Effect.orDie));
      const topics = [...new Set(asks.map(({ asked }) => topicKey(asked.topic)))];
      const earlier = asks.filter(({ asked }) => topicKey(asked.topic) === topicKey(input.topic));
      const at = topics.indexOf(topicKey(input.topic));
      const number = at === -1 ? topics.length + 1 : at + 1;
      const left = Math.max(0, FEATURE_MAP_QUESTION_LIMIT - Math.max(number, topics.length));
      // Settled already: a call that timed out before the answer came, or a topic asked twice.
      const done = earlier.findLast(({ request }) => request.answers !== null);
      if (done !== undefined && done.request.status === "resolved") {
        yield* repos(settleInterviewRequest(done.request));
        return answered(done.asked, done.request, left);
      }
      if (number > FEATURE_MAP_QUESTION_LIMIT)
        return textResult(
          `You have asked the ${FEATURE_MAP_QUESTION_LIMIT} questions this interview allows. Decide the rest yourself from what you read.`,
          true,
        );
      const waiting = earlier.find(({ request }) => request.status === "pending");
      const asked = waiting?.asked ?? {
        source: "feature-map" as const,
        kind: "ask" as const,
        number,
        limit: FEATURE_MAP_QUESTION_LIMIT,
        ...input,
      };
      const request =
        waiting?.request ??
        (yield* turns.askPerson(sessionId, {
          key: `ask:${topicKey(input.topic)}`,
          title: input.question,
          detail: asked,
          questions: askQuestions(input),
        }));
      if (request === null)
        return textResult(
          "Mend can only ask a person while this session runs as a conversation. Go with your recommendation.",
          true,
        );
      if (now.discovery.phase === "reading")
        yield* update(now.projectId, sessionId, (map, discovery) =>
          discovery.phase === "reading"
            ? { ...map, discovery: { ...discovery, phase: "questions" } }
            : map,
        );
      const reply = yield* settled(request);
      if (reply === null) return stillWaiting(FEATURE_MAP_ASK_TOOL);
      yield* repos(settleInterviewRequest(reply));
      return answered(asked, reply, left);
    });

    const proposeOutline = Effect.fn("FeatureInterviews.proposeOutline")(function* (
      caller: Caller,
      input: FeatureMapOutlineInput,
    ) {
      const { sessionId } = caller;
      const now = yield* generating(sessionId);
      if (now === null) return textResult(NOT_GENERATING, true);
      if (!inInterview(now.discovery)) {
        // Accepted while the call that proposed it was cut off.
        return now.discovery.phase === "mapping" && now.discovery.outline !== undefined
          ? textResult(acceptedText(now.discovery.outline))
          : textResult(
              `This run needs no outline. Save the features with ${FEATURE_MAP_SAVE_TOOL}.`,
              true,
            );
      }
      const { outlines } = askedOf(
        yield* requests.listRequests(sessionId, false).pipe(Effect.orDie),
      );
      const key = `outline:${createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16)}`;
      // One that waits is the one the person is looking at, perhaps with edits of theirs in it.
      // The same outline again, answered while its call was cut off, gets that answer.
      const last = outlines.at(-1)?.request;
      const known =
        outlines.find(({ request }) => request.status === "pending")?.request ??
        (last?.answers != null && last.providerRequestId.endsWith(key) ? last : undefined);
      let request = known ?? null;
      if (request === null) {
        const proposedAt = yield* Clock.currentTimeMillis;
        const written = yield* repos(
          writeFeatureMap(now.projectId, (map) => {
            const next = applyOutlineProposal(map, input, {
              sessionId,
              uid: () => randomUUID(),
              now: proposedAt,
            });
            return next?.discovery?.outline === undefined
              ? { error: NOT_GENERATING }
              : { map: next, output: next.discovery.outline };
          }),
        );
        if (!written.ok) return textResult(written.error, true);
        const [question] = outlineQuestions(written.output);
        request = yield* turns.askPerson(sessionId, {
          key,
          title: question.question.split("\n")[0] ?? question.question,
          detail: {
            source: "feature-map",
            kind: "outline",
            ...outlineCounts(written.output),
          } satisfies FeatureMapRequest,
          questions: [question],
        });
      }
      if (request === null)
        return textResult(
          "Mend can only show an outline to a person while this session runs as a conversation.",
          true,
        );
      const reply = yield* settled(request);
      if (reply === null) return stillWaiting(FEATURE_MAP_OUTLINE_TOOL);
      if (reply.answers === null) return textResult(WITHDRAWN, true);
      yield* repos(settleInterviewRequest(reply));
      const answer = readOutlineAnswer(reply.answers);
      if (!answer.accepted)
        return textResult(
          `They want the outline changed: ${answer.words}\nRevise it and call ${FEATURE_MAP_OUTLINE_TOOL} again. Nothing is mapped until they accept.`,
        );
      const after = yield* generating(sessionId);
      const outline = after?.discovery.outline;
      return outline === undefined
        ? textResult(NOT_GENERATING, true)
        : textResult(acceptedText(outline));
    });

    return FeatureInterviews.of({ reading, ask, proposeOutline });
  });

  static readonly layer: Layer.Layer<
    FeatureInterviews,
    never,
    ConversationRequestsRepo | ProjectSettingsRepo | ProtocolTurns | SessionsRepo
  > = Layer.effect(this, this.make);
}
