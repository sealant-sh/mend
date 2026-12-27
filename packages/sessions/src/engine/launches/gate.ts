import {
  SessionProcessesRepo,
  SessionsRepo,
  type SessionNotFoundError,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type SessionRunsRepo,
  type ServiceForwardsRepo,
  type OrganizationSettingsRepo,
  type SetupRunsRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type CheckpointsRepo,
  type OrganizationsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type ScreensRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SecretCipher,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
} from "@mend/store";
import { Cause, Effect, Fiber, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  type LaunchAdmission,
  Restart,
  refusalError,
  underWayRefusal,
  refusalOf,
  agentRanIn,
  type SessionMovedOnError,
  type SessionAgentLiveError,
} from "../../launch-admission.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { launchCancelled } from "../capture.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { LaunchCancelledError, launchUnderWayError, type SessionBusyError } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { SessionStops } from "./stop.ts";

/** One launch at a time for each session: launches detached from their caller, queued, admitted or gated behind the one under way. */
export interface LaunchGatingShape {
  /**
   * A launch verb, run detached and joined: the caller waits for it as before, but a caller
   * interrupted meanwhile (an HTTP client that gave up, a phone app sent to the background)
   * interrupts only its wait. Before, it cut the launch wherever it stood — after the agent
   * started and before its process row and `running` were written (alpha 2026-09-30).
   */
  readonly detached: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly oneLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, SessionBusyError | E | LaunchCancelledError, R>;
  /**
   * An agent Mend recovers on its own after a restart (SLNT-167). It waits for a launch under
   * way instead of being refused, then holds the gate as any launch does: no launch is admitted
   * against the agent it is about to replace, and it never starts over what such a launch
   * started. It reads what it recovers again once it holds the gate.
   */
  readonly queuedLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, LaunchCancelledError | E, R>;
  /**
   * The public launch verbs only (SLNT-167): the launch runs over what its caller named, as
   * the session reads once the launch holds the gate, after any Stop queued ahead of it. A
   * refusal tears nothing down and writes nothing; while another launch verb holds the gate,
   * the refusal says so in the same terms. Resume, handoff and follow-up keep `oneLaunch`.
   */
  readonly admittedLaunch: (
    sessionId: SessionId,
    { over, onAdmitted }?: LaunchAdmission,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    A,
    LaunchCancelledError | E | SessionNotFoundError | SessionMovedOnError | SessionAgentLiveError,
    R
  >;
  readonly gatedLaunch: <A2, E2, R2>(
    sessionId: SessionId,
    refused: Effect.Effect<A2, E2, R2>,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A2 | A, E2 | E | LaunchCancelledError, R2 | R>;
}

/** One launch at a time for each session: launches detached from their caller, queued, admitted or gated behind the one under way. */
export class LaunchGating extends Context.Service<LaunchGating, LaunchGatingShape>()(
  "@mend/sessions/engine/launches/LaunchGating",
) {
  static readonly make: Effect.Effect<
    LaunchGatingShape,
    never,
    | SessionStops
    | Scope.Scope
    | SessionGates
    | SessionLiveness
    | ProcessExits
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { stopAfterStoppedLaunch } = yield* SessionStops;
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const { launchGate, stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { agentIsLive } = yield* SessionLiveness;
    const { holdingLaunch } = yield* ProcessExits;

    const stoppedLaunch =
      (sessionId: SessionId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.tap(() => refuseIfStoppedDuringLaunch(sessionId)),
          // A launch that failed while a Stop came in reads as stopped; an interrupt goes on as it is.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.andThen(refuseIfStoppedDuringLaunch(sessionId), Effect.failCause(cause)),
          ),
          Effect.ensuring(stopAfterStoppedLaunch(sessionId)),
        );

    const gatedLaunch =
      <A2, E2, R2>(sessionId: SessionId, refused: Effect.Effect<A2, E2, R2>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const attempt: Effect.Effect<A | A2, E | E2 | LaunchCancelledError, R | R2> =
          Effect.suspend(() => {
            if (!launchGate.underWay(sessionId)) {
              return launchGate.runOr(
                sessionId,
                refused,
              )(stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)));
            }
            if (!stoppedDuringLaunch(sessionId)) return refused;
            return launchGate
              .awaitCurrent(sessionId)
              .pipe(
                Effect.flatMap((release) =>
                  release === "cancelled"
                    ? Effect.fail(launchCancelled())
                    : release === "superseded"
                      ? refused
                      : attempt,
                ),
              );
          });
        return attempt;
      };

    const oneLaunch = (sessionId: SessionId) =>
      gatedLaunch(sessionId, Effect.fail(launchUnderWayError()));

    /**
     * An agent Mend recovers on its own after a restart (SLNT-167). It waits for a launch under
     * way instead of being refused, then holds the gate as any launch does: no launch is admitted
     * against the agent it is about to replace, and it never starts over what such a launch
     * started. It reads what it recovers again once it holds the gate.
     */
    const queuedLaunch =
      (sessionId: SessionId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        launchGate.runWhenFree(sessionId)(
          stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)),
        );

    /**
     * A launch verb, run detached and joined: the caller waits for it as before, but a caller
     * interrupted meanwhile (an HTTP client that gave up, a phone app sent to the background)
     * interrupts only its wait. Before, it cut the launch wherever it stood — after the agent
     * started and before its process row and `running` were written (alpha 2026-09-30).
     */
    const detached = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

    /**
     * The public launch verbs only (SLNT-167): the launch runs over what its caller named, as
     * the session reads once the launch holds the gate, after any Stop queued ahead of it. A
     * refusal tears nothing down and writes nothing; while another launch verb holds the gate,
     * the refusal says so in the same terms. Resume, handoff and follow-up keep `oneLaunch`.
     */
    const admittedLaunch =
      (sessionId: SessionId, { over, onAdmitted }: LaunchAdmission = { over: Restart }) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        gatedLaunch(
          sessionId,
          sessions
            .byId(sessionId)
            .pipe(
              Effect.flatMap((session) =>
                Effect.fail(refusalError(sessionId, underWayRefusal(over, session.settledAt))),
              ),
            ),
        )(
          Effect.gen(function* () {
            const session = yield* sessions.byId(sessionId);
            const refusal = refusalOf(over, {
              status: session.status,
              settledAt: session.settledAt,
              agentLive: yield* agentIsLive(session, "replaceable"),
              underWay: false,
              agentRan: agentRanIn(yield* processes.listForSession(sessionId)),
            });
            if (refusal !== null) return yield* refusalError(sessionId, refusal);
            if (onAdmitted !== undefined) yield* onAdmitted;
            return yield* effect;
          }),
        );

    return LaunchGating.of({ detached, oneLaunch, queuedLaunch, admittedLaunch, gatedLaunch });
  });
  static readonly layerNoDeps: Layer.Layer<
    LaunchGating,
    never,
    | SessionStops
    | SessionGates
    | SessionLiveness
    | ProcessExits
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LaunchGating,
    never,
    | SessionScopeRegistry
    | ProtocolHost
    | SessionRunsRepo
    | ServiceForwardsRepo
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | SetupRunsRepo
    | SealantPlatformServices
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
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
    | WorkspaceGitHooks
    | SessionSocketHost
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionGates.layer,
          SessionStops.layer,
          ProcessExits.layer,
          SessionLiveness.layer,
        ),
      ),
    ),
  );
}
