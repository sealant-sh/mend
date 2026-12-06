import { type AgentBackgroundWork, type AgentQuiescence } from "@mend/agent-protocol";
import {
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationRequestsRepo,
} from "@mend/db";
import { type SessionProcessId } from "@mend/domain";
import { RollbackRefusedError } from "@mend/domain/workbench";
import { McpAppError } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { memoizedLayer } from "./engine/memoized-layer.ts";
import { SessionScopeRegistry } from "./engine/session-scope-registry.ts";
import { McpAppConnections } from "./mcp-app-connections.ts";
import { ProtocolAttachments } from "./protocol-host/attachments.ts";
import { ProtocolHostInternalsLayer } from "./protocol-host/internals.ts";
import { HostedProcesses } from "./protocol-host/registry.ts";
import {
  ProtocolHostNotLiveError,
  INTERRUPTED_BY_HAND_OVER,
  type AttachProtocolProcessInput,
  type RehydrateProtocolProcessInput,
  claimOf,
  type ProtocolHostShape,
  protocolFailed,
  type ProtocolHostRequirements,
} from "./protocol-host/shared.ts";
import { retried } from "./storage-retry.ts";

/**
 * Process-local ownership of live protocol adapters. Durable turns, items, requests, and replay
 * identities stay in the conversation repos; this service owns only byte streams and pending calls.
 * What is said into a hosted process's conversation goes through `ProtocolTurns`.
 */
export class ProtocolHost extends Context.Service<ProtocolHost, ProtocolHostShape>()(
  "@mend/sessions/ProtocolHost",
) {
  /** The host and the MCP app connections of its processes, over the host's own parts. */
  static readonly make: Effect.Effect<
    Context.Context<ProtocolHost | McpAppConnections>,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ConversationRequestsRepo
    | HostedProcesses
    | ProtocolAttachments
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationSteers = yield* ConversationSteersRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const {
      hosted,
      stoppedCandidates,
      requestPriority,
      handingOver,
      heldByNoDispatch,
      waitQuiescent,
      quiescence,
    } = yield* HostedProcesses;
    const { attachInternal } = yield* ProtocolAttachments;

    const attach = Effect.fn("ProtocolHost.attach")(function* (input: AttachProtocolProcessInput) {
      yield* attachInternal(input, null);
    });

    const rehydrate = Effect.fn("ProtocolHost.rehydrate")(function* (
      input: RehydrateProtocolProcessInput,
    ) {
      if (hosted.has(input.process.id)) return;
      const about = { processId: input.process.id };
      // Each read and write before the attach waits out a storage blip, as the steers' recovery
      // below does: a boot recovery that died on one left a live agent with nothing hosting it,
      // past the relaunch that only a typed failure reaches.
      const turns = yield* retried(
        Effect.suspend(() => conversationTurns.listTurns(input.process.sessionId)),
        "protocol host: a rehydrate could not read the conversation · retrying",
        about,
      );
      const processTurns = turns.filter((turn) => turn.processId === input.process.id);
      // A turn dispatched but never acknowledged (the restart landed between the
      // adapter send and setProviderTurnId) cannot be correlated with the
      // replay — fail it honestly rather than guess.
      for (const orphan of processTurns) {
        if (orphan.status !== "running" || orphan.providerTurnId !== null) continue;
        const failed = yield* retried(
          Effect.suspend(() => conversationDispatch.failUnconfirmedTurn(orphan.id)),
          "protocol host: a rehydrate could not fail an unconfirmed turn · retrying",
          { ...about, turnId: orphan.id },
        );
        if (failed !== null) yield* input.hooks.onTurnCompleted(failed);
      }
      // In the order they started, not their ordinals: a turn the harness opened on its own
      // takes the next ordinal while a turn queued before it waits behind it.
      const replayProviderTurnIds = processTurns
        .toSorted(
          (a, b) =>
            (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0) || a.ordinal - b.ordinal,
        )
        .flatMap((turn) => (turn.providerTurnId === null ? [] : [turn.providerTurnId]));
      const requests = yield* retried(
        Effect.suspend(() => conversationRequests.listRequests(input.process.sessionId, false)),
        "protocol host: a rehydrate could not read the requests · retrying",
        about,
      );
      const resolvedProviderRequestIds = new Set(
        requests
          .filter(
            (request) => request.processId === input.process.id && request.status !== "pending",
          )
          .map((request) => request.providerRequestId),
      );
      // A response caught mid-delivery reads `sending` forever; make it answerable again.
      yield* retried(
        Effect.suspend(() => conversationRequests.resetSendingResponses(input.process.id)),
        "protocol host: a rehydrate's responses caught mid-send were not reset · retrying",
        about,
      );
      yield* retried(
        Effect.suspend(() => conversationSteers.recoverSendingSteers(input.process.id)),
        "protocol host: a rehydrate's steers caught mid-send were not recovered · retrying",
        about,
      );
      yield* attachInternal(input, {
        replayProviderTurnIds,
        resolvedProviderRequestIds,
        turnSelections: new Map(
          processTurns.flatMap((turn) =>
            turn.providerTurnId === null ? [] : [[turn.providerTurnId, turn.selection]],
          ),
        ),
        completedProviderTurnIds: new Set(
          processTurns.flatMap((turn) =>
            turn.providerTurnId !== null && turn.status !== "running" && turn.status !== "queued"
              ? [turn.providerTurnId]
              : [],
          ),
        ),
      });
    });

    const detach = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const entry = hosted.get(processId);
      if (entry === undefined) return;
      hosted.delete(processId);
      yield* entry.adapter.close();
      entry.abort.abort();
      yield* entry.release;
      yield* entry.flushItems;
    });

    const detachAfter = <A, E, R>(
      processId: SessionProcessId,
      stop: Effect.Effect<A, E, R>,
      stopped: (result: A) => boolean,
    ): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const entry = hosted.get(processId);
        if (entry === undefined) return yield* stop;
        const wasStopping = entry.stopping;
        entry.stopping = true;
        const keep = Effect.sync(() => {
          if (hosted.get(processId) === entry) entry.stopping = wasStopping;
        });
        const result = yield* stop.pipe(Effect.onError(() => keep));
        if (!stopped(result)) {
          yield* keep;
          return result;
        }
        yield* detach(processId);
        return result;
      });

    const awaitQuiescent = (
      processId: SessionProcessId,
      waiting: (quiescence: AgentQuiescence) => Effect.Effect<void> = () => Effect.void,
    ): Effect.Effect<void> => {
      const entry = hosted.get(processId);
      return entry === undefined ? Effect.void : Effect.asVoid(waitQuiescent(entry, waiting));
    };

    const endWork = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      work: Pick<AgentBackgroundWork, "kind" | "id">,
    ) {
      const entry = hosted.get(processId);
      if (entry === undefined) return yield* new ProtocolHostNotLiveError({ processId });
      yield* entry.adapter
        .endWork(work)
        .pipe(Effect.mapError(() => new ProtocolHostNotLiveError({ processId })));
    });

    const detachForHandOver = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      queueOnConversation = true,
    ) {
      const entry = hosted.get(processId);
      if (entry === undefined) return;
      entry.stopping = true;
      yield* entry.adapter.close();
      entry.abort.abort();
      yield* entry.release;
      yield* entry.flushItems;
      if (queueOnConversation) handingOver.set(entry.process.sessionId, processId);
      // A claim no dispatch of this host holds goes back to the queue; one a dispatch holds is
      // that dispatch's to settle, and it sees the stop.
      const claim = yield* conversationDispatch.unsentClaim(processId);
      if (claim !== null && heldByNoDispatch(claim.attempt))
        yield* conversationDispatch.putBackOwn(claimOf(entry, claim.attempt)).pipe(Effect.orDie);
      for (const turn of yield* conversationTurns.openTurns(entry.process.sessionId)) {
        if (turn.processId !== processId || turn.status !== "running") continue;
        if (turn.providerTurnId === null) continue;
        const ended = yield* conversationDispatch
          .completeTurn(
            turn.providerTurnId,
            turn.sessionId,
            "interrupted",
            null,
            INTERRUPTED_BY_HAND_OVER,
          )
          .pipe(Effect.orDie);
        if (ended !== null) yield* entry.hooks.onTurnCompleted(ended);
      }
      yield* detach(processId);
    });

    const connections = McpAppConnections.of({
      forProcess: (processId, accountId) =>
        Effect.gen(function* () {
          const entry = hosted.get(processId);
          if (entry === undefined || entry.stopping || entry.handingOverTo !== null)
            return yield* new McpAppError({ reason: "session-stopped" });
          if (entry.runsAs !== null && entry.runsAs !== accountId)
            return yield* new McpAppError({ reason: "login-mismatch" });
          if (entry.adapter.mcpApps === undefined)
            return yield* new McpAppError({ reason: "provider-unsupported" });
          return entry.adapter.mcpApps;
        }),
    });
    const host = ProtocolHost.of({
      requestPriority,
      attach,
      prepareHistoryReplacement: (input) =>
        Effect.gen(function* () {
          if (
            input.historyCandidate === undefined ||
            (input.runsAs ?? input.process.runsAs ?? input.launchedWithLoginOf) !==
              input.historyCandidate.actorId
          )
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native candidate must run on the operation actor's own login."),
            );
          yield* attachInternal(input, null);
          const entry = hosted.get(input.process.id);
          if (entry?.nativeIdentity == null)
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native candidate has no verified identity."),
            );
          if (entry.nativeIdentity === input.historyCandidate.sourceProviderSessionId) {
            yield* detach(input.process.id);
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native replacement must have a distinct identity from its source."),
            );
          }
          return entry.nativeIdentity;
        }),
      stopHistoryReplacement: (processId, stop) =>
        Effect.gen(function* () {
          const entry = hosted.get(processId);
          if (entry === undefined || !entry.candidate || entry.nativeIdentity === null)
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message: "The candidate has no verified native identity.",
            });
          // Hosted until its writers are observed stopped (`detachAfter`): a Stop that fails or
          // cannot say leaves the candidate hosted, never running with nothing managing it.
          if (!(yield* detachAfter(processId, stop, (stopped) => stopped)))
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message: "The native candidate's writers have not been observed stopped.",
            });
          stoppedCandidates.set(processId, {
            sessionId: entry.process.sessionId,
            providerSessionId: entry.nativeIdentity,
            authority: entry.candidate,
          });
        }),
      publishHistoryReplacement: (processId, publication, commit) =>
        Effect.gen(function* () {
          const candidate = stoppedCandidates.get(processId);
          if (
            candidate === undefined ||
            candidate.providerSessionId !== publication.providerSessionId ||
            candidate.sessionId !== publication.sessionId ||
            candidate.authority.operationId !== publication.operationId ||
            candidate.authority.key !== publication.key ||
            candidate.authority.actorId !== publication.actorId ||
            candidate.authority.sourceProviderSessionId !== publication.sourceProviderSessionId
          )
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message:
                "The verified native candidate has not been observed stopped by its protocol host.",
            });
          const operation = yield* commit;
          if (operation.progress.kind !== "complete")
            return yield* new RollbackRefusedError({
              code: "recovery_required",
              message: "The rollback was not published.",
            });
          stoppedCandidates.delete(processId);
          return operation;
        }),
      rehydrate,
      detach,
      detachAfter,
      has: (processId) => Effect.succeed(hosted.has(processId)),
      quiescence,
      awaitQuiescent,
      endWork,
      detachForHandOver,
    });
    return Context.make(ProtocolHost, host).pipe(Context.add(McpAppConnections, connections));
  });

  /** The host with its session scope registry left open, for tests that bring their own. */
  static readonly layerNoDeps: Layer.Layer<
    ProtocolHost | McpAppConnections,
    never,
    ProtocolHostRequirements | SessionScopeRegistry
  > = memoizedLayer(() =>
    Layer.effectContext(this.make).pipe(Layer.provide(ProtocolHostInternalsLayer)),
  );

  /** The registry is the engine's too: within one graph both provide this const, and share it. */
  static readonly layer: Layer.Layer<
    ProtocolHost | McpAppConnections,
    never,
    ProtocolHostRequirements
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionScopeRegistry.layer)));
}
