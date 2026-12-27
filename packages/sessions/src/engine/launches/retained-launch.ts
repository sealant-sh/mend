import {
  whileAdmitted,
  SessionProcessesRepo,
  SessionsRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionRunsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionHistoryRepo,
  SharedConversationsRepo,
  ConversationDispatchRepo,
  ImportedConversationsRepo,
  RemovalFencesRepo,
  SecretFilesRepo,
  UserDotfilesRepo,
  SessionRepositoriesRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type ProjectServiceRecipesRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type CheckpointsRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type SetupRunsRepo,
  type WorktreesRepo,
  type McpServersRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type ConversationRequestsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  agentStartingWords,
  LAUNCH_STARTING_AGENT,
  type Session,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  processStatePathOf,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { HarnessStateIOError, HarnessStateCommandError } from "../../harness-state.ts";
import { writeOpencodeLaunchSnapshot } from "../../opencode-state.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { protocolPipeOf } from "../../protocol-host/shared.ts";
import { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionNotLiveError } from "../errors.ts";
import { AgentMemoryReads } from "../executors/agent-memory-reads.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationCarries } from "../provisioning/conversation-carry.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { SecretFilesDelivery } from "../provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { SkillsDelivery } from "../provisioning/skills-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { ProtocolProcessError, type EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import {
  type LaunchPlan,
  OPENCODE_SNAPSHOT_MISSING,
  type RetainedLaunch,
  protocolLoginOf,
} from "./launch-plan.ts";
import { RetainedAgentStarts } from "./retained-agent-start.ts";
import { RetainedExecutorPreparations } from "./retained-executor-prep.ts";
import { LaunchSupervision } from "./supervision.ts";

/**
 * Said once, as a run in an executor that is not its owner's starts (docs/adr/0010 decision 3): a
 * join, or a later run of a session that joined, in the home of the person whose launch made the
 * executor. None of the owner's files is written there, and the line names them, paths only.
 */
const secretFilesWithheldWords = (
  paths: ReadonlyArray<string>,
  executorOwner: "another person" | "unknown",
) =>
  `${SECRET_FILES_SUMMARY_PREFIX} · ${paths.length} not written · ${
    executorOwner === "another person"
      ? "this workspace is another person's"
      : "Mend cannot say whose workspace this is"
  } · ${paths.map((filePath) => `~/${filePath}`).join(" · ")}`;

/** A launch into the workspace the session kept: its agent started there again without a new workspace. */
export interface RetainedLaunchesShape {
  readonly launchInRetainedWorkspace: (
    sessionId: SessionId,
    plan: LaunchPlan,
    retained?: RetainedLaunch,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HistoryAdmissionRefusedError
  >;
}

/** A launch into the workspace the session kept: its agent started there again without a new workspace. */
export class RetainedLaunches extends Context.Service<RetainedLaunches, RetainedLaunchesShape>()(
  "@mend/sessions/engine/launches/RetainedLaunches",
) {
  static readonly make: Effect.Effect<
    RetainedLaunchesShape,
    never,
    | SessionsRepo
    | LaunchSupervision
    | LaunchHooksLink
    | Scope.Scope
    | SealantPlatformServices
    | ConversationDispatchRepo
    | ProtocolHost
    | ProtocolTurns
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionWords
    | SessionGates
    | ExecutorWiring
    | ConversationStarts
    | DotfilesBootstraps
    | TurnBoundaries
    | ProcessWatch
    | AgentEnds
    | RetainedExecutorPreparations
    | RetainedAgentStarts
  > = Effect.gen(function* () {
    const { screenBesideAgent } = yield* LaunchSupervision;
    const { protocolHooksFor } = yield* LaunchHooksLink;
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const protocolTurns = yield* ProtocolTurns;
    const removalFences = yield* RemovalFencesRepo;
    const importedConversations = yield* ImportedConversationsRepo;
    const { noteLaunchWords, clearStaleStartSummary, beginLaunchLog, sayLaunchPhase } =
      yield* SessionWords;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { claudePlanFileFor } = yield* ConversationStarts;
    const { watchBootstrap } = yield* DotfilesBootstraps;
    const { forkSelectionFor } = yield* TurnBoundaries;
    const { endBrokenStart, watchProcess } = yield* ProcessWatch;
    const { finishIfRecorded } = yield* AgentEnds;
    const { prepare } = yield* RetainedExecutorPreparations;
    const { start } = yield* RetainedAgentStarts;

    const launchInRetainedWorkspace: typeof launchInRetainedWorkspaceBody = (sessionId, ...rest) =>
      whileAdmitted(removalFences, sessionId, launchInRetainedWorkspaceBody(sessionId, ...rest));

    /** Start the next coding-agent run without replacing a workspace retained by live leases. */
    const launchInRetainedWorkspaceBody = Effect.fn("SessionEngine.launchInRetainedWorkspace")(
      function* (sessionId: SessionId, plan: LaunchPlan, retained: RetainedLaunch = {}) {
        // The workspace is already up: this launch's log is its start and its agent's.
        yield* beginLaunchLog(sessionId);
        const prepared = yield* prepare(sessionId, plan, retained);
        yield* sayLaunchPhase(sessionId, LAUNCH_STARTING_AGENT);
        const started = yield* start(sessionId, plan, retained, prepared);
        const { protocolStart, protocolAuthor } = plan;
        const {
          session,
          repository,
          launchedWithLoginOf,
          interactiveShell,
          personStart,
          withheldSecretFiles,
          executorOwner,
        } = prepared;
        const {
          opencodeAtLaunch,
          personal,
          bootstrapWaited,
          inConversation,
          nativeBootstrap,
          importedDelivery,
          records,
          onScreen,
          pty,
          sealantRunId,
          agentProcess,
        } = started;
        if (opencodeAtLaunch !== null) {
          yield* writeOpencodeLaunchSnapshot(
            processStatePathOf(repository.storePath, sessionId, agentProcess.id),
            opencodeAtLaunch,
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
                Effect.annotateLogs({ sessionId, error: error.message }),
              ),
            ),
          );
        }
        if (protocolStart !== null) {
          yield* protocolHost
            .attach({
              process: agentProcess,
              pipe: protocolPipeOf(sealantProcesses, agentProcess.sealantWorkspaceId, pty.id),
              cwd: "/workspace/repo",
              claudePlanFile: yield* claudePlanFileFor(agentProcess),
              model: protocolStart.model,
              effort: protocolStart.effort,
              permissionMode: protocolStart.permissionMode ?? "bypass",
              hooks: protocolHooksFor(
                agentProcess,
                session.providerSessionId === null &&
                  inConversation?.resumePath == null &&
                  importedDelivery === undefined,
              ),
              launchedWithLoginOf,
              nativeBootstrap,
              resumePath: inConversation?.resumePath ?? importedDelivery?.resumePath ?? null,
              // The payer of every turn the process runs: the person it runs as (decision 6).
              runsAs: agentProcess.runsAs,
              login: protocolLoginOf(session.harness, personStart?.logins, inConversation),
            })
            .pipe(
              // A defect too. An interruption (a shutdown) leaves the process row for recovery.
              onFailureOrDefect((cause) =>
                Effect.gen(function* () {
                  // Hosted, if the attach got that far, until its end is observed (`detachAfter`).
                  yield* protocolHost.detachAfter(
                    agentProcess.id,
                    endBrokenStart(
                      agentProcess,
                      pty.id,
                      {
                        how: stoppedDuringLaunch(sessionId) ? "stopped" : "exited",
                        exitCode: null,
                        outcome: stoppedDuringLaunch(sessionId) ? "stopped" : "failed",
                        summary: stoppedDuringLaunch(sessionId)
                          ? null
                          : `protocol initialization failed: ${failureWords(cause)}`,
                      },
                      finishIfRecorded(agentProcess, "turn-boundary"),
                      conversations.cancelOpenForProcess(agentProcess.id).pipe(Effect.orDie),
                    ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(true))),
                    (ended) => ended,
                  );
                }).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: a failed protocol start was not settled",
                  }),
                ),
              ),
            );
        }
        // See launchInternal: reopen unconditionally so a retried row settles again, and before
        // the TTL renewal asks the platform anything.
        yield* records.opened(sessionId);
        // The agent runs over the delivered files: a later launch resumes its saved state, and
        // the import is never delivered again.
        if (importedDelivery !== undefined) yield* importedConversations.markDelivered(sessionId);
        if (onScreen !== null) yield* screenBesideAgent(sessionId);
        // The retained executor answered and started this process: what an earlier look at it
        // concluded (`executor not answering · …`) no longer holds (review 2026-09-28 (12) #5).
        yield* clearStaleStartSummary(sessionId);
        if (opencodeAtLaunch === null && session.harness === "opencode" && !interactiveShell) {
          yield* noteLaunchWords(sessionId, OPENCODE_SNAPSHOT_MISSING).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
        }
        if (personal.words !== null) {
          yield* noteLaunchWords(sessionId, personal.words).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
        }
        yield* watchBootstrap(sessionId, bootstrapWaited);
        // An optional login sealant left out (pi's or opencode's ChatGPT), said once it started.
        for (const words of personStart?.loginsLeftOut ?? []) {
          yield* noteLaunchWords(sessionId, words).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
        }
        // After the stale words go, which would take a `secret files · …` line with them.
        if (withheldSecretFiles.length > 0) {
          yield* noteLaunchWords(
            sessionId,
            secretFilesWithheldWords(
              withheldSecretFiles,
              executorOwner === null ? "unknown" : "another person",
            ),
          ).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
        }
        // As at a cold launch, on the machine that is already up (`agentStartingWords`).
        const startingWords =
          protocolStart === null && !interactiveShell
            ? agentStartingWords(session.harness, false)
            : null;
        if (startingWords !== null) yield* noteLaunchWords(sessionId, startingWords);
        yield* records.supervise(sessionId, sealantRunId);
        yield* forkSealantBackground(watchProcess(agentProcess), scope);
        yield* renewWorkspaceLease(sessionId, agentProcess.sealantWorkspaceId);
        if (protocolStart !== null) {
          const openingInput = protocolStart.prompt?.trim() ?? "";
          if (openingInput !== "") {
            yield* protocolTurns
              .submitTurn(
                sessionId,
                openingInput,
                protocolAuthor,
                // Reuse the turn queued before the agent joined this running workspace.
                plan.launchCorrelationId,
                yield* forkSelectionFor(sessionId, undefined),
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new ProtocolProcessError({
                      reason: "not-live",
                      message:
                        error._tag === "HistoryAdmissionRefusedError"
                          ? error.message
                          : `Protocol process did not accept its opening turn: ${error.processId}`,
                      cause: error,
                    }),
                ),
              );
          }
        }
        return yield* sessions.byId(sessionId);
      },
    );

    return RetainedLaunches.of({ launchInRetainedWorkspace });
  });
  static readonly layerNoDeps: Layer.Layer<
    RetainedLaunches,
    never,
    | SessionsRepo
    | LaunchSupervision
    | LaunchHooksLink
    | SealantPlatformServices
    | ConversationDispatchRepo
    | ProtocolHost
    | ProtocolTurns
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionWords
    | SessionGates
    | ExecutorWiring
    | ConversationStarts
    | DotfilesBootstraps
    | TurnBoundaries
    | ProcessWatch
    | AgentEnds
    | RetainedExecutorPreparations
    | RetainedAgentStarts
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RetainedLaunches,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | ProtocolTurns
    | UserDotfilesRepo
    | SecretFilesRepo
    | SessionRunsRepo
    | SessionSocketHost
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceRuntime
    | CaptureDrainPolicy
    | ResourceStatusReads
    | ProjectServiceRecipesRepo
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
    | SessionRepository
    | HotWorkspacesRepo
    | SetupRunsRepo
    | WorktreesRepo
    | McpServersRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | BoatKeysRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | ScreensRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | WorkspaceGitHooks
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | ConversationDispatchRepo
    | ConversationAdmissionsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ConversationRequestsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(RetainedExecutorPreparations.layerNoDeps, RetainedAgentStarts.layerNoDeps),
      ),
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          SessionRunWrites.layer,
          WorkspaceFiles.layer,
          SessionWords.layer,
          LaunchHooksLink.layer,
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          ProcessWatch.layer,
          PersonDeliveries.layer,
          SecretFilesDelivery.layer,
          SessionRepositoryLinks.layer,
          SkillsDelivery.layer,
          AgentMemoryReads.layer,
          ConversationCarries.layer,
          ConversationStarts.layer,
          CapturedHomes.layer,
          PersonalMcpDelivery.layer,
          DotfilesBootstraps.layer,
          NativeHistories.layer,
          LaunchSupervision.layer,
          LaunchSteps.layer,
          SessionGates.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          ExecutorWiring.layer,
          TurnBoundaries.layer,
        ),
      ),
    ),
  );
}
