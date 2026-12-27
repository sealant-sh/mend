import {
  InvalidHistoryCursor,
  MendApi,
  ConversationItemsPage,
  ConversationTurnsPage,
  ConversationRequestsPage,
  CurrentUser,
  ProtocolSessionNotLive,
  NotFound,
  AgentRequestResolved,
  SessionNotSteerable,
  SessionTranscript,
  TranscriptEvent,
} from "@mend/api-contracts";
import {
  type HistoryCursor,
  ConversationItemsRepo,
  ConversationTurnsRepo,
  ConversationRequestsRepo,
  SessionControlEventsRepo,
  SessionHistoryRepo,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import { ConversationActions, settleInterviewRequest } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { SessionSteering } from "../../../session-steering.ts";

/** The sessions group's conversation history: turns, items, agent requests, control events, native history and the transcript. */

/** How many items one history window holds by default, and at most. */
const HISTORY_ITEMS = 30;
const HISTORY_ITEMS_MAX = 100;

/** A history cursor as clients pass it back: `<created at, ISO>~<item id>~<turn ordinal>`. */
const historyCursorText = (cursor: HistoryCursor | null): string | null =>
  cursor === null ? null : `${cursor.createdAt.toISOString()}~${cursor.id}~${cursor.ordinal}`;

const historyCursorOf = (text: string): HistoryCursor | null => {
  const [at, id, ordinal] = text.split("~");
  const createdAt = new Date(at ?? "");
  const turn = Number(ordinal);
  return id === undefined ||
    id === "" ||
    Number.isNaN(createdAt.getTime()) ||
    !Number.isSafeInteger(turn)
    ? null
    : { createdAt, id, ordinal: turn };
};

/** The history window a request names, for a session the caller can see. */
const historyWindowOf = (
  id: SessionId,
  query: { readonly before?: string | undefined; readonly limit?: string | undefined },
) =>
  Effect.gen(function* () {
    yield* (yield* ProjectAccess).session(id);
    const before = query.before === undefined ? null : historyCursorOf(query.before);
    if (query.before !== undefined && before === null)
      return yield* new InvalidHistoryCursor({ cursor: query.before });
    const rawLimit = Number(query.limit ?? HISTORY_ITEMS);
    const limit =
      Number.isSafeInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, HISTORY_ITEMS_MAX)
        : HISTORY_ITEMS;
    return yield* (yield* ConversationItemsRepo).historyWindow(id, before, limit);
  });

export const listTurnsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listTurns",
  ({ params }) =>
    Effect.gen(function* () {
      const conversation = yield* ConversationTurnsRepo;
      yield* (yield* ProjectAccess).session(params.id);
      return yield* conversation.listConversationTurns(params.id);
    }),
);

export const listItemsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listItems",
  ({ params, query }) =>
    Effect.gen(function* () {
      const conversation = yield* ConversationItemsRepo;
      yield* (yield* ProjectAccess).session(params.id);
      const rawAfter = Number(query.after ?? "0");
      const rawLimit = Number(query.limit ?? "100");
      const after = Number.isSafeInteger(rawAfter) && rawAfter >= 0 ? rawAfter : 0;
      const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
      return yield* conversation.listItems(params.id, after, limit);
    }),
);

export const historyItemsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "historyItems",
  ({ params, query }) =>
    Effect.gen(function* () {
      const window = yield* historyWindowOf(params.id, query);
      return new ConversationItemsPage({
        items: window.items,
        next: historyCursorText(window.next),
        feed: window.feed,
      });
    }),
);

export const historyTurnsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "historyTurns",
  ({ params, query }) =>
    Effect.gen(function* () {
      const window = yield* historyWindowOf(params.id, query);
      return new ConversationTurnsPage({
        turns: yield* (yield* ConversationItemsRepo).turnsInRange(params.id, window.range),
        next: historyCursorText(window.next),
      });
    }),
);

export const historyRequestsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "historyRequests",
  ({ params, query }) =>
    Effect.gen(function* () {
      const window = yield* historyWindowOf(params.id, query);
      return new ConversationRequestsPage({
        requests: yield* (yield* ConversationItemsRepo).requestsInRange(params.id, window.range),
        next: historyCursorText(window.next),
      });
    }),
);

export const listAgentRequestsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listAgentRequests",
  ({ params, query }) =>
    Effect.gen(function* () {
      const conversation = yield* ConversationRequestsRepo;
      yield* (yield* ProjectAccess).session(params.id);
      return yield* conversation.listRequests(params.id, query.pending === "1").pipe(Effect.orDie);
    }),
);

export const respondAgentRequestHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "respondAgentRequest",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const asked = yield* steering.agentRequest(params.id);
      const conversationActions = yield* ConversationActions;
      const caller = yield* CurrentUser;
      const answered = yield* conversationActions
        .respondRequest(params.id, payload, caller.user.id)
        .pipe(
          Effect.catchTag("ProtocolHostNotLiveError", (error) =>
            Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
          ),
          Effect.catchTag("AgentRequestNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("AgentRequestAlreadyResolvedError", () =>
            Effect.fail(new AgentRequestResolved({ requestId: params.id })),
          ),
          // Only a person's process's own person answers its questions (docs/adr/0016).
          Effect.catchTag("SessionTurnRefusedError", (error) =>
            Effect.fail(
              new SessionNotSteerable({ sessionId: asked.session.id, message: error.message }),
            ),
          ),
        );
      // An answer to the feature map's interview goes into its charter now; the agent's waiting
      // call would write it too, once it next looks.
      yield* settleInterviewRequest(answered);
      return answered;
    }),
);

export const controlEventsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "controlEvents",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      return yield* (yield* SessionControlEventsRepo).listForSession(params.id);
    }),
);

export const nativeHistoryHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "nativeHistory",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const history = yield* SessionHistoryRepo;
      return yield* history.read(params.id);
    }),
);

export const transcriptHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "transcript",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const engineConversationActions = yield* ConversationActions;
      const result = yield* engineConversationActions
        .transcript(params.id)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
      return new SessionTranscript({
        sourceHarness: result.sourceHarness,
        events: result.events.map((event) =>
          event.kind === "page"
            ? new TranscriptEvent({
                kind: "page",
                text: null,
                name: null,
                command: null,
                output: null,
                page: event.page,
              })
            : new TranscriptEvent({
                kind: event.kind,
                text: "text" in event ? event.text : null,
                name: event.kind === "tool" ? event.name : null,
                command: event.kind === "tool" ? event.command : null,
                output: event.kind === "tool" ? event.output : null,
              }),
        ),
      });
    }),
);
