import { codexSubAgentActivityOf } from "@mend/agent-conversation/codex-sub-agents";
import {
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  type HarnessTurn,
  SessionProcessObservationsRepo,
  SessionLaunchRecordsRepo,
  McpAppsRepo,
} from "@mend/db";
import type { StorageUnavailable } from "@mend/db";
import { AgentTurnSteerId } from "@mend/domain";
import type { AgentEvent } from "@mend/domain/workbench";
import { forkSealantBackground } from "@mend/sealant";
import { logFailureByName } from "@mend/telemetry";
import { Deferred, Effect, Layer, Schema, Scope } from "effect";
import * as Context from "effect/Context";

import { captureMcpApp } from "../mcp-app-capture.ts";
import { retried } from "../storage-retry.ts";
import { HostedProcesses } from "./registry.ts";
import {
  INTERRUPTED_BY_HAND_OVER,
  type ProviderEventPosition,
  type HostedProcess,
  claimOf,
  released,
  turnEnded,
} from "./shared.ts";
import { ProtocolTurnDispatch } from "./turn-dispatch.ts";
import { ProtocolTurnSettles } from "./turn-settles.ts";

/** An agent's events as the conversation's rows and live feed. */
export interface ProtocolEventProjectionShape {
  /** One event of a hosted process, written to the conversation it belongs to. */
  readonly projectEvent: (
    entry: HostedProcess,
    event: AgentEvent,
    position: ProviderEventPosition,
  ) => Effect.Effect<void, StorageUnavailable>;
}

/** An agent's events as the conversation's turns, items and requests, and what they start next. */
export class ProtocolEventProjection extends Context.Service<
  ProtocolEventProjection,
  ProtocolEventProjectionShape
>()("@mend/sessions/protocol-host/ProtocolEventProjection") {
  static readonly make: Effect.Effect<
    ProtocolEventProjectionShape,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ConversationItemsRepo
    | ConversationRequestsRepo
    | SessionProcessObservationsRepo
    | SessionLaunchRecordsRepo
    | McpAppsRepo
    | Scope.Scope
    | HostedProcesses
    | ProtocolTurnSettles
    | ProtocolTurnDispatch
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationSteers = yield* ConversationSteersRepo;
    const conversationItems = yield* ConversationItemsRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const sessions = yield* SessionLaunchRecordsRepo;
    const apps = yield* McpAppsRepo;
    const scope = yield* Effect.scope;
    const { turnTraces, capturing, hosted, lookupTurn, heldByNoDispatch, waitingHarness } =
      yield* HostedProcesses;
    const { settleCompletion } = yield* ProtocolTurnSettles;
    const { dispatchNext } = yield* ProtocolTurnDispatch;

    const openHarness = (
      entry: HostedProcess,
      harness: HarnessTurn,
    ): Effect.Effect<void, StorageUnavailable> =>
      Effect.gen(function* () {
        const opening = yield* conversationTurns.openHarnessTurn(
          entry.process.sessionId,
          entry.process.id,
          harness.providerTurnId,
          harness.reason,
          harness.payer,
        );
        if (opening._tag === "Recorded") {
          if (entry.parked === harness) entry.parked = null;
          if (opening.turn.status !== "running") entry.activeTurns.delete(harness.providerTurnId);
          // Started after the process was told to stop (a goal, a queued prompt): it ends with
          // the process, under its person (decision 6, "The stop").
          if (entry.stopping && opening.turn.status === "running")
            yield* conversationDispatch.completeTurn(
              harness.providerTurnId,
              entry.process.sessionId,
              "interrupted",
              null,
              INTERRUPTED_BY_HAND_OVER,
            );
          return;
        }
        const claim = yield* conversationDispatch.unsentClaim(entry.process.id);
        if (
          claim !== null &&
          heldByNoDispatch(claim.attempt) &&
          waitingHarness(entry) === harness
        ) {
          released(
            entry,
            harness,
            yield* conversationDispatch.putBackOwn(claimOf(entry, claim.attempt), { harness }),
          );
          return;
        }
        yield* Effect.logWarning(
          "protocol host: the harness opened a turn while another turn holds the process",
        ).pipe(
          Effect.annotateLogs({
            processId: entry.process.id,
            providerTurnId: harness.providerTurnId,
          }),
        );
      });

    const projectEvent = Effect.fnUntraced(function* (
      entry: HostedProcess,
      event: AgentEvent,
      position: ProviderEventPosition,
    ) {
      switch (event._tag) {
        case "session.ready":
          if (event.providerSessionId !== null) {
            yield* sessionProcessObservations.setProviderSessionId(
              entry.process.id,
              event.providerSessionId,
            );
            entry.nativeIdentity = event.providerSessionId;
            if (!entry.candidate) {
              yield* sessions.setProviderSessionId(
                entry.process.sessionId,
                event.providerSessionId,
              );
              yield* entry.hooks.onSessionReady?.(event.providerSessionId) ?? Effect.void;
            }
          }
          return;
        case "turn.started": {
          // Only a dispatch's own send binds a turn: what starts while its answer is out.
          const phase = entry.dispatch;
          if (phase._tag !== "Writing") return;
          const send = phase.send;
          if (send.started !== null) {
            if (send.started !== event.providerTurnId)
              yield* Effect.logWarning(
                "protocol host: a second turn started while a send was out",
              ).pipe(
                Effect.annotateLogs({
                  turnId: phase.turn.id,
                  providerTurnId: event.providerTurnId,
                }),
              );
            return;
          }
          send.started = event.providerTurnId;
          entry.activeTurns.add(event.providerTurnId);
          yield* conversationDispatch.bindOwnSend(
            claimOf(entry, phase.attempt),
            event.providerTurnId,
            send.payer,
          );
          yield* turnTraces.begin(phase.turn, event.providerTurnId);
          yield* entry.live({
            type: "turn.started",
            processId: entry.process.id,
            providerTurnId: event.providerTurnId,
          });
          return;
        }
        case "harness-turn.started": {
          entry.activeTurns.add(event.providerTurnId);
          // Nobody sent it: it runs on whatever login the workspace holds, the person's whose
          // process it is in a person-layout executor. Parked first, so that a dispatch freeing
          // the process meanwhile records it in the same move.
          const harness: HarnessTurn = {
            providerTurnId: event.providerTurnId,
            reason: event.reason,
            payer: entry.holds,
          };
          entry.parked = harness;
          yield* openHarness(entry, harness);
          yield* entry.live({
            type: "turn.started",
            processId: entry.process.id,
            providerTurnId: event.providerTurnId,
          });
          return;
        }
        case "turn.completed": {
          // The caller that detached the process owns settlement after its output closes.
          if (hosted.get(entry.process.id) !== entry) return;
          // The turn reads ended before its checkpoint is taken (`onTurnCompleted`): a message
          // sent in between waits for the checkpoint in `dispatchNext`.
          const sealed = yield* Deferred.make<void>();
          entry.sealing = sealed;
          yield* settleCompletion(entry, event).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (entry.sealing === sealed) entry.sealing = null;
                return Deferred.succeed(sealed, undefined);
              }),
            ),
          );
          yield* entry.live(turnEnded(entry.process.id, event));
          yield* forkSealantBackground(dispatchNext(entry), scope);
          return;
        }
        case "drain.ended":
          yield* forkSealantBackground(dispatchNext(entry), scope);
          return;
        case "steer.taken": {
          // The id comes back from the harness: one that isn't a steer id is no steer of Mend's.
          const steerId = Schema.decodeUnknownOption(AgentTurnSteerId)(event.steerId);
          if (steerId._tag === "Some")
            yield* conversationSteers.markTurnSteerTaken(steerId.value, entry.process.id);
          return;
        }
        case "item.updated": {
          const turn = yield* lookupTurn(entry.process.sessionId, event.item.providerTurnId);
          // A background task or a Codex sub-agent outlives the turn that started it and keeps
          // reporting there: the item that says it ended can come after the turn's own end.
          const outlivesTurn =
            event.item.kind === "task" || codexSubAgentActivityOf(event.item.data) !== null;
          if (turn === null || (turn.status !== "running" && !outlivesTurn)) return;
          const item = yield* conversationItems.upsertItem({
            ...event.item,
            sessionId: entry.process.sessionId,
            processId: entry.process.id,
            turnId: turn.id,
            providerOutputSeq: position.outputSequence,
            providerEventIndex: position.eventIndex,
            afterSkippedOutput: position.afterSkippedOutput,
          });
          yield* entry.live({
            type: item.status === "in-progress" ? "item.upsert" : "item.completed",
            item,
          });
          if (
            entry.adapter.mcpApps !== undefined &&
            item.status === "completed" &&
            !capturing.has(item.id)
          ) {
            capturing.add(item.id);
            yield* captureMcpApp(apps, item, entry.adapter.mcpApps).pipe(
              Effect.ensuring(Effect.sync(() => capturing.delete(item.id))),
              logFailureByName("protocol host: an MCP app was not captured", { itemId: item.id }),
              Effect.forkIn(scope),
            );
          }
          return;
        }
        case "content.delta":
          // Adapters also emit an idempotent whole-item update after every delta. Persisting only
          // that update prevents replay from appending the same fragment twice.
          return;
        case "request.opened": {
          const turn = yield* lookupTurn(entry.process.sessionId, event.request.providerTurnId);
          // A request that races turn completion must not re-open after cancelOpenForTurn ran;
          // the adapter's own close/cancel path answers the held response.
          if (turn === null || turn.status !== "running") return;
          const request = yield* conversationRequests.openRequest({
            ...event.request,
            sessionId: entry.process.sessionId,
            processId: entry.process.id,
            turnId: turn.id,
          });
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.live({ type: "approval.requested", request });
          return;
        }
        case "request.resolved":
          yield* conversationRequests.resolveProviderRequest(
            entry.process.id,
            event.providerRequestId,
          );
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.live({
            type: "approval.resolved",
            processId: entry.process.id,
            providerRequestId: event.providerRequestId,
            disposition: event.disposition === "cancelled" ? "cancelled" : "answered",
          });
          return;
        case "runtime.warning":
          yield* Effect.logWarning(event.message).pipe(
            Effect.annotateLogs({ processId: entry.process.id, harness: entry.process.harness }),
          );
          return;
        case "runtime.error":
          // A process Mend detached itself (a stop, a hand-over, a relaunch) ends its output
          // because Mend aborted it; whoever detached it settles its turns. A hand-over leaves
          // the queued ones for the conversation's next process (decision 6), which takes them
          // when it attaches, and a sweep here would cancel them first (2026-10-09, e4028ea7).
          if (entry.stopping || hosted.get(entry.process.id) !== entry) return;
          hosted.delete(entry.process.id);
          yield* Effect.logError(event.message).pipe(
            Effect.annotateLogs({ processId: entry.process.id, harness: entry.process.harness }),
          );
          // Close the adapter first: it answers held provider requests and stops the output
          // fiber, so no request.opened can land after the cancel sweep below.
          yield* entry.adapter
            .close()
            .pipe(Effect.ignore({ log: "Debug", message: "protocol host: close failed; skipped" }));
          // Nobody else will end these turns: the process is no longer hosted. An output that
          // ended because storage went away (a Postgres restart takes sealant's reads with it)
          // finds storage away here too, so the sweep lands once it is back, never reads
          // "running" for good.
          yield* retried(
            conversationDispatch.cancelOpenForProcess(entry.process.id),
            "protocol host: an ended process's turns were not cancelled · retrying",
            { processId: entry.process.id },
          );
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.pipe.close;
          yield* entry.release;
      }
    });

    /** Every turn queued for the session on another process moves onto `to`. */

    return ProtocolEventProjection.of({ projectEvent });
  });

  static readonly layerNoDeps: Layer.Layer<
    ProtocolEventProjection,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ConversationItemsRepo
    | ConversationRequestsRepo
    | SessionProcessObservationsRepo
    | SessionLaunchRecordsRepo
    | McpAppsRepo
    | HostedProcesses
    | ProtocolTurnSettles
    | ProtocolTurnDispatch
  > = Layer.effect(this, this.make);
}
