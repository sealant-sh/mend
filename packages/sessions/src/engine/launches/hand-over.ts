import {
  type SessionProcessesRepo,
  SessionsRepo,
  SessionRunsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionHistoryRepo,
  SharedConversationsRepo,
  ConversationTurnsRepo,
  OrganizationMembersRepo,
  type SessionNotFoundError,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ServicesRepo,
  type WorktreesRepo,
  type RemovalFencesRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type HotWorkspacesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionProcessObservationsRepo,
  type OrganizationsRepo,
  type PreviewControlsRepo,
  type HarnessLayoutsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationDispatchRepo,
  type ConversationAdmissionsRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionProcess,
  canSteerSession,
  sharesControl,
  canSeeProject,
  type EffortLevel,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  DotfilesStore,
  SourcePolicy,
  SecretCipher,
  MendKeys,
  AgentBridge,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import { isConversationHarness, isForeignReasoningRefusal } from "../../conversation-home.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { bounded } from "../../harness-layout-state.ts";
import {
  layoutRefused,
  isAuthenticationFailure,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import {
  type ProtocolSharedControl,
  type ProtocolHostHooks,
  type RehydrateProtocolProcessInput,
  type ProtocolPipe,
} from "../../protocol-host/shared.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { ConversationWaits } from "../conversation-state/conversation-waits.ts";
import { PastedImages } from "../conversation-state/pasted-images.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { LaunchRefusedError } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionAgentAccess } from "../workspace-services/session-agent-access.ts";
import { TerminalTurns } from "../workspace-services/terminal-turns.ts";
import { ConversationHandOvers } from "./conversation-hand-overs.ts";
import { LaunchHooksLink } from "./hooks-link.ts";

/** The protocol hooks a launch hands its agent, the control a person shares over a conversation, and a conversation's input rehydrated for a new process. */
export interface HandOversShape {
  readonly rehydrateInputOf: (
    protocolProcess: SessionProcess,
    pipe: ProtocolPipe,
  ) => Effect.Effect<
    {
      process: SessionProcess;
      pipe: ProtocolPipe;
      cwd: string;
      claudePlanFile:
        | ((filePath: string, blockedPath: string) => Effect.Effect<boolean>)
        | undefined;
      model: string | undefined;
      effort: EffortLevel | undefined;
      permissionMode: "bypass" | "ask";
      hooks: ProtocolHostHooks;
      launchedWithLoginOf: string | null;
      runsAs: string | null;
    },
    SessionNotFoundError | LaunchRefusedError
  >;
  /** The engine-side observations a protocol adapter reports back; both launch paths and rehydrate share them. */
  readonly protocolHooksFor: (agentProcess: SessionProcess, fresh?: boolean) => ProtocolHostHooks;
}

/** The protocol hooks a launch hands its agent, the control a person shares over a conversation, and a conversation's input rehydrated for a new process. */
export class HandOvers extends Context.Service<HandOvers, HandOversShape>()(
  "@mend/sessions/engine/launches/HandOvers",
) {
  static readonly make: Effect.Effect<
    HandOversShape,
    never,
    | Scope.Scope
    | SessionRunsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | Checkpoints
    | ExecutorLayouts
    | ExecutorEnds
    | ConversationStarts
    | SteeringRefusals
    | ConversationWaits
    | TurnBoundaries
    | TerminalTurns
    | SessionAgentAccess
    | SessionReconciles
    | LaunchHooksLink
    | ConversationHandOvers
    | PastedImages
    | OrganizationMembersRepo
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const conversations = yield* ConversationTurnsRepo;
    const sessions = yield* SessionsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const projects = yield* ProjectsRepo;
    const history = yield* SessionHistoryRepo;
    const organizations = yield* OrganizationMembersRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { refreshChangeHead } = yield* Checkpoints;
    const { requireReplacementSender, layoutSteps } = yield* ExecutorLayouts;
    const { memoryLimitHitOf } = yield* ExecutorEnds;
    const { claudePlanFileFor } = yield* ConversationStarts;
    const {
      OWNERS_PROCESS_ONLY,
      STEERED_AFTER_SHARING_OFF,
      reloginAfterFailure,
      sayForeignReasoning,
    } = yield* SteeringRefusals;
    const { recordConversationWait } = yield* ConversationWaits;
    const { sealSessionOrigin, sealTurnBoundary } = yield* TurnBoundaries;
    const { restoreNotesOf } = yield* TerminalTurns;
    const { launchLoginOfProcess } = yield* SessionAgentAccess;
    const { reconcileSession } = yield* SessionReconciles;

    // The launches reach this through the link (`LaunchHooksLink`), bound once it exists.
    const hooksLink = yield* LaunchHooksLink;
    const { handOverConversation } = yield* ConversationHandOvers;
    const { placeKept } = yield* PastedImages;

    /**
     * `agy acp --stdio` loads `~/.gemini/antigravity-cli/antigravity-oauth-token` into Go's
     * in-memory `oauth2.TokenSource` once at process start and never re-reads disk when Sealant's
     * keep-fresh sweeper pushes a refreshed copy (nor on a 401 or a second `authenticate` RPC).
     * Track each Antigravity process's starting credential revision (and any auth failure seen on
     * a turn) so Mend replaces the idle `agy acp` process in place before sending a turn once
     * Sealant has refreshed the login.
     */
    const antigravityTokenBaseline = bounded<
      string,
      { readonly revision: number | null; readonly accessExpiresAt: number | null }
    >();
    const staleAntigravityProcesses = bounded<string, true>();

    const needsAntigravityLoginRefresh = (
      agentProcess: SessionProcess,
      sender: string,
      fresh: boolean,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (agentProcess.harness !== "antigravity") return false;
        if (staleAntigravityProcesses.get(agentProcess.id) === true) return true;
        const state = yield* personPlatform.loginTokenState(sender, "antigravity");
        if (state === null) return false;
        const baseline = antigravityTokenBaseline.get(agentProcess.id);
        if (baseline !== undefined) {
          if (baseline.revision !== null && state.revision !== null) {
            return state.revision !== baseline.revision;
          }
          if (baseline.accessExpiresAt !== null && state.accessExpiresAt !== null) {
            return state.accessExpiresAt !== baseline.accessExpiresAt;
          }
        }
        if (state.refreshedAt !== null && state.refreshedAt > agentProcess.createdAt.getTime()) {
          return true;
        }
        if (fresh || baseline === undefined) {
          antigravityTokenBaseline.set(agentProcess.id, {
            revision: state.revision,
            accessExpiresAt: state.accessExpiresAt,
          });
        }
        return false;
      });

    /**
     * Shared steering for an agent process that runs as a person (docs/adr/0016, decision 6):
     * every queued turn runs as its sender, Mend's own as the owner. A turn of the person the
     * process runs as is sent to it; another sender's turn, or any turn once shared control
     * asks for the neutral context of a conversation not moved yet, hands the conversation to a
     * new process once this one's own work has finished. Same-person turns pay nothing more.
     */
    const sharedControlFor = (agentProcess: SessionProcess): ProtocolSharedControl | undefined => {
      const runsAs = agentProcess.runsAs;
      if (!isConversationHarness(agentProcess.harness)) return undefined;
      if (runsAs === null) {
        // A process whose person is not recorded: in a person-layout executor it can only be
        // its owner's, started before steering, and only its owner sends turns to it until it
        // restarts; never someone else's turn on the owner's login (review of mend#572, P1-1).
        // Elsewhere (a shared executor, the flag off) nothing changes.
        return layoutSteps.personPossible()
          ? {
              decide: (turn) =>
                Effect.gen(function* () {
                  const session = yield* sessions.byId(turn.sessionId);
                  if (turn.author === null || turn.author === session.ownerUserId) {
                    return { kind: "send" } as const;
                  }
                  const launchId = yield* executorLaunchIdOf(
                    session,
                    agentProcess.sealantWorkspaceId,
                  );
                  return (launchId === null && capture !== null) ||
                    (yield* layoutSteps.layoutOfLaunch(launchId)) === "person"
                    ? ({ kind: "refuse", words: OWNERS_PROCESS_ONLY } as const)
                    : ({ kind: "send" } as const);
                }).pipe(
                  Effect.catchTag("SessionNotFoundError", () =>
                    Effect.succeed({ kind: "send" } as const),
                  ),
                ),
              waiting: () => Effect.void,
              handOver: () => Effect.void,
            }
          : undefined;
      }
      return {
        decide: (turn) =>
          Effect.gen(function* () {
            const session = yield* sessions.byId(turn.sessionId);
            const owner = session.ownerUserId;
            if (owner === null) return { kind: "send" } as const;
            const sender = turn.author ?? owner;
            // Shared control turned off, or taken back from this sender, while the turn
            // waited (docs/adr/0026, decision 7).
            if (!canSteerSession(session, sender)) {
              return { kind: "refuse", words: STEERED_AFTER_SHARING_OFF } as const;
            }
            const moved = (yield* harnessLayouts.sharedConversationOf(session.id)) !== null;
            if (sender === runsAs && (moved || !sharesControl(session))) {
              return { kind: "send" } as const;
            }
            return { kind: "hand-over", sender } as const;
          }).pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.succeed({ kind: "send" } as const),
            ),
          ),
        waiting: (wait) => recordConversationWait(wait, agentProcess.sessionId),
        handOver: (sender, turnId, check) =>
          handOverConversation(agentProcess, sender, turnId, check),
      };
    };

    /** The engine-side observations a protocol adapter reports back; both launch paths and rehydrate share them. */
    const protocolHooksFor = (agentProcess: SessionProcess, fresh = false): ProtocolHostHooks => {
      const ordinaryControl = sharedControlFor(agentProcess);
      const sharedControl: ProtocolSharedControl = {
        decide: (turn) =>
          Effect.gen(function* () {
            const fork = yield* history.fork(turn.sessionId);
            const binding = yield* history.nativeBinding?.(turn.sessionId) ?? Effect.succeed(null);
            if (fork !== null && binding === null) {
              const session = yield* sessions.byId(turn.sessionId).pipe(Effect.orDie);
              const sender = turn.author ?? session.ownerUserId;
              if (sender === null || !isConversationHarness(session.harness))
                return { kind: "refuse", words: "This fork has no supported provider identity." };
              if (fork.operation.progress.kind !== "complete")
                return {
                  kind: "refuse",
                  words:
                    "This fork has not bound its native conversation. Retry its preparation before sending.",
                };
              if (
                sender !== session.ownerUserId &&
                (!canSteerSession(session, sender) ||
                  capture === null ||
                  agentProcess.runsAs === null)
              )
                return {
                  kind: "refuse",
                  words: "This fork can only use its owner's login in this environment.",
                };
              const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
              const member = yield* organizations.membershipIn(project.organizationId, sender);
              if (
                member === null ||
                !canSeeProject(project, {
                  userId: sender,
                  organizationId: member.organization.id,
                  role: member.role,
                })
              )
                return {
                  kind: "refuse",
                  words: "This account can no longer access the fork's project.",
                };
              if ((yield* personPlatform.loginOf(sender, session.harness))._tag !== "active")
                return {
                  kind: "refuse",
                  words: "Connect and select your own provider login before sending to this fork.",
                };
            }
            const decision =
              ordinaryControl === undefined
                ? ({ kind: "send" } as const)
                : yield* ordinaryControl.decide(turn);
            if (decision.kind !== "send" || agentProcess.harness !== "antigravity") {
              return decision;
            }
            const sender =
              agentProcess.runsAs ??
              turn.author ??
              (yield* sessions.byId(turn.sessionId).pipe(
                Effect.map((session) => session.ownerUserId),
                Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)),
              ));
            if (
              sender !== null &&
              (yield* needsAntigravityLoginRefresh(agentProcess, sender, fresh))
            ) {
              return { kind: "hand-over", sender, refreshLogin: true } as const;
            }
            return decision;
          }),
        waiting: (wait) => ordinaryControl?.waiting(wait) ?? Effect.void,
        handOver: (sender, turnId, check) =>
          ordinaryControl !== undefined && agentProcess.runsAs !== null
            ? ordinaryControl.handOver(sender, turnId, check)
            : handOverConversation(agentProcess, sender, turnId, check),
      };
      return {
        ...(sharedControl === undefined ? {} : { sharedControl }),
        // Images pasted while the agent's workspace was being made go in before any turn does, so
        // a message naming one never reaches the agent before the file (SLNT-1669).
        beforeDispatch: () =>
          sealSessionOrigin(agentProcess, fresh).pipe(
            Effect.andThen(placeKept(agentProcess.sessionId)),
          ),
        onSessionReady: (providerSessionId) =>
          Effect.gen(function* () {
            const fork = yield* history.fork(agentProcess.sessionId);
            const binding = yield* (
              history.nativeBinding?.(agentProcess.sessionId) ?? Effect.succeed(null)
            );
            if (
              fork !== null &&
              binding === null &&
              !(yield* history.bindNative(agentProcess.sessionId, providerSessionId))
            )
              yield* Effect.die(
                new Error(
                  "The native fork identity conflicts with its durable receipt. Recovery is required.",
                ),
              );
          }),
        restoreNotes: (turn) => restoreNotesOf(turn),
        replaceSelection: (sender, turn, check) =>
          handOverConversation(agentProcess, sender, turn.id, check),
        onRequestChanged: (changedSessionId) =>
          reconcileSession(changedSessionId, { sweep: false }).pipe(
            Effect.catchTag("SessionNotFoundError", () => Effect.void),
            Effect.asVoid,
          ),
        onTurnCompleted: (turn, native) =>
          Effect.gen(function* () {
            // A turn refused for its login: for Antigravity, mark the process stale so the next
            // turn replaces `agy acp` (which never reloads disk tokens in place), and in a person
            // executor write the person's logins into their home once more (docs/adr/0016,
            // decision 5), off the turn's path.
            if (turn.status === "failed" && isAuthenticationFailure(turn.error)) {
              if (agentProcess.harness === "antigravity") {
                staleAntigravityProcesses.set(agentProcess.id, true);
              }
              if (layoutSteps.personPossible()) {
                yield* reloginAfterFailure(agentProcess).pipe(forkSealantBackground(scope));
              }
            }
            // A provider that refused reasoning another account made (decision 6): the turn
            // fails with the reason and who can continue; nothing is retried.
            if (
              layoutSteps.personPossible() &&
              turn.status === "failed" &&
              isForeignReasoningRefusal(turn.error)
            ) {
              yield* sayForeignReasoning(turn, agentProcess).pipe(
                catchUnlessInterrupted((cause) =>
                  Effect.logWarning("session engine: a refused turn's words were not set").pipe(
                    Effect.annotateLogs({ turnId: turn.id, cause: Cause.pretty(cause) }),
                  ),
                ),
              );
            }
            // A command the agent ran may have been stopped at the workspace's memory limit:
            // said under this turn, off the turn's path.
            yield* memoryLimitHitOf(agentProcess, "process").pipe(
              Effect.flatMap((hit) =>
                hit === null
                  ? Effect.void
                  : conversations.setTurnMemoryLimit(turn.id, hit).pipe(
                      Effect.ignore({
                        log: "Warn",
                        message: "session engine: set turn memory limit failed; skipped",
                      }),
                    ),
              ),
              forkSealantBackground(scope),
            );
            const currentSession = yield* sessions.byId(turn.sessionId);
            const run =
              agentProcess.sealantRunId === null
                ? null
                : yield* sessionRuns.bySealantRunId(agentProcess.sealantRunId).pipe(Effect.orDie);
            yield* sealTurnBoundary(currentSession, agentProcess, turn, native, {
              sealantRunId: agentProcess.sealantRunId,
              sequence: run?.lastSeenSequence ?? 0n,
            });
            yield* refreshChangeHead(currentSession).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: refresh change head failed; skipped",
              }),
            );
          }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void)),
      };
    };

    const rehydrateInputOf = Effect.fnUntraced(function* (
      protocolProcess: SessionProcess,
      pipe: RehydrateProtocolProcessInput["pipe"],
    ) {
      yield* requireReplacementSender(
        yield* sessions.byId(protocolProcess.sessionId),
        protocolProcess.runsAs ?? (yield* launchLoginOfProcess(protocolProcess)),
      ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const options = protocolProcess.protocolOptions;
      return {
        process: protocolProcess,
        pipe,
        cwd: "/workspace/repo",
        claudePlanFile: yield* claudePlanFileFor(protocolProcess),
        model: options?.model ?? undefined,
        effort: options?.effort ?? undefined,
        permissionMode: options?.permissionMode ?? "bypass",
        hooks: protocolHooksFor(protocolProcess),
        launchedWithLoginOf: yield* launchLoginOfProcess(protocolProcess),
        runsAs: protocolProcess.runsAs,
      } satisfies RehydrateProtocolProcessInput;
    });

    yield* hooksLink.bindProtocolHooks(protocolHooksFor);

    return HandOvers.of({ rehydrateInputOf, protocolHooksFor });
  });
  static readonly layerNoDeps: Layer.Layer<
    HandOvers,
    never,
    | SessionRunsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | Checkpoints
    | ExecutorLayouts
    | ExecutorEnds
    | ConversationStarts
    | SteeringRefusals
    | ConversationWaits
    | TurnBoundaries
    | TerminalTurns
    | SessionAgentAccess
    | SessionReconciles
    | LaunchHooksLink
    | ConversationHandOvers
    | PastedImages
    | OrganizationMembersRepo
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    HandOvers,
    never,
    | SessionRunsRepo
    | PersonLayoutPlatform
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | HarnessLayoutConfig
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | ServicesRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | ProtocolHost
    | ProtocolTurns
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceGitHooks
    | PreviewUrls
    | ForwardAdapter
    | SessionSocketHost
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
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
    | ConversationDispatchRepo
    | ConversationTurnsRepo
    | ConversationAdmissionsRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SessionPrincipals.layer,
          SteeringRefusals.layer,
          ConversationWaits.layer,
          ConversationHandOvers.layer,
          PastedImages.layer,
          TurnBoundaries.layer,
          TerminalTurns.layer,
          SessionReconciles.layer,
          ExecutorEnds.layer,
          Checkpoints.layer,
          SessionAgentAccess.layer,
          ConversationStarts.layer,
          LaunchHooksLink.layer,
        ),
      ),
    ),
  );
}
