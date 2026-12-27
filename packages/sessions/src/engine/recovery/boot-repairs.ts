import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  ConversationAdmissionsRepo,
  ConversationItemsRepo,
  ConversationProtocolStateRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationTurnsRepo,
  ProjectsRepo,
} from "@mend/db";
import {
  SessionsRepo,
  SessionRecoveryReadsRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionLifecycleRepo,
  SessionProcessesRepo,
  type OrganizationsRepo,
  ConversationSteersRepo,
  ConversationDispatchRepo,
  type HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
  ProjectRepositories,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { type SessionProcess } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantProcesses } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type { SealantPlatformError } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { harnessHomePathOf } from "@mend/store";
import { Effect, Option, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_STATE, hasLiveConversation } from "../../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { protocolPipeOf } from "../../protocol-host/shared.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { retried } from "../../storage-retry.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { type EndRecording, runIsGone, SUPERVISE_RETRY } from "../drains.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { LaunchGating } from "../launches/gate.ts";
import { HandOvers } from "../launches/hand-over.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { accessStopReason } from "../recovery.ts";
import type { LaunchCancelledError } from "../refusals.ts";
import type { LaunchRefusedError } from "../refusals.ts";
import type { ProtocolProcessError } from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";

/** What BootRepairs offers the rest of the engine. */
export interface BootRepairsShape {
  readonly rehydrateProtocolProcess: (
    protocolProcess: SessionProcess,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | SealantPlatformError
    | LaunchCancelledError
    | LaunchRefusedError
    | ProtocolProcessError
  >;
  readonly classifyUnclassifiedSessions: Effect.Effect<void>;
}

/**
 * What boot recovery does for one process or session: a protocol process rehydrated or relaunched,
 * and a settled session classified.
 */
export class BootRepairs extends Context.Service<BootRepairs, BootRepairsShape>()(
  "@mend/sessions/engine/recovery/BootRepairs",
) {
  static readonly make: Effect.Effect<
    BootRepairsShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ProcessExits
    | ExecutorWiring
    | ProtocolHost
    | AgentEnds
    | CaptureHarvests
    | LaunchGating
    | HandOvers
    | ProtocolLaunches
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionRecoveryReadsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const conversationSteers = yield* ConversationSteersRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const processes = yield* SessionProcessesRepo;
    const recoveryReads = yield* SessionRecoveryReadsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture, owned } = yield* SessionPrincipals;
    const { closeProcessPty, notStopped } = yield* ProcessExits;
    const { queuedLaunch } = yield* LaunchGating;
    const { rehydrateInputOf } = yield* HandOvers;
    const { launchProtocol } = yield* ProtocolLaunches;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { finishAgentProcess, observeAgentEnd } = yield* AgentEnds;
    const { harnessStateFor } = yield* CaptureHarvests;

    /**
     * Restart policy v2: the pipe process survives a Mend restart (its stdio
     * terminates at the platform daemon, not at us), so re-attach a fresh
     * adapter to the surviving pipe and let it rebuild correlation state
     * from the durable record plus a full replay. When the pipe is beyond
     * reach or the adapter cannot start, end the row honestly and relaunch
     * by provider id instead of failing the session for our own restart.
     */
    const rehydrateProtocolProcess = Effect.fn("SessionEngine.rehydrateProtocolProcess")(function* (
      protocolProcess: SessionProcess,
    ) {
      // Until storage answers: a blip here used to end this agent's rehydrate, leaving it running
      // with nothing hosting it (SLNT-1478).
      yield* retried(
        Effect.suspend(() => conversationSteers.recoverSendingSteers(protocolProcess.id)),
        "session engine: a rehydrate's steers caught mid-send were not recovered · retrying",
        { processId: protocolProcess.id },
      );
      const sealantSessionId = protocolProcess.sealantSessionId;
      if (sealantSessionId === null) return;
      // Only the platform's word that the run is gone (`runIsGone`) is an end. A probe it did not
      // answer (an outage, a daemon restarting, a timeout) says nothing of the agent, which may still
      // run: asked again on the watcher's schedule until it answers either way, so a blip at boot
      // never leaves a live agent with nothing hosting it.
      const probed = yield* sealantProcesses
        .sessionStatus(protocolProcess.sealantWorkspaceId, sealantSessionId)
        .pipe(
          // Only whether it answers: its `outputHighWater` is the run's telemetry sequence, not a
          // position in the output the attachment replays (SLNT-1469).
          Effect.as(
            Option.some(
              protocolPipeOf(
                sealantProcesses,
                protocolProcess.sealantWorkspaceId,
                sealantSessionId,
              ),
            ),
          ),
          Effect.tapError((error) =>
            runIsGone(error)
              ? Effect.void
              : Effect.logWarning(
                  "session engine: protocol process unreachable at boot · asking again",
                ).pipe(
                  Effect.annotateLogs({
                    processId: protocolProcess.id,
                    status: error.status,
                    error: error.message,
                  }),
                ),
          ),
          Effect.retry({ while: (error) => !runIsGone(error), schedule: SUPERVISE_RETRY }),
          Effect.catchTag("SealantPlatformError", () => Effect.succeed(Option.none())),
        );
      if (Option.isNone(probed)) {
        // The workspace or the pipe is gone: the boot watcher records the end (and the sweep
        // releases the lease); nothing to rehydrate.
        return;
      }
      // Under the launch gate (SLNT-167): the relaunch behind a failed rehydrate ends this
      // agent and starts another, and a launch admitted in between would tear that one down.
      // A launch that ran first may have replaced this agent: it is read again, and one that
      // ended is not restored.
      yield* queuedLaunch(protocolProcess.sessionId)(
        Effect.gen(function* () {
          // Each read before the rehydrate waits out a storage blip: a defect here skips the
          // relaunch below, which only a typed failure reaches, and leaves the agent unhosted.
          const about = { processId: protocolProcess.id };
          const current = yield* retried(
            Effect.suspend(() => recoveryReads.process(protocolProcess.id)),
            "session engine: a rehydrate could not read its process · retrying",
            about,
          );
          if (current === null || current.exitedAt !== null) {
            yield* Effect.logInfo(
              "session engine: protocol process not restored · it ended while a launch held the session",
            ).pipe(Effect.annotateLogs({ processId: protocolProcess.id }));
            return;
          }
          // A pipe whose session may no longer run where it does (`accessStopReason`: a removed
          // member, or a joiner who lost access) is not restored, and no further turn reaches it:
          // it is ended with the reason. A session in its owner's own executor is restored as
          // ever (review 3 of mend#558, P1).
          const owner =
            (yield* retried(
              Effect.suspend(() =>
                recoveryReads
                  .session(protocolProcess.sessionId)
                  .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null))),
              ),
              "session engine: a rehydrate could not read its session · retrying",
              about,
            ))?.ownerUserId ?? null;
          const access =
            owner === null
              ? null
              : yield* retried(
                  Effect.suspend(() =>
                    sessionExecutors.executorAccessOf(protocolProcess.sealantWorkspaceId, owner),
                  ),
                  "session engine: a rehydrate could not read who may work in its executor · retrying",
                  about,
                );
          const verdict =
            access === null || owner === null ? null : accessStopReason(access, owner);
          if (verdict !== null) {
            yield* Effect.logInfo("session engine: protocol process not restored · no access").pipe(
              Effect.annotateLogs({ processId: protocolProcess.id, reason: verdict.code }),
            );
            // The boot access sweep owns the Stop, capture and audit record. Do not end only
            // this agent here and leave its shells or Services out of that reconciliation.
            return;
          }
          const pipe = probed.value;
          const input = yield* retried(
            Effect.suspend(() => rehydrateInputOf(protocolProcess, pipe)),
            "session engine: a rehydrate could not read what it hosts · retrying",
            about,
          );
          yield* protocolHost.rehydrate(input).pipe(
            Effect.tapError(() =>
              relaunchProtocolProcess(protocolProcess).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: relaunch protocol process failed; skipped",
                }),
              ),
            ),
          );
          if (yield* protocolHost.has(protocolProcess.id)) {
            yield* renewWorkspaceLease(
              protocolProcess.sessionId,
              protocolProcess.sealantWorkspaceId,
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: renew workspace lease failed; skipped",
              }),
            );
            yield* Effect.logInfo("session engine: protocol process rehydrated").pipe(
              Effect.annotateLogs({
                processId: protocolProcess.id,
                sessionId: protocolProcess.sessionId,
              }),
            );
          }
        }),
      );
    });

    /**
     * Rehydrate fallback: end the unrecoverable row (queued turns move to
     * the replacement before the cancel sweep) and start a fresh pipe that
     * resumes by provider id. Only a failed relaunch leaves the session
     * settled — and then with the relaunch's own error, not ours. Runs in the launch gate its
     * caller holds, so it starts the agent with the gate-free `launchProtocol`.
     */
    const relaunchProtocolProcess = Effect.fn("SessionEngine.relaunchProtocolProcess")(function* (
      protocolProcess: SessionProcess,
    ) {
      yield* protocolHost.detach(protocolProcess.id);
      // The relaunch starts another agent in the same worktree: only once this one is closed. One
      // the platform would not close stays recorded live, with words on the session line, and its
      // watcher records its end; nothing is started beside it (SLNT-1478).
      if (
        protocolProcess.sealantSessionId !== null &&
        !(yield* closeProcessPty(
          protocolProcess.sealantWorkspaceId,
          protocolProcess.sealantSessionId,
        ).pipe(owned(protocolProcess.sessionId)))
      ) {
        yield* Effect.logError(
          "session engine: protocol process not relaunched after a failed rehydrate · it could not be closed",
        ).pipe(Effect.annotateLogs({ processId: protocolProcess.id }));
        yield* notStopped(protocolProcess);
        return;
      }
      const relaunchAfter = (recording: EndRecording) =>
        Effect.gen(function* () {
          const options = protocolProcess.protocolOptions;
          const relaunched = yield* launchProtocol(
            protocolProcess.sessionId,
            {
              mode: "protocol",
              model: options?.model ?? undefined,
              effort: options?.effort ?? undefined,
              permissionMode: options?.permissionMode ?? "bypass",
            },
            null,
          ).pipe(Effect.result);
          if (relaunched._tag === "Success") {
            // The replacement exists: still-queued turns follow it, then the
            // cancel sweep closes what remains open on the dead row (the
            // running turn, pending approvals).
            const rows = yield* processes.listForSession(protocolProcess.sessionId);
            const replacement = rows.findLast(
              (row) => row.kind === "agent-protocol" && row.exitedAt === null,
            );
            if (replacement !== undefined) {
              yield* conversationDispatch.requeueQueuedTurns(protocolProcess.id, replacement.id);
            }
          }
          yield* conversationDispatch.cancelOpenForProcess(protocolProcess.id).pipe(Effect.orDie);
          if (relaunched._tag === "Failure") {
            yield* Effect.logError("session engine: protocol relaunch after rehydrate failed").pipe(
              Effect.annotateLogs({
                processId: protocolProcess.id,
                sessionId: protocolProcess.sessionId,
                error: String(relaunched.failure),
              }),
            );
          }
          if (recording === "recorded") {
            yield* finishAgentProcess(protocolProcess, "turn-boundary");
          }
        });
      const recording = yield* observeAgentEnd(
        protocolProcess,
        {
          how: "exited",
          exitCode: null,
          outcome: "stopped",
          summary: "Rehydrate failed after a Mend restart — relaunched by provider id.",
        },
        relaunchAfter,
      ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed<EndRecording>("held")));
      if (recording === "held") yield* relaunchAfter(recording);
    });

    /** Re-attach to sessions that were live when the last process died. */
    /** One bounded pass over settled-but-unclassified sessions (see classifyTranscript). */
    const classifyUnclassifiedSessions = Effect.gen(function* () {
      const rows = yield* sessionLists.listSettledUnclassified(500);
      for (const session of rows) {
        const shape = HARNESS_STATE[session.harness];
        if (shape === undefined) {
          // Not a harness Mend can resume (a shell, an arbitrary command): nothing to hide.
          yield* sessionLifecycle.setHasTranscript(session.id, true);
          continue;
        }
        const repository = yield* projectRepositories
          .firstOf(session.projectId)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        if (repository === null) continue;
        const classification = yield* harnessStateFor(session).pipe(
          Effect.map((): "captured" => "captured"),
          Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed<"absent">("absent")),
          Effect.catch((error) =>
            Effect.logWarning("session engine: restart transcript classification unavailable").pipe(
              Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
              Effect.map((): "unknown" => "unknown"),
            ),
          ),
        );
        if (classification === "unknown") continue;
        if (classification === "captured") {
          yield* sessionLifecycle.setHasTranscript(session.id, true);
          continue;
        }
        if (capture !== null) {
          // Startup has no durable proof that a transcript-less capture came from the settle
          // barrier. Checkpoint and manual flushes also register same-epoch final captures.
          continue;
        }
        const live = yield* hasLiveConversation(
          harnessHomePathOf(repository.storePath, session.id),
          session.harness,
        );
        yield* sessionLifecycle.setHasTranscript(session.id, live);
      }
    }).pipe(Effect.withSpan("SessionEngine.classifyUnclassifiedSessions"));

    return BootRepairs.of({ rehydrateProtocolProcess, classifyUnclassifiedSessions });
  });
  static readonly layerNoDeps: Layer.Layer<
    BootRepairs,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ProcessExits
    | ExecutorWiring
    | ProtocolHost
    | AgentEnds
    | CaptureHarvests
    | LaunchGating
    | HandOvers
    | ProtocolLaunches
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionRecoveryReadsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    BootRepairs,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | WorkspaceHostUserNamespaces
    | SessionSocketHost
    | AccessPolicies
    | SessionGitOpsRepo
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | SessionRecoveryReadsRepo
    | ConversationDispatchRepo
    | ConversationAdmissionsRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ComputePlacement
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ProcessExits.layer,
          ExecutorWiring.layer,
          AgentEnds.layer,
          CaptureHarvests.layer,
          LaunchGating.layer,
          HandOvers.layer,
          ProtocolLaunches.layer,
        ),
      ),
    ),
  );
}
