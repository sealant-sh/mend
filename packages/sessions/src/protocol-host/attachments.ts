import {
  AgentProtocolError,
  type AgentControlCheckpoint,
  type AgentRehydrateOptions,
} from "@mend/agent-protocol";
import { ConversationProtocolStateRepo, ConversationAdmissionsRepo } from "@mend/db";
import { forkSealantBackground, withSealantRequestPriority } from "@mend/sealant";
import { Clock, Deferred, Duration, Effect, Layer, Option, Scope } from "effect";
import * as Context from "effect/Context";
import * as Semaphore from "effect/Semaphore";

import { ProtocolProcessError } from "../engine/refusals.ts";
import { RuntimeModels } from "../runtime-models.ts";
import { ProtocolAttachmentStreams } from "./attachment-streams.ts";
import { HostedProcesses } from "./registry.ts";
import {
  type AttachProtocolProcessInput,
  type HostedProcess,
  launchLogin,
  REPLAY_QUIET,
  REPLAY_READY_WAIT,
  REPLAY_POLL,
  adapterNameOf,
  adapterFor,
  replayNeedsItsStart,
  protocolFailed,
} from "./shared.ts";
import { ProtocolTurnDispatch } from "./turn-dispatch.ts";

/** A protocol process attached and hosted: its adapter started, its turns taken, its replay waited out. */
export interface ProtocolAttachmentsShape {
  /**
   * Attach a process: its pipe opened, its adapter started on it (replaying its output for a
   * rehydrate), the process hosted, the turns waiting for it taken, and its dispatch opened, at
   * once for a launch or once a rehydrate's replay is over.
   */
  readonly attachInternal: (
    input: AttachProtocolProcessInput,
    rehydrateInput: AgentRehydrateOptions | null,
  ) => Effect.Effect<void, ProtocolProcessError>;
}

/** A protocol process attached and hosted: what `attach` and `rehydrate` both run. */
export class ProtocolAttachments extends Context.Service<
  ProtocolAttachments,
  ProtocolAttachmentsShape
>()("@mend/sessions/protocol-host/ProtocolAttachments") {
  static readonly make: Effect.Effect<
    ProtocolAttachmentsShape,
    never,
    | RuntimeModels
    | ConversationProtocolStateRepo
    | ConversationAdmissionsRepo
    | Scope.Scope
    | HostedProcesses
    | ProtocolTurnDispatch
    | ProtocolAttachmentStreams
  > = Effect.gen(function* () {
    const runtimeModels = yield* RuntimeModels;
    const conversationProtocolState = yield* ConversationProtocolStateRepo;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    const scope = yield* Effect.scope;
    const { hosted, handingOver, takeQueuedTurns } = yield* HostedProcesses;
    const { dispatchNext, dispatchJoined } = yield* ProtocolTurnDispatch;
    const { open } = yield* ProtocolAttachmentStreams;

    const attachInternal = Effect.fnUntraced(function* (
      input: AttachProtocolProcessInput,
      rehydrateInput: AgentRehydrateOptions | null,
    ) {
      const {
        processScope,
        abort,
        activeTurns,
        state,
        progressPriority,
        release,
        attached,
        startLost,
        transport,
        pendingEvents,
        live,
        flushItems,
        projectDurably,
        onEvent,
      } = yield* open(input, rehydrateInput);
      const controlJournal =
        input.process.harness === "claude" || input.process.harness === "antigravity"
          ? {
              recorded: yield* conversationProtocolState.protocolControls(input.process.id),
              record: (control: AgentControlCheckpoint) =>
                conversationProtocolState.recordProtocolControl(input.process.id, control).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AgentProtocolError({
                        adapter: adapterNameOf(input.process.harness),
                        operation: "controlJournal.record",
                        message: cause.message,
                        cause,
                      }),
                  ),
                ),
            }
          : undefined;
      const endpoint = input.login?.kind === "api-key" ? input.login.baseUrl : undefined;
      const protocol = adapterFor(input.process.harness);
      const adapter = yield* protocol
        .start(transport, {
          cwd: input.cwd,
          endpoint,
          providerSessionId: input.process.providerSessionId ?? undefined,
          providerSessionPath: input.resumePath ?? undefined,
          nativeBootstrap: input.nativeBootstrap,
          sharedControl: (input.runsAs ?? null) !== null,
          model: input.model,
          effort: input.effort,
          permissionMode: input.permissionMode,
          claudePlanFile: input.claudePlanFile,
          onEvent,
          ...(controlJournal === undefined ? {} : { controlJournal }),
          rehydrate:
            rehydrateInput === null
              ? undefined
              : {
                  replayProviderTurnIds: rehydrateInput.replayProviderTurnIds,
                  resolvedProviderRequestIds: rehydrateInput.resolvedProviderRequestIds,
                  turnSelections: rehydrateInput.turnSelections,
                  completedProviderTurnIds: rehydrateInput.completedProviderTurnIds,
                },
        })
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          withSealantRequestPriority(progressPriority),
          Effect.onError(() => Effect.sync(() => abort.abort()).pipe(Effect.andThen(release))),
          Effect.mapError((cause) => protocolFailed("start", cause)),
        );
      if (
        rehydrateInput !== null &&
        protocol.turnsByOrder &&
        replayNeedsItsStart(rehydrateInput, controlJournal?.recorded ?? [])
      ) {
        // Every record before the first is replayed back to back, so it comes at once.
        const lost = yield* Deferred.await(startLost).pipe(Effect.timeoutOption(REPLAY_READY_WAIT));
        if (Option.getOrElse(lost, () => false)) {
          yield* Effect.logWarning(
            "protocol host: a rehydrate's replay lost its start, which held a completed turn's end; relaunching",
          ).pipe(Effect.annotateLogs({ processId: input.process.id }));
          yield* adapter.close();
          return yield* protocolFailed(
            "rehydrate",
            new AgentProtocolError({
              adapter: adapterNameOf(input.process.harness),
              operation: "rehydrate",
              message:
                "The agent's recorded output no longer holds its start, so its turns cannot be lined up again.",
              cause: null,
            }),
          );
        }
      }
      const gate = yield* Deferred.make<void>();
      const steerGate = rehydrateInput === null ? null : yield* Deferred.make<void>();
      const entry: HostedProcess = {
        candidate: input.historyCandidate ?? null,
        nativeIdentity: null,
        process: input.process,
        adapter,
        pipe: input.pipe,
        release,
        hooks: input.hooks,
        dispatchPermit: Semaphore.makeUnsafe(1),
        steerPermit: Semaphore.makeUnsafe(1),
        abort,
        flushItems,
        live,
        gate,
        steerGate,
        holds: launchLogin(input.runsAs ?? input.launchedWithLoginOf),
        runsAs: input.runsAs ?? null,
        endpoint: endpoint !== undefined,
        handingOverTo: null,
        stopping: false,
        steerHolds: 0,
        dispatch: { _tag: "Idle" },
        parked: null,
        activeTurns,
        sealing: null,
        stopOnceBound: null,
      };
      state.activeEntry = entry;
      hosted.set(input.process.id, entry);
      const person = input.runsAs ?? input.launchedWithLoginOf;
      const account = input.login?.connectedAccountId;
      if (
        person &&
        account &&
        input.process.harness &&
        adapter.models &&
        input.historyCandidate === undefined &&
        rehydrateInput === null
      ) {
        yield* runtimeModels.attach(
          person,
          input.process.harness,
          account,
          adapter.models,
          processScope,
        );
      }
      // What was sent while the conversation started waits for its first process (SLNT-1237):
      // this one takes it, the opening turn first, before anything here dispatches. Hosted first,
      // so a message admitted as waiting from here on finds this entry and is taken by its own
      // send (`sendTurnMessage`).
      if (rehydrateInput === null && !entry.candidate)
        yield* conversationAdmissions.takeWaitingTurns(input.process.sessionId, input.process.id);
      // The queue is the conversation's (decision 6): a person's process takes the turns queued
      // for the session on the process it replaces, or while none ran. Hosted first, so a turn
      // submitted from here on queues on it; one that read the old process just before queues
      // there and is moved by its own submit (review of mend#572, P3-1).
      if (
        rehydrateInput === null &&
        !entry.candidate &&
        (entry.runsAs !== null || handingOver.has(input.process.sessionId))
      ) {
        if (handingOver.has(input.process.sessionId)) handingOver.delete(input.process.sessionId);
        yield* takeQueuedTurns(input.process.sessionId, input.process.id);
      }
      while (pendingEvents.length > 0) {
        const buffered = pendingEvents.splice(0);
        yield* Effect.forEach(
          buffered,
          ({ event, position }) => projectDurably(entry, event, position),
          { discard: true },
        );
      }
      // Synchronous with the emptiness check above: nothing can enqueue between it and this.
      state.flushed = true;
      if (entry.candidate) return;
      if (rehydrateInput === null) yield* entry.hooks.beforeDispatch?.() ?? Effect.void;
      if (rehydrateInput === null || gate === null || steerGate === null) {
        if (gate !== null) yield* Deferred.succeed(gate, undefined);
        yield* dispatchJoined(entry);
        return;
      }
      // Rehydrate returns immediately; a watcher opens the turn gate once the replay is over (or
      // the entry is gone), then runs the dispatch every blocked caller queued behind. The replay
      // is over once the adapter has handled every record before the journal's end, when the
      // platform says where that is (`replayTarget`), or else once it has waited `REPLAY_QUIET`
      // for a record that did not come: the platform sends the recorded output back to back, so a
      // pause means it is done. `waitingSince` and `expectedSequence` move in the output's fiber.
      const stillHosted = () => hosted.get(input.process.id) === entry;
      yield* forkSealantBackground(
        Effect.gen(function* () {
          // `replayTarget` settles with the first frame: the boundary, or none once output came
          // first (an older sealant). Only a sealant older than 0.40.0-next.987 attached to an
          // idle session sends no frame at all, and then the replay ends once the output is
          // quiet, after `REPLAY_READY_WAIT`. A current sealant whose `ready` is slow (a cold
          // journal) still sets the exact boundary: the quiet rule alone released the turns
          // before the replay had begun (SLNT-1478).
          const end = Option.flatten(
            yield* attached.replayTarget.pipe(Effect.timeoutOption(REPLAY_READY_WAIT)),
          );
          const replayOver = (now: number) =>
            state.waitingSince !== null &&
            (Option.isSome(end)
              ? state.expectedSequence >= end.value
              : now - state.waitingSince >= Duration.toMillis(REPLAY_QUIET));
          for (;;) {
            if (!stillHosted()) break;
            if (replayOver(yield* Clock.currentTimeMillis)) break;
            yield* Effect.sleep(REPLAY_POLL);
          }
          // What the replay queued lands before anything new reaches the agent.
          if (stillHosted()) yield* flushItems;
          state.replaying = false;
          yield* Deferred.succeed(gate, undefined);
          if (stillHosted()) yield* dispatchNext(entry);
        }),
        scope,
      );
      // A steer also waits for the adapter to stand at a line boundary: a record it holds half
      // of may end the turn the steer is for. One that never completes holds steers until each
      // gives up and is queued (`STEER_REPLAY_WAIT`); turns still dispatch.
      const atLineBoundary = () =>
        state.expectedSequence === 0n || state.acknowledgedSequence === state.currentOutputSequence;
      yield* forkSealantBackground(
        Effect.gen(function* () {
          yield* Deferred.await(gate);
          while (stillHosted() && !atLineBoundary()) yield* Effect.sleep(REPLAY_POLL);
          yield* Deferred.succeed(steerGate, undefined);
        }),
        scope,
      );
    });

    return ProtocolAttachments.of({ attachInternal });
  });

  static readonly layerNoDeps: Layer.Layer<
    ProtocolAttachments,
    never,
    | ConversationProtocolStateRepo
    | ConversationAdmissionsRepo
    | HostedProcesses
    | ProtocolTurnDispatch
    | ProtocolAttachmentStreams
  > = Layer.effect(this, this.make).pipe(Layer.provide(RuntimeModels.layer));
}
