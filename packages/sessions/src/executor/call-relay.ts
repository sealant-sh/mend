import { randomUUID } from "node:crypto";

import {
  ConversationTurnsRepo,
  ExecutorCallsRepo,
  ExecutorConfigurationsRepo,
  ExecutorLinksRepo,
  OrganizationMembersRepo,
  ProjectsRepo,
  SessionsRepo,
  executorCallView,
  type ExecutorCallRow,
  type ExecutorConfigurationRow,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import {
  EXECUTOR_APPROVAL_MS,
  type ExecutorApprovalInput,
  type ExecutorCall,
} from "@mend/domain/workbench";
import type { SecretCipher } from "@mend/store";
import { Context, Effect, Layer, Schema } from "effect";
import { McpSchema } from "effect/ai";

import type { Caller } from "../mend-mcp/caller.ts";
import {
  dataOf,
  executorObservations,
  hash,
  heldOf,
  Invocation,
  personSubject,
  RecordJson,
  textResult,
} from "./executor.ts";
import { ExecutorLinkAccess, failure } from "./link-access.ts";
import type { MendRunExecutor } from "./mend-run.ts";
import { type ExecutorCredentials, type ExecutorFailure, ExecutorTransport } from "./transport.ts";

/**
 * A session's calls through its organization's Executor (ADR 0026): an agent's tool call relayed
 * as the person or Mend's member, held while Executor waits for a person, and a person's answer
 * to the call they may approve.
 */
export interface ExecutorCallRelayShape {
  readonly relay: (
    caller: Caller,
    tool: string,
    input: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  readonly approve: (
    sessionId: SessionId,
    callId: string,
    userId: string,
    input: ExecutorApprovalInput,
  ) => Effect.Effect<ExecutorCall, ExecutorFailure>;
  readonly approval: (
    sessionId: SessionId,
    callId: string,
    userId: string,
  ) => Effect.Effect<
    {
      readonly call: ExecutorCall;
      readonly message: string;
      readonly inputSchema: Schema.Json;
      readonly arguments: Schema.Json;
    },
    ExecutorFailure
  >;
}

const makeExecutorCallRelay: Effect.Effect<ExecutorCallRelayShape, never, CallRelayNeeds> =
  Effect.gen(function* () {
    const executorConfigurations = yield* ExecutorConfigurationsRepo;
    const executorLinks = yield* ExecutorLinksRepo;
    const executorCalls = yield* ExecutorCallsRepo;
    const transport = yield* ExecutorTransport;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const conversation = yield* ConversationTurnsRepo;
    const { requireConfiguration, addressOf, seal, unseal, fresh } = yield* ExecutorLinkAccess;
    const sessionConfiguration = (sessionId: SessionId) =>
      Effect.gen(function* () {
        const session = yield* sessions
          .byId(sessionId)
          .pipe(Effect.mapError(() => failure("This session is unavailable.")));
        const project = yield* projects
          .byId(session.projectId)
          .pipe(Effect.mapError(() => failure("This session's project is unavailable.")));
        if (project.organizationId === null)
          return yield* failure("This project has no organization's Executor.");
        return yield* requireConfiguration(project.organizationId);
      });
    const select = (config: ExecutorConfigurationRow, accountId: string | null) =>
      Effect.gen(function* () {
        if (
          accountId !== null &&
          (yield* organizations.roleOf(config.organizationId, accountId)) !== null
        ) {
          const personal = yield* executorLinks.link(config.id, personSubject(accountId));
          if (personal?.state === "active") {
            const result = yield* Effect.result(fresh(config, personal.id));
            if (result._tag === "Success") return result.success;
          }
        }
        const member = yield* executorLinks.link(config.id, "member");
        if (member === null)
          return yield* failure(
            "Link your Executor account in Settings → You → Workspace, or ask an owner to link Mend's member.",
          );
        return yield* fresh(config, member.id);
      });
    const expire = (row: ExecutorCallRow) =>
      Effect.gen(function* () {
        if (
          (row.outcome === "held" || row.outcome === "answering") &&
          row.expiresAt !== null &&
          row.expiresAt.getTime() <= Date.now()
        ) {
          const expired: ExecutorCallRow = {
            ...row,
            outcome: "expired",
            message: "This Executor call expired. Run the tool again if it is still needed.",
            observedAt: new Date(),
            sealedResult: null,
          };
          yield* executorCalls.saveCall(expired);
          return expired;
        }
        return row;
      });
    const savedAnswer = (row: ExecutorCallRow) =>
      Effect.gen(function* () {
        const current = yield* expire(row);
        if (
          current.outcome === "held" ||
          current.outcome === "answering" ||
          current.outcome === "requested"
        )
          return textResult({
            status: current.outcome === "held" ? "approval-required" : current.outcome,
            requestId: current.id,
            message: current.message,
            expiresAt: current.expiresAt?.getTime(),
          });
        if (current.sealedResult !== null)
          return yield* unseal(McpSchema.CallToolResult, current.sealedResult);
        return textResult(
          { status: current.outcome, requestId: current.id, message: current.message },
          current.outcome !== "completed",
        );
      });
    const settle = (
      row: ExecutorCallRow,
      result: McpSchema.CallToolResult,
      config: ExecutorConfigurationRow,
      credentials: ExecutorCredentials,
      declined = false,
    ) =>
      Effect.gen(function* () {
        const held = heldOf(result);
        const data = dataOf(result);
        const invocation = Schema.is(RecordJson)(data) ? (data.invocation ?? data.tool) : null;
        const service = Schema.is(Invocation)(invocation)
          ? yield* transport
              .service(yield* addressOf(config), credentials.service, invocation.app)
              .pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
        const observations = executorObservations(result, service).map((observation) => ({
          ...observation,
          service:
            row.observations.find((previous) => previous.tool === observation.tool)?.service ??
            observation.service,
        }));
        const failed =
          result.isError ||
          (Schema.is(RecordJson)(data) &&
            Schema.is(RecordJson)(data.execution) &&
            data.execution.ok === false);
        const last = observations.at(-1);
        const expired =
          held !== null &&
          Math.min(held.expiresAt, row.createdAt.getTime() + EXECUTOR_APPROVAL_MS) <= Date.now();
        const next: ExecutorCallRow = {
          ...row,
          service: last?.service ?? row.service,
          tool: last?.tool ?? row.tool,
          observations: [...row.observations, ...observations],
          outcome: expired
            ? "expired"
            : held !== null
              ? "held"
              : declined
                ? "denied"
                : failed
                  ? "refused"
                  : "completed",
          message: expired
            ? "This Executor call expired."
            : held !== null
              ? "Executor is waiting for a person to answer in Mend."
              : declined
                ? "The person denied this Executor call."
                : failed
                  ? "Executor refused this call · observed"
                  : "Executor answered · observed",
          observedAt: new Date(),
          expiresAt:
            held === null
              ? null
              : new Date(Math.min(held.expiresAt, row.createdAt.getTime() + EXECUTOR_APPROVAL_MS)),
          sealedResult: yield* seal(McpSchema.CallToolResult, result),
        };
        yield* executorCalls.saveCall(next);
        return next;
      });
    const relay = (caller: Caller, tool: string, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (tool === "resume") {
          if (input.response !== undefined)
            return textResult(
              {
                message:
                  "Only a person can approve or deny an Executor call in Mend. Pass requestId alone to read its outcome.",
              },
              true,
            );
          if (typeof input.requestId !== "string")
            return textResult({ message: "Pass the Mend call's requestId." }, true);
          const row = yield* executorCalls.call(input.requestId);
          if (row === null || row.sessionId !== caller.sessionId)
            return textResult({ message: "That Executor call is not in this session." }, true);
          return yield* savedAnswer(row);
        }
        const id =
          caller.callKey === null ? randomUUID() : hash(`${caller.sessionId}:${caller.callKey}`);
        const now = new Date();
        let row: ExecutorCallRow = {
          id,
          sessionId: caller.sessionId,
          linkId: null,
          asUserId: null,
          asMember: true,
          approverId: caller.accountId,
          service: "Executor",
          tool,
          outcome: "requested",
          message: "Mend asked Executor · observed",
          observations: [],
          sealedResult: null,
          createdAt: now,
          observedAt: now,
          expiresAt: null,
        };
        if (!(yield* executorCalls.claimCall(row))) {
          const previous = yield* executorCalls.call(id);
          return previous === null
            ? textResult({ message: "The Executor call is unavailable." }, true)
            : yield* savedAnswer(previous);
        }
        const selection = yield* Effect.result(
          Effect.gen(function* () {
            const config = yield* sessionConfiguration(caller.sessionId);
            return { config, selected: yield* select(config, caller.accountId) };
          }),
        );
        if (selection._tag === "Failure") {
          yield* executorCalls.saveCall({
            ...row,
            outcome: "refused",
            message: selection.failure.message,
            observedAt: new Date(),
          });
          return textResult({ requestId: id, message: selection.failure.message }, true);
        }
        const { config, selected } = selection.success;
        const isMember = selected.row.subject === "member";
        const turns =
          isMember && caller.accountId === null
            ? yield* conversation.openTurns(caller.sessionId)
            : [];
        const sender =
          caller.accountId ??
          turns.find(
            (turn) => turn.status === "running" && turn.processId === caller.agentProcess?.id,
          )?.author ??
          null;
        row = {
          ...row,
          linkId: selected.row.id,
          asUserId: selected.row.userId,
          asMember: isMember,
          approverId: isMember ? sender : selected.row.userId,
        };
        yield* executorCalls.saveCall(row);
        const dispatched = yield* Effect.result(
          transport
            .mcp(yield* addressOf(config), selected.credentials.tool, "tools/call", {
              name: tool,
              arguments: input,
            })
            .pipe(
              Effect.flatMap((value) =>
                Schema.decodeUnknownEffect(McpSchema.CallToolResult)(value).pipe(
                  Effect.mapError(() => failure("Executor returned an unreadable tool result.")),
                ),
              ),
            ),
        );
        if (dispatched._tag === "Failure") {
          if (dispatched.failure.kind === "refused")
            yield* executorConfigurations.withLock(
              `link:${selected.row.id}`,
              Effect.gen(function* () {
                const link = yield* executorLinks.linkById(selected.row.id);
                if (link !== null)
                  yield* executorLinks.saveLink({
                    ...link,
                    state: "refused",
                    observedAt: new Date(),
                  });
              }),
            );
          yield* executorCalls.saveCall({
            ...row,
            outcome: "unavailable",
            message: dispatched.failure.message,
            observedAt: new Date(),
          });
          return textResult({ requestId: id, message: dispatched.failure.message }, true);
        }
        return yield* savedAnswer(
          yield* settle(row, dispatched.success, config, selected.credentials),
        );
      }).pipe(
        Effect.catch((error: ExecutorFailure) =>
          Effect.succeed(textResult({ message: error.message }, true)),
        ),
      );
    const ownCall = (sessionId: SessionId, id: string, userId: string) =>
      Effect.gen(function* () {
        const row = yield* executorCalls.call(id);
        if (row === null || row.sessionId !== sessionId || row.approverId !== userId)
          return yield* failure("This Executor approval is not yours.");
        return yield* expire(row);
      });
    const approval = (sessionId: SessionId, id: string, userId: string) =>
      Effect.gen(function* () {
        const row = yield* ownCall(sessionId, id, userId);
        if (row.outcome !== "held" || row.sealedResult === null)
          return yield* failure(
            row.outcome === "expired"
              ? "This Executor call expired."
              : "This Executor call is no longer waiting for an answer.",
          );
        const result = yield* unseal(McpSchema.CallToolResult, row.sealedResult);
        const held = heldOf(result);
        if (held === null) return yield* failure("This Executor approval is unavailable.");
        return {
          call: executorCallView(row),
          message: held.elicitation.message,
          inputSchema: held.elicitation.requestedSchema,
          arguments: (() => {
            const data = dataOf(result);
            return Schema.is(RecordJson)(data) &&
              Schema.is(RecordJson)(data.invocation) &&
              Schema.is(Schema.Json)(data.invocation.input)
              ? data.invocation.input
              : null;
          })(),
        };
      });
    const approve = (
      sessionId: SessionId,
      id: string,
      userId: string,
      input: ExecutorApprovalInput,
    ) =>
      Effect.gen(function* () {
        const row = yield* ownCall(sessionId, id, userId);
        if (row.outcome !== "held" || row.sealedResult === null) return executorCallView(row);
        const config = yield* sessionConfiguration(sessionId);
        if (row.linkId === null)
          return yield* failure("The Executor link was removed. This call cannot be approved.");
        const selected = yield* fresh(config, row.linkId);
        const result = yield* unseal(McpSchema.CallToolResult, row.sealedResult);
        const held = heldOf(result);
        if (held === null) return yield* failure("This Executor approval is unavailable.");
        if (!(yield* executorCalls.claimApproval(id, userId)))
          return executorCallView(yield* ownCall(sessionId, id, userId));
        const resumed = yield* Effect.result(
          transport
            .mcp(yield* addressOf(config), selected.credentials.tool, "tools/call", {
              name: "resume",
              arguments: { requestId: held.requestId, response: input },
            })
            .pipe(
              Effect.flatMap((value) =>
                Schema.decodeUnknownEffect(McpSchema.CallToolResult)(value).pipe(
                  Effect.mapError(() =>
                    failure("Executor returned an unreadable approval result."),
                  ),
                ),
              ),
            ),
        );
        if (resumed._tag === "Failure")
          return yield* executorCalls.saveCall({
            ...row,
            outcome: "unavailable",
            message:
              "The answer was sent, but Executor's result was not observed. Do not repeat a mutation without checking its service.",
            observedAt: new Date(),
            sealedResult: null,
          });
        return executorCallView(
          yield* settle(
            row,
            resumed.success,
            config,
            selected.credentials,
            input.action === "decline",
          ),
        );
      });
    return { relay, approval, approve };
  });

export class ExecutorCallRelay extends Context.Service<ExecutorCallRelay, ExecutorCallRelayShape>()(
  "@mend/sessions/executor/ExecutorCallRelay",
) {
  static readonly layerNoDeps: Layer.Layer<
    ExecutorCallRelay,
    never,
    CallRelayNeeds | MendRunExecutor | SecretCipher
  > = Layer.effect(ExecutorCallRelay, makeExecutorCallRelay);

  static readonly layer: Layer.Layer<
    ExecutorCallRelay,
    never,
    Exclude<CallRelayNeeds, ExecutorLinkAccess> | MendRunExecutor | SecretCipher
  > = ExecutorCallRelay.layerNoDeps.pipe(Layer.provide(ExecutorLinkAccess.layer));
}

type CallRelayNeeds =
  | ExecutorLinkAccess
  | ExecutorTransport
  | ExecutorCallsRepo
  | ExecutorConfigurationsRepo
  | ExecutorLinksRepo
  | SessionsRepo
  | ProjectsRepo
  | OrganizationMembersRepo
  | ConversationTurnsRepo;
