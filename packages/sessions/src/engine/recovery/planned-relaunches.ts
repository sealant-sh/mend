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
  MessageSettingsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  HarnessLayoutsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLaunchRecordsRepo,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  ConversationDispatchRepo,
  ConversationItemsRepo,
  ConversationProtocolStateRepo,
  ConversationRequestsRepo,
  ConversationSteersRepo,
  ConversationTerminalTurnsRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  SessionsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionProcessesRepo,
  type ProjectsRepo,
  type OrganizationsRepo,
  ConversationTurnsRepo,
  ConversationAdmissionsRepo,
  ExecutorRetirementsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  type Session,
  isWaitingTurn,
  isLiveAgentProcess,
  isWorkspaceWakeLaunch,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { asSealantUser } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Duration, Exit, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { RelaunchPlan, readRelaunchPlan, planIdOf } from "../capture.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { WorkspaceTermination } from "../drains/workspace-termination.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { FreshLaunches } from "../launches/fresh-launch.ts";
import { LaunchGating } from "../launches/gate.ts";
import { agentLaunch } from "../launches/launch-plan.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  OPENING_PROMPT_NOT_DELIVERED,
  PLANNED_LAUNCH_ATTEMPTS,
  owingPickup,
  withoutPickup,
} from "../recovery.ts";
import { isLaunchUnderWay } from "../refusals.ts";
import { PreviewPreparations } from "../services-and-previews/preview-preparations.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What PlannedRelaunches offers the rest of the engine. */
export interface PlannedRelaunchesShape {
  readonly stoppedReplacing: (sessionId: SessionId) => boolean;
  readonly pickUpReplaced: (session: Session, failed: string) => Effect.Effect<void | Session>;
  readonly replaceExecutor: (session: Session) => Effect.Effect<void>;
  readonly resumeDrain: (session: Session) => Effect.Effect<void>;
}

/**
 * Durable drain intents and planned launches taken up again, and an executor replaced ahead of the
 * platform's cap.
 */
export class PlannedRelaunches extends Context.Service<PlannedRelaunches, PlannedRelaunchesShape>()(
  "@mend/sessions/engine/recovery/PlannedRelaunches",
) {
  static readonly make: Effect.Effect<
    PlannedRelaunchesShape,
    never,
    | SessionPrincipals
    | ExecutorEndWrites
    | LaunchRegistry
    | SessionGates
    | TurnBoundaries
    | SessionLiveness
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
    | WorkspaceTermination
    | SessionReconciles
    | CaptureHarvests
    | LaunchGating
    | ProtocolLaunches
    | FreshLaunches
    | PreviewPreparations
    | ExecutorRetirementsRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    const protocolHost = yield* ProtocolHost;
    const protocolTurns = yield* ProtocolTurns;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const processes = yield* SessionProcessesRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* ExecutorRetirementsRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const { capture } = yield* SessionPrincipals;
    const { forkSelectionFor } = yield* TurnBoundaries;
    const { agentIsLive } = yield* SessionLiveness;
    const { oneLaunch } = yield* LaunchGating;
    const { resumeSession } = yield* ProtocolLaunches;
    const { launchInternalBody } = yield* FreshLaunches;
    const { restartReplacedServices } = yield* PreviewPreparations;
    const { stoppedDuringReplacement, updatePlan, replacing, relaunching, endPlannedLaunch } =
      yield* LaunchRegistry;
    const { stopUnderWay } = yield* SessionGates;
    const { drainThenTerminate, sweepWorkspace } = yield* SessionReconciles;
    const { harnessStateFor } = yield* CaptureHarvests;
    const { endDrain } = yield* WorkspaceTermination;
    const { removeIfRequested } = yield* ExecutorEndWrites;

    /**
     * The owner stopped a session whose executor is being replaced: marked, or a Stop asked after
     * the replacement began and still closing its agent, which has not marked it yet (SLNT-111).
     * Either way the replacement's pickup starts nothing.
     */
    const stoppedReplacing = (sessionId: SessionId) =>
      stoppedDuringReplacement.has(sessionId) || stopUnderWay(sessionId);

    /**
     * An executor replacement's pickup: the holder's agent resumes, in the launch gate
     * (SLNT-167). A launch under way may yet start nothing (refused, or failed early), so the
     * pickup it held off is owed by the plan in the column (`owingPickup`), which the reaper
     * takes up once the gate is free (`resumeDrain`); the resume then refuses over an agent that
     * launch did start.
     *
     * The owner's Stop marks the replacement (`stoppedDuringReplacement`) before it clears the
     * column. So the pickup asks the mark before its write and again once the write landed: a
     * Stop that won while the write was on its way finds no pickup left after it.
     */
    const pickUpReplaced = (session: Session, failed: string) =>
      oneLaunch(session.id)(resumeSession(session.id, null)).pipe(
        Effect.catch((error) =>
          isLaunchUnderWay(error)
            ? Effect.gen(function* () {
                if (stoppedDuringReplacement.has(session.id)) return;
                yield* updatePlan(session.id, (stored) => owingPickup(stored, session.harness));
                if (stoppedDuringReplacement.has(session.id)) {
                  yield* updatePlan(session.id, withoutPickup);
                }
              })
            : Effect.logWarning(failed).pipe(
                Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
              ),
        ),
      );

    /**
     * Replacement ahead of the platform's cap (`planExecutorCap`): drain, then terminate, then a
     * pickup that launches anywhere with the head plan. Death, the cap, sandbox replacement and
     * platform moves are one path. A drain that does not save postpones the replacement: the
     * workspace is kept and the next sweep tries again.
     */
    // Untraced: it waits out a drain, which a stalled executor holds for ten minutes; the
    // drain and the launch after it are traces of their own (SLNT-1404).
    const replaceExecutor = Effect.fnUntraced(function* (session: Session) {
      if (capture === null || replacing.has(session.id)) return;
      replacing.add(session.id);
      const attempt = Effect.gen(function* () {
        yield* Effect.logInfo(
          "session engine: capture mode · replacing the executor before the cap",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, worktreeId: session.worktreeId }));
        if (session.sealantWorkspaceId !== null) {
          const outcome = yield* drainThenTerminate(
            session.id,
            session.sealantWorkspaceId,
            "replacement",
            true,
          );
          // A stop taken whose end is not observed yet goes on too: the wait below is for the
          // lease, released on an observed end or lapsing with the executor's heartbeats.
          if (outcome !== "terminated" && outcome !== "stop-requested" && outcome !== "gone") {
            yield* Effect.logWarning(
              `session engine: capture mode · replacement postponed · ${outcome}`,
            ).pipe(Effect.annotateLogs({ sessionId: session.id }));
            return;
          }
        }
        // The lease is released once the termination is observed; when it was not, it lapses
        // with the executor's heartbeats. Wait for either, bounded.
        const deadline = clock.currentTimeMillisUnsafe() + 60_000;
        while (clock.currentTimeMillisUnsafe() < deadline && !stoppedReplacing(session.id)) {
          const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
          if (lease === null || !lease.live) break;
          yield* Effect.sleep(Duration.seconds(2));
        }
        // The owner stopped the session while it was being saved: saved and ended, and that is
        // all — no new executor.
        if (stoppedReplacing(session.id)) {
          yield* Effect.logInfo(
            "session engine: capture mode · stopped during the replacement · nothing relaunched",
          ).pipe(Effect.annotateLogs({ sessionId: session.id }));
          return;
        }
        yield* pickUpReplaced(session, "session engine: replacement pickup failed");
      });
      yield* attempt.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            replacing.delete(session.id);
            stoppedDuringReplacement.delete(session.id);
          }),
        ),
      );
    });

    /** Launches a planned relaunch has tried in this process, by session: bounded. */
    const plannedLaunchAttempts = new Map<SessionId, number>();

    /**
     * A planned `launch` after a restart (review 2026-09-28 #9). A process carrying its
     * correlation id says the launch ran, not that its opening turn arrived: only a turn with
     * the correlation, durably accepted, does. So:
     * - `done`: that turn exists, the launch had no opening turn and its process ran, or the
     *   opening turn was just accepted — by the correlated process while it is live and hosted,
     *   else by another live, hosted protocol agent of the session;
     * - otherwise, with no agent live, the launch runs again (under a fresh correlation id when
     *   a process already carries the planned one), at most `PLANNED_LAUNCH_ATTEMPTS` times
     *   here;
     * - `retained`: nothing could take the turn now, or the launch failed. The plan stays for
     *   the next try, and the session says `opening prompt not delivered · …`.
     * Only `done` or the owner's stop clears the plan.
     */
    const finishPlannedLaunch = (
      sessionId: SessionId,
      plan: Extract<RelaunchPlan, { readonly kind: "launch" }>,
    ): Effect.Effect<"done" | "retained"> => {
      const retain = (why: string) =>
        Effect.gen(function* () {
          const words = `${OPENING_PROMPT_NOT_DELIVERED} · ${why}`;
          const current = yield* sessions
            .byId(sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          // Said once per reason: the reaper asks again every tick.
          if (current !== null && current.summary !== words) {
            yield* Effect.logWarning(`session engine: ${words}`).pipe(
              Effect.annotateLogs({ sessionId, launchCorrelationId: plan.launchCorrelationId }),
            );
            yield* sessionLifecycle.setSummary(sessionId, words);
          }
          return "retained" as const;
        });
      return Effect.gen(function* () {
        const prompt = plan.start?.prompt?.trim() ?? "";
        const opening =
          prompt === ""
            ? null
            : yield* conversationTurns.byLaunchCorrelation(sessionId, plan.launchCorrelationId);
        // An opening turn still waiting for a process (SLNT-1237) was recorded, not taken.
        if (opening !== null && !isWaitingTurn(opening)) return "done" as const;
        const correlated = yield* processes.byLaunchCorrelation(plan.launchCorrelationId);
        if (prompt === "" && correlated !== null) return "done" as const;
        if (prompt !== "") {
          // Whoever can take the opening turn now: the correlated process first, then any live
          // protocol agent of the session that is hosted here.
          const candidates = [
            ...(correlated === null ? [] : [correlated]),
            ...(yield* processes.listForSession(sessionId)),
          ];
          for (const candidate of candidates) {
            if (
              candidate.sessionId !== sessionId ||
              candidate.kind !== "agent-protocol" ||
              !isLiveAgentProcess(candidate) ||
              !(yield* protocolHost.has(candidate.id))
            ) {
              continue;
            }
            yield* protocolTurns.submitTurn(
              sessionId,
              prompt,
              plan.author,
              plan.launchCorrelationId,
              yield* forkSelectionFor(sessionId, undefined),
            );
            plannedLaunchAttempts.delete(sessionId);
            return "done" as const;
          }
        }
        if (yield* agentIsLive(yield* sessions.byId(sessionId))) {
          return yield* retain("the agent runs but cannot take it now");
        }
        const attempts = (plannedLaunchAttempts.get(sessionId) ?? 0) + 1;
        if (attempts > PLANNED_LAUNCH_ATTEMPTS) {
          return yield* retain(`${PLANNED_LAUNCH_ATTEMPTS} launches did not take it`);
        }
        plannedLaunchAttempts.set(sessionId, attempts);
        // A correlation id a process already carries is spent (one process per id): the
        // relaunch plan takes the fresh one before the old executor drains (`launchInternal`).
        const correlation =
          correlated === null
            ? plan.launchCorrelationId
            : isWorkspaceWakeLaunch(plan.launchCorrelationId)
              ? `${plan.launchCorrelationId}:${crypto.randomUUID()}`
              : `relaunch:${crypto.randomUUID()}`;
        // A waiting opening turn goes with the fresh id, so the relaunch's submit finds it
        // rather than asking the same words again.
        if (opening !== null && correlation !== plan.launchCorrelationId)
          yield* conversationAdmissions.rekeyWaitingTurn(
            sessionId,
            plan.launchCorrelationId,
            correlation,
          );
        // The harness's saved state when there is one; a process that ended before anything
        // harvested it leaves none, and the opening prompt still goes (a protocol start resumes
        // by its own id).
        const state = yield* harnessStateFor(yield* sessions.byId(sessionId)).pipe(
          Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed(null)),
        );
        yield* launchInternalBody(
          sessionId,
          agentLaunch(plan.argv, {
            state,
            launchCorrelationId: correlation,
            resumeId: plan.resumeId,
            protocolStart: plan.start,
            protocolAuthor: plan.author,
          }),
        );
        plannedLaunchAttempts.delete(sessionId);
        return "done" as const;
      }).pipe(Effect.catch((error) => retain(`the launch failed · ${error.message}`)));
    };

    /**
     * Take up a durable drain intent no fiber in this process is running — after a restart, or
     * after a drain that kept its workspace: a stop finishes its tail (harvest, then the
     * drain); a relaunch or a replacement drains and terminates.
     */
    const resumeDrain = (session: Session) =>
      Effect.gen(function* () {
        const workspaceId = session.sealantWorkspaceId;
        // A relaunch's last step: the launch it planned (`RelaunchPlan`). Taken up only when no
        // launch here is carrying it out, and in the launch gate (SLNT-167): a launch admitted
        // while the plan ran would tear down what it started. One under way leaves the plan for
        // the next pass, read again then.
        const finishRelaunch = oneLaunch(session.id)(
          Effect.gen(function* () {
            const stored = yield* sessionCaptureDrains.relaunchOf(session.id);
            if (stored === null || relaunching.has(session.id) || stopUnderWay(session.id)) {
              return;
            }
            const plan = readRelaunchPlan(stored);
            relaunching.set(session.id, planIdOf(stored));
            yield* Effect.logInfo(
              "session engine: capture mode · finishing a relaunch after a restart",
            ).pipe(Effect.annotateLogs({ sessionId: session.id, kind: plan.kind }));
            // Kept until the attempt has run its course, so a restart in the middle tries again;
            // the correlation id makes the launch and its opening turn happen once. A launch
            // whose opening turn was not accepted keeps its plan (`finishPlannedLaunch`).
            const attempt: Effect.Effect<"done" | "retained"> =
              plan.kind === "launch"
                ? finishPlannedLaunch(session.id, plan)
                : resumeSession(session.id, plan.harness).pipe(
                    Effect.as("done" as const),
                    Effect.catch((error) =>
                      Effect.logWarning("session engine: the relaunch could not be finished").pipe(
                        Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
                        Effect.as("done" as const),
                      ),
                    ),
                  );
            yield* attempt.pipe(
              Effect.onExit((exit) =>
                Effect.suspend(() => {
                  // The plan carried out now: a launch it ran may have planned its own, and a
                  // launch that ended took it out already (`launchInternal`).
                  const own = relaunching.get(session.id);
                  relaunching.delete(session.id);
                  return own !== undefined && Exit.isSuccess(exit) && exit.value === "done"
                    ? endPlannedLaunch(session.id, own, true)
                    : Effect.void;
                }),
              ),
            );
          }),
        ).pipe(
          Effect.catch(() =>
            Effect.logInfo(
              "session engine: capture mode · the relaunch waits · a launch of the session is under way",
            ).pipe(Effect.annotateLogs({ sessionId: session.id })),
          ),
        );
        if (session.captureDrain === null) {
          yield* finishRelaunch;
          return;
        }
        if (workspaceId === null) {
          yield* endDrain(session.id);
          yield* removeIfRequested(session.id);
          yield* finishRelaunch;
          return;
        }
        if (session.captureDrain === "replacement") {
          // A pre-release executor's replacement taken up after a restart starts the holder's
          // `mend.toml` Services again, as one finished in this process does.
          const retiring =
            capture !== null && harnessLayoutConfig.flag === "person"
              ? yield* harnessLayouts.retirementOf(workspaceId)
              : null;
          yield* replaceExecutor(session);
          yield* restartReplacedServices(
            session,
            retiring?.sessionId === session.id ? retiring.restart : [],
          );
          // A pre-release executor's replacement taken up after a restart: its retirement ends
          // with it (docs/adr/0016, decision 14).
          if (capture !== null && harnessLayoutConfig.flag === "person") {
            const retirement = yield* harnessLayouts.retirementOf(workspaceId);
            const after = yield* sessions
              .byId(session.id)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
            if (retirement !== null && after?.sealantWorkspaceId !== workspaceId) {
              yield* harnessLayouts.clearRetirement(workspaceId);
            }
          }
          return;
        }
        // A relaunch the owner's stop cancelled drains as a stop does: whatever runs in the
        // workspace now is theirs.
        if (
          session.captureDrain === "relaunch" &&
          (yield* sessionCaptureDrains.relaunchOf(session.id)) !== null
        ) {
          const outcome = yield* drainThenTerminate(session.id, workspaceId, "relaunch", true);
          if (outcome === "terminated" || outcome === "stop-requested" || outcome === "gone") {
            yield* finishRelaunch;
          }
          return;
        }
        yield* sweepWorkspace(session.id);
      }).pipe(
        asSealantUser(session.ownerUserId),
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: a drain could not be taken up").pipe(
            Effect.annotateLogs({ sessionId: session.id, cause: String(cause) }),
          ),
        ),
      );

    return PlannedRelaunches.of({ stoppedReplacing, pickUpReplaced, replaceExecutor, resumeDrain });
  });
  static readonly layerNoDeps: Layer.Layer<
    PlannedRelaunches,
    never,
    | SessionPrincipals
    | ExecutorEndWrites
    | LaunchRegistry
    | SessionGates
    | TurnBoundaries
    | SessionLiveness
    | ProtocolHost
    | ProtocolTurns
    | HarnessLayoutConfig
    | WorkspaceTermination
    | SessionReconciles
    | CaptureHarvests
    | LaunchGating
    | ProtocolLaunches
    | FreshLaunches
    | PreviewPreparations
    | ExecutorRetirementsRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PlannedRelaunches,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | EventPublisher
    | ProtocolHost
    | ProtocolTurns
    | SessionRunsRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | WorktreesRepo
    | SessionRepository
    | PersonLayoutPlatform
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | UserGitAuthorRepo
    | McpServersRepo
    | DopplerRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | CheckpointsRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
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
    | SecretCipher
    | ProjectServiceRecipesRepo
    | WorkspaceCaller
    | PreviewUrls
    | ForwardAdapter
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | MessageSettingsRepo
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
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
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorEndWrites.layer,
          LaunchRegistry.layer,
          SessionGates.layer,
          TurnBoundaries.layer,
          SessionLiveness.layer,
          WorkspaceTermination.layer,
          SessionReconciles.layer,
          CaptureHarvests.layer,
          LaunchGating.layer,
          ProtocolLaunches.layer,
          FreshLaunches.layer,
          PreviewPreparations.layer,
        ),
      ),
    ),
  );
}
