import type { RespondAgentRequest } from "@mend/api-contracts";
import { AgentRequestId } from "@mend/domain";
import type { AgentRequest } from "@mend/domain/workbench";
import { Effect, Schema } from "effect";

import type { MendApi } from "./mend-api.ts";
import { PermissionOutcome, type PermissionOption, type SessionUpdate } from "./protocol.ts";
import type { AcpWire } from "./wire.ts";

/** A permission a bridge asked the tool for. */
interface Asked {
  readonly providerRequestId: string;
  readonly toolCallId: string;
  /** Not one of the session's items: a call made up to carry the question. */
  readonly standalone: boolean;
  resolved: boolean;
}

const APPROVAL_OPTIONS: ReadonlyArray<PermissionOption> = [
  { optionId: "accept", name: "Allow", kind: "allow_once" },
  { optionId: "accept-for-session", name: "Allow for this session", kind: "allow_always" },
  { optionId: "decline", name: "Decline", kind: "reject_once" },
];

/** A tool's chosen option as Mend's answer to the request; null for none it offers. */
const answerOf = (request: AgentRequest, optionId: string): RespondAgentRequest | null => {
  if (request.kind === "user-input") {
    const question = request.questions?.[0];
    const index = Number(optionId.replace(/^answer:/, ""));
    const label = question?.options[index]?.label;
    return question === undefined || label === undefined
      ? null
      : { answers: { [question.id]: [label] } };
  }
  return optionId === "accept" || optionId === "accept-for-session" || optionId === "decline"
    ? { decision: optionId }
    : null;
};

const toolKindOf = (request: AgentRequest): "execute" | "edit" | "other" =>
  request.kind === "command-approval"
    ? "execute"
    : request.kind === "file-change-approval"
      ? "edit"
      : "other";

/** What the approvals of one bridge need from it. */
export interface ApprovalsContext {
  readonly localId: string;
  readonly wire: AcpWire["Service"];
  readonly mend: MendApi["Service"];
  readonly send: (update: SessionUpdate) => Effect.Effect<void>;
  /** Run in the bridge's scope, its failure logged. */
  readonly background: (name: string, effect: Effect.Effect<void, unknown>) => Effect.Effect<void>;
  /** The tool call id of the item the harness calls `providerItemId`, when the bridge has sent it. */
  readonly toolCallIdOf: (providerItemId: string) => string | null;
  /** The session's page in Mend, for a question the tool cannot show. */
  readonly sessionUrl: () => string;
  /**
   * The tool is bb: it merges permission options by kind, so a question's choices would collapse
   * into one "Allow once". Its questions go as a link to Mend instead (SLNT-1606 brings them back).
   */
  readonly bb: boolean;
  /** Whether the person stopped this turn: a `cancelled` answer then is the stop, not a dismissal. */
  readonly stopped: (turnId: string) => boolean;
}

/** A bridge's approvals (ADR 0029, "Approvals"). */
export interface Approvals {
  /** Ask the tool for a pending request, once: on the stream's word, or on a resync. */
  readonly askFor: (request: AgentRequest) => Effect.Effect<void>;
  /** Someone answered the request in Mend: close it in the tool, and drop its late answer. */
  readonly answeredElsewhere: (providerRequestId: string) => Effect.Effect<void>;
}

export const makeApprovals = (context: ApprovalsContext): Approvals => {
  const { localId, wire, mend, send, background } = context;
  const asked = new Map<string, Asked>();
  const handled = new Set<string>();

  const answeredElsewhere = (providerRequestId: string) =>
    Effect.suspend(() => {
      for (const entry of asked.values()) {
        if (entry.providerRequestId !== providerRequestId || entry.resolved) continue;
        entry.resolved = true;
        return send(
          entry.standalone
            ? {
                sessionUpdate: "tool_call_update",
                toolCallId: entry.toolCallId,
                status: "completed",
                content: [{ type: "content", content: { type: "text", text: "Answered in Mend" } }],
              }
            : {
                sessionUpdate: "tool_call_update",
                toolCallId: entry.toolCallId,
                status: "in_progress",
              },
        );
      }
      return Effect.void;
    });

  const askFor = (request: AgentRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (request.status !== "pending" || handled.has(request.id)) return;
      handled.add(request.id);
      const question = request.questions?.length === 1 ? request.questions[0] : undefined;
      const singleChoice =
        !context.bb &&
        request.kind === "user-input" &&
        question !== undefined &&
        !question.multiSelect &&
        question.options.length > 0;
      const approval =
        request.kind === "command-approval" ||
        request.kind === "file-change-approval" ||
        request.kind === "tool-permission";
      if (!approval && !singleChoice) {
        const asking =
          request.questions?.map((entry) => entry.question).join(" · ") ??
          request.title ??
          "a question";
        return yield* send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `\n\nThe agent is asking: ${asking}. Answer it in Mend: ${context.sessionUrl()}\n`,
          },
          messageId: `request:${request.id}`,
        });
      }
      const known =
        request.providerItemId === null ? null : context.toolCallIdOf(request.providerItemId);
      const entry: Asked = {
        providerRequestId: request.providerRequestId,
        toolCallId: known ?? `request:${request.id}`,
        standalone: known === null,
        resolved: false,
      };
      asked.set(request.id, entry);
      const options: ReadonlyArray<PermissionOption> = singleChoice
        ? question.options.map((option, index) => ({
            optionId: `answer:${index}`,
            name: option.label,
            kind: "allow_once",
          }))
        : APPROVAL_OPTIONS;
      yield* background(
        "asking for an approval",
        Effect.gen(function* () {
          const raw = yield* wire.request("session/request_permission", {
            sessionId: localId,
            toolCall: {
              toolCallId: entry.toolCallId,
              title: singleChoice
                ? question.question
                : (request.title ?? "The agent asks to go on"),
              kind: toolKindOf(request),
              status: "pending",
              ...(request.detail === null ? {} : { rawInput: request.detail }),
            },
            options,
          });
          const outcome = yield* Schema.decodeUnknownEffect(PermissionOutcome)(raw);
          // Someone answered it in Mend first: the tool's late answer goes nowhere.
          if (entry.resolved) return;
          const answer: RespondAgentRequest | null =
            outcome.outcome.outcome === "selected"
              ? answerOf(request, outcome.outcome.optionId)
              : singleChoice
                ? null
                : { decision: "cancel" };
          // The tool answers every open prompt `cancelled` when the turn is stopped: Mend has
          // cancelled the question itself, so there is nothing left to answer.
          if (answer === null && context.stopped(request.turnId)) return;
          if (answer === null) {
            // A question has no "no answer" in Mend: it stays open there, and the turn waits on
            // it, so the person learns where to answer it rather than watching a stuck turn.
            const asking = singleChoice ? question.question : (request.title ?? "a question");
            return yield* send({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `\n\nThe agent is still asking: ${asking}. Answer it in Mend: ${context.sessionUrl()}\n`,
              },
              messageId: `request:${request.id}`,
            });
          }
          entry.resolved = true;
          yield* mend
            .respond(AgentRequestId.make(request.id), answer)
            .pipe(
              Effect.catchTag("MendRefused", (refused) =>
                Effect.logInfo("mend acp: Mend did not take the answer", refused.message),
              ),
            );
        }),
      );
    });

  return { askFor, answeredElsewhere };
};
