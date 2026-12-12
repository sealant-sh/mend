import { hash } from "node:crypto";

import {
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  OrchestrationV2AppThread,
  OrchestrationV2RunAttempt,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2Checkpoint,
  type EventId,
  type ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@mend/t3-contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { replayBytes } from "./model.ts";

/** Encodes through the vendored schema, so a mapping bug is caught here and never sent. */
const printer = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encode = Schema.encodeUnknownExit(Schema.toCodecJson(schema));
  return (value: S["Type"]): string | Error => {
    const exit = encode(value);
    return Exit.isSuccess(exit) ? JSON.stringify(exit.value) : new Error(String(exit.cause));
  };
};

export const printProject = printer(OrchestrationProjectShell);

export const printThreadShell = printer(OrchestrationV2ThreadShell);

const printAppThread = printer(OrchestrationV2AppThread);

const printAttempt = printer(OrchestrationV2RunAttempt);

const printNode = printer(OrchestrationV2ExecutionNode);

const printSubagent = printer(OrchestrationV2Subagent);

const printProviderTurn = printer(OrchestrationV2ProviderTurn);

const printRun = printer(OrchestrationV2Run);

const printRequest = printer(OrchestrationV2RuntimeRequest);

const printMessage = printer(OrchestrationV2ConversationMessage);

const printTurnItem = printer(OrchestrationV2TurnItem);

const printPlan = printer(OrchestrationV2PlanArtifact);

const printContextTransfer = printer(OrchestrationV2ContextTransfer);

const printContextHandoff = printer(OrchestrationV2ContextHandoff);

const printProviderSession = printer(OrchestrationV2ProviderSession);

const printProviderThread = printer(OrchestrationV2ProviderThread);

const printCheckpointScope = printer(OrchestrationV2CheckpointScope);

const printCheckpoint = printer(OrchestrationV2Checkpoint);

/** One entity of a thread projection, the event that upserts it, and its print. */
interface ThreadEntity {
  readonly key: string;
  readonly fingerprint: string;
  readonly bytes: number;
  readonly event: (base: {
    readonly id: EventId;
    readonly threadId: ThreadId;
    readonly occurredAt: DateTime.Utc;
  }) => OrchestrationV2DomainEvent;
}

const widenToWholeRunGraphs = (
  projection: OrchestrationV2ThreadProjection,
  encodeFailures: ReadonlySet<string>,
): ReadonlySet<string> => {
  const failed = new Set(encodeFailures);
  const brokenRuns = new Set(
    projection.runs
      .filter(
        (run) =>
          failed.has(`run:${run.id}`) ||
          projection.attempts.some(
            (attempt) => attempt.runId === run.id && failed.has(`attempt:${attempt.id}`),
          ) ||
          projection.nodes.some((node) => node.runId === run.id && failed.has(`node:${node.id}`)) ||
          projection.providerTurns.some(
            (turn) =>
              failed.has(`provider-turn:${turn.id}`) &&
              projection.attempts.some(
                (attempt) => attempt.id === turn.runAttemptId && attempt.runId === run.id,
              ),
          ),
      )
      .map((run) => run.id),
  );
  for (const runId of brokenRuns) failed.add(`run:${runId}`);
  for (const attempt of projection.attempts)
    if (brokenRuns.has(attempt.runId)) failed.add(`attempt:${attempt.id}`);
  for (const node of projection.nodes)
    if (node.runId !== null && brokenRuns.has(node.runId)) failed.add(`node:${node.id}`);
  for (const turn of projection.providerTurns)
    if (failed.has(`node:${turn.nodeId}`) || failed.has(`attempt:${turn.runAttemptId}`))
      failed.add(`provider-turn:${turn.id}`);
  for (const scope of projection.checkpointScopes)
    if (failed.has(`node:${scope.nodeId}`)) failed.add(`checkpoint-scope:${scope.id}`);
  for (const checkpoint of projection.checkpoints)
    if (
      (checkpoint.runId !== null && brokenRuns.has(checkpoint.runId)) ||
      failed.has(`checkpoint-scope:${checkpoint.scopeId}`)
    )
      failed.add(`checkpoint:${checkpoint.id}`);
  for (const message of projection.messages)
    if (message.runId !== null && brokenRuns.has(message.runId))
      failed.add(`message:${message.id}`);
  for (const item of projection.turnItems)
    if (item.runId !== null && brokenRuns.has(item.runId)) failed.add(`item:${item.id}`);
  for (const plan of projection.plans)
    if (plan.runId !== null && brokenRuns.has(plan.runId)) failed.add(`plan:${plan.id}`);
  for (const request of projection.runtimeRequests)
    if (failed.has(`node:${request.nodeId}`)) failed.add(`request:${request.id}`);
  return failed;
};

/**
 * A projection's entities, each encoded through its vendored schema. One that does not encode is
 * logged and left out, of the events and of the snapshot alike: a mapping bug never reaches a
 * client as a defect.
 */
export const printProjection = (
  projection: OrchestrationV2ThreadProjection,
  purpose: "snapshot" | "watch",
): Effect.Effect<{
  readonly projection: OrchestrationV2ThreadProjection;
  readonly entities: ReadonlyArray<ThreadEntity>;
}> =>
  Effect.gen(function* () {
    const entities: Array<ThreadEntity> = [];
    const encodeFailures = new Set<string>();
    const add = (key: string, print: string | Error, event: ThreadEntity["event"]) => {
      if (print instanceof Error) {
        encodeFailures.add(key);
        return Effect.logError("t3 gateway could not encode a thread entity", {
          threadId: projection.thread.id,
          key,
          cause: print.message,
        });
      }
      // HTTP only needs validation. A watch compares sends, but keeping every encoded
      // command and reply would retain a second copy of the conversation for replay.
      if (purpose === "watch") {
        entities.push({
          key,
          fingerprint: hash("sha256", print, "base64"),
          bytes: replayBytes(print),
          event,
        });
      }
      return Effect.void;
    };
    const thread = projection.thread;
    yield* add("thread", printAppThread(thread), (base) => ({
      ...base,
      type: "thread.metadata-updated",
      payload: thread,
    }));
    for (const session of projection.providerSessions) {
      yield* add(`provider-session:${session.id}`, printProviderSession(session), (base) => ({
        ...base,
        type: "provider-session.updated",
        payload: session,
      }));
    }
    for (const providerThread of projection.providerThreads) {
      yield* add(
        `provider-thread:${providerThread.id}`,
        printProviderThread(providerThread),
        (base) => ({ ...base, type: "provider-thread.updated", payload: providerThread }),
      );
    }
    for (const run of projection.runs) {
      yield* add(`run:${run.id}`, printRun(run), (base) => ({
        ...base,
        runId: run.id,
        type: "run.updated",
        payload: run,
      }));
    }
    for (const attempt of projection.attempts) {
      yield* add(`attempt:${attempt.id}`, printAttempt(attempt), (base) => ({
        ...base,
        type: "run-attempt.updated",
        payload: attempt,
      }));
    }
    for (const node of projection.nodes) {
      yield* add(`node:${node.id}`, printNode(node), (base) => ({
        ...base,
        type: "node.updated",
        payload: node,
      }));
    }
    for (const agent of projection.subagents) {
      yield* add(`subagent:${agent.id}`, printSubagent(agent), (base) => ({
        ...base,
        type: "subagent.updated",
        payload: agent,
      }));
    }
    for (const turn of projection.providerTurns) {
      yield* add(`provider-turn:${turn.id}`, printProviderTurn(turn), (base) => ({
        ...base,
        type: "provider-turn.updated",
        payload: turn,
      }));
    }
    for (const request of projection.runtimeRequests) {
      yield* add(`request:${request.id}`, printRequest(request), (base) => ({
        ...base,
        type: "runtime-request.updated",
        payload: request,
      }));
    }
    for (const message of projection.messages) {
      yield* add(`message:${message.id}`, printMessage(message), (base) => ({
        ...base,
        type: "message.updated",
        payload: message,
      }));
    }
    for (const scope of projection.checkpointScopes) {
      yield* add(`checkpoint-scope:${scope.id}`, printCheckpointScope(scope), (base) => ({
        ...base,
        type: "checkpoint-scope.created",
        payload: scope,
      }));
    }
    for (const checkpoint of projection.checkpoints) {
      yield* add(`checkpoint:${checkpoint.id}`, printCheckpoint(checkpoint), (base) => ({
        ...base,
        type: "checkpoint.captured",
        payload: checkpoint,
      }));
    }
    for (const item of projection.turnItems) {
      yield* add(`item:${item.id}`, printTurnItem(item), (base) => ({
        ...base,
        type: "turn-item.updated",
        payload: item,
      }));
    }
    for (const transfer of projection.contextTransfers) {
      yield* add(`context-transfer:${transfer.id}`, printContextTransfer(transfer), (base) => ({
        ...base,
        type: "context-transfer.updated",
        payload: transfer,
      }));
    }
    for (const handoff of projection.contextHandoffs) {
      yield* add(`context-handoff:${handoff.id}`, printContextHandoff(handoff), (base) => ({
        ...base,
        type: "context-handoff.updated",
        payload: handoff,
      }));
    }
    for (const plan of projection.plans) {
      yield* add(`plan:${plan.id}`, printPlan(plan), (base) => ({
        ...base,
        type: "plan.updated",
        payload: plan,
      }));
    }
    if (encodeFailures.size === 0) return { projection, entities };
    const failed = widenToWholeRunGraphs(projection, encodeFailures);
    const kept = <A extends { readonly id: string }>(prefix: string, values: ReadonlyArray<A>) =>
      values.filter((value) => !failed.has(`${prefix}:${value.id}`));
    return {
      projection: {
        ...projection,
        runs: kept("run", projection.runs),
        attempts: kept("attempt", projection.attempts),
        nodes: kept("node", projection.nodes),
        subagents: kept("subagent", projection.subagents),
        providerTurns: kept("provider-turn", projection.providerTurns),
        checkpointScopes: kept("checkpoint-scope", projection.checkpointScopes),
        checkpoints: kept("checkpoint", projection.checkpoints),
        runtimeRequests: kept("request", projection.runtimeRequests),
        messages: kept("message", projection.messages),
        turnItems: kept("item", projection.turnItems),
        plans: kept("plan", projection.plans),
        contextTransfers: kept("context-transfer", projection.contextTransfers),
        contextHandoffs: kept("context-handoff", projection.contextHandoffs),
        visibleTurnItems: projection.visibleTurnItems
          .filter((row) => !failed.has(`item:${row.item.id}`))
          .map((row, position) => ({ ...row, position })),
      },
      entities: entities.filter((entity) => !failed.has(entity.key)),
    };
  });
