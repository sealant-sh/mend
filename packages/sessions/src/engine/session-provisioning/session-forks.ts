import { createHash } from "node:crypto";

import {
  SessionsRepo,
  SessionLaunchRecordsRepo,
  WorktreesRepo,
  ProjectRepositories,
  ProjectsRepo,
  HarnessLayoutsRepo,
  OrganizationMembersRepo,
  SessionHistoryRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  CheckpointsRepo,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type OrganizationSettingsRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type RemovalFencesRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type ServicesRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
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
  type ProjectServiceRecipesRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationsRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  SessionId,
  WorktreeId,
  type OrganizationId,
  type AgentTurnId,
  type CheckpointId,
  type ProjectId,
} from "@mend/domain";
import {
  ForkRequest,
  canSeeProject,
  ForkOperation,
  InheritedHistory,
  HistoryOperationId,
  SessionHistoryRefusedError,
  type TurnBoundaryId,
  type AgentItem,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import {
  type DeploymentConfig,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
  type SecretCipher,
} from "@mend/store";
import { Effect, Schema, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { worktreeIdentityFor } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { WorktreeCreation } from "../executors/worktree-creation.ts";
import { LaunchGating } from "../launches/gate.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { forkRefused } from "../session-provisioning.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** A session forked at an earlier turn: a new session in its own worktree, with the conversation's history up to that turn. */
export interface SessionForksShape {
  readonly forkSession: (input: {
    readonly actor: string;
    readonly commandId: string;
    readonly request: ForkRequest;
  }) => Effect.Effect<
    {
      readonly id: HistoryOperationId;
      readonly organizationId: OrganizationId;
      readonly actorId: string;
      readonly commandId: string;
      readonly intentDigest: string;
      readonly request: {
        readonly at:
          | { readonly kind: "turn"; readonly turnId: AgentTurnId }
          | { readonly kind: "checkpoint"; readonly checkpointId: CheckpointId }
          | { readonly kind: "latestStable" };
        readonly title: string | null;
        readonly sourceSessionId: SessionId;
        readonly clientTarget?: string | undefined;
        readonly clientSource?: string | undefined;
      };
      readonly intent: {
        readonly kind: "fork";
        readonly projectId: ProjectId;
        readonly title: string;
        readonly sourceBoundaryId: TurnBoundaryId;
        readonly childSessionId: SessionId;
        readonly childWorktreeId: WorktreeId;
      };
      readonly progress:
        | { readonly kind: "preparing" }
        | { readonly kind: "awaitingNative" }
        | { readonly kind: "complete"; readonly providerSessionId: string }
        | { readonly kind: "failed"; readonly reason: string; readonly retryable: boolean }
        | { readonly kind: "recoveryRequired"; readonly reason: string };
      readonly createdAt: Date;
      readonly updatedAt: Date;
    },
    SessionHistoryRefusedError
  >;
}

/** A session forked at an earlier turn: a new session in its own worktree, with the conversation's history up to that turn. */
export class SessionForks extends Context.Service<SessionForks, SessionForksShape>()(
  "@mend/sessions/engine/session-provisioning/SessionForks",
) {
  static readonly make: Effect.Effect<
    SessionForksShape,
    never,
    | WorktreesRepo
    | CheckpointsRepo
    | SessionRepository
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorktreeCreation
    | ExecutorLayouts
    | LaunchGating
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | SessionHistoryRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationItemsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationItems = yield* ConversationItemsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const checkpoints = yield* CheckpointsRepo;
    const history = yield* SessionHistoryRepo;
    const organizations = yield* OrganizationMembersRepo;
    const sessionRepo = yield* SessionRepository;
    const projectRepositories = yield* ProjectRepositories;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture, newWorktreeRuntime } = yield* SessionPrincipals;
    const { completeWorktreeCreation } = yield* WorktreeCreation;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { detached } = yield* LaunchGating;

    const forkSession = (input: {
      readonly actor: string;
      readonly commandId: string;
      readonly request: ForkRequest;
    }) =>
      detached(
        Effect.gen(function* () {
          const memberships = yield* organizations.memberships(input.actor);
          if (memberships.length === 0)
            return yield* forkRefused(
              "forbidden",
              "An organization membership is required to fork a session.",
            );
          const request: ForkRequest = {
            sourceSessionId: input.request.sourceSessionId,
            at: input.request.at,
            title: input.request.title?.trim() || null,
            ...(input.request.clientTarget === undefined
              ? {}
              : { clientTarget: input.request.clientTarget }),
            ...(input.request.clientSource === undefined
              ? {}
              : { clientSource: input.request.clientSource }),
          };
          const intentDigest = createHash("sha256")
            .update(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(ForkRequest))(request)))
            .digest("hex");
          let existing: Effect.Success<ReturnType<typeof history.operation>> = null;
          for (const candidate of memberships) {
            existing = yield* history.operation(
              candidate.organization.id,
              input.actor,
              input.commandId,
            );
            if (existing !== null) break;
          }
          if (
            existing !== null &&
            (existing.intent.kind !== "fork" || existing.intentDigest !== intentDigest)
          )
            return yield* forkRefused(
              "command_conflict",
              "This fork command was already used with different options.",
            );
          const source = existing === null ? yield* sessions.byId(request.sourceSessionId) : null;
          const projectId = existing?.intent.projectId ?? source?.projectId;
          if (projectId === undefined)
            return yield* forkRefused("forbidden", "The source session is unavailable.");
          const project = yield* projects.byId(projectId);
          const membership = memberships.find(
            (candidate) => candidate.organization.id === project.organizationId,
          );
          if (
            membership === undefined ||
            !canSeeProject(project, {
              userId: input.actor,
              organizationId: membership.organization.id,
              role: membership.role,
            })
          )
            return yield* forkRefused(
              "forbidden",
              "The source project is not available to this account.",
            );
          let operation =
            existing === null ? null : Schema.decodeUnknownSync(ForkOperation)(existing);
          if (operation === null) {
            if (source === null)
              return yield* forkRefused("forbidden", "The source session is unavailable.");
            const boundary = yield* history.selectBoundary(source.id, request.at);
            if (boundary === null || boundary.nativeSeedId === null)
              return yield* forkRefused(
                "boundary_unavailable",
                "This response has no exact retained native history and checkpoint boundary. It remains visible, but cannot be forked.",
              );
            if (source.harness !== boundary.selection.harness)
              return yield* forkRefused(
                "unsupported",
                "The source provider differs from the selected native history.",
              );
            const login = yield* personPlatform.loginOf(input.actor, boundary.selection.harness);
            if (login._tag !== "active")
              return yield* forkRefused(
                "login_required",
                "Connect and select your own provider login before forking this response.",
              );
            if (capture !== null && !layoutSteps.personPossible())
              return yield* forkRefused(
                "unsupported",
                "This executor cannot isolate the fork's native conversation on your own login.",
              );
            const seed =
              boundary.nativeSeedId === null ? null : yield* history.seed(boundary.nativeSeedId);
            if (seed === null)
              return yield* forkRefused(
                "boundary_unavailable",
                "The retained native history is unavailable.",
              );
            const turns = yield* conversationTurns.listTurns(source.id).pipe(Effect.orDie);
            const anchor = boundary.anchor;
            const selected =
              anchor.kind === "turn" ? turns.find((turn) => turn.id === anchor.turnId) : null;
            if (
              boundary.anchor.kind === "turn" &&
              (selected === undefined || selected === null || selected.endedAt === null)
            )
              return yield* forkRefused(
                "boundary_unavailable",
                "The selected response is not a completed native boundary.",
              );
            const prefix = turns.filter(
              (turn) =>
                selected !== undefined &&
                selected !== null &&
                turn.ordinal <= selected.ordinal &&
                turn.withdrawnHistoryRevision === null,
            );
            const items: AgentItem[] = [];
            let after = 0;
            for (;;) {
              const page = yield* conversationItems.listItems(source.id, after, 512);
              items.push(...page);
              if (page.length < 512) break;
              after = page.at(-1)?.seq ?? after;
            }
            const inherited = yield* history.fork(source.id);
            const view: InheritedHistory = [
              ...(inherited?.history ?? []),
              ...prefix.map((turn) => ({
                sourceSessionId: source.id,
                sourceTurnId: turn.id,
                ordinal: turn.ordinal,
                author: turn.author,
                input: turn.input,
                status: turn.status,
                selection: turn.selection,
                createdAt: turn.createdAt,
                endedAt: turn.endedAt,
                items: items
                  .filter((item) => item.turnId === turn.id)
                  .map((item) => ({
                    id: item.id,
                    kind: item.kind,
                    status: item.status,
                    title: item.title,
                    text: item.text,
                  })),
              })),
            ];
            const inheritedViewDigest = createHash("sha256")
              .update(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(InheritedHistory))(view)))
              .digest("hex");
            const now = new Date(clock.currentTimeMillisUnsafe());
            const id = HistoryOperationId.make(crypto.randomUUID());
            const childSessionId = SessionId.make(crypto.randomUUID());
            const childWorktreeId = WorktreeId.make(crypto.randomUUID());
            operation = yield* history.reserve(
              {
                id,
                organizationId: membership.organization.id,
                actorId: input.actor,
                commandId: input.commandId,
                intentDigest,
                request,
                intent: {
                  kind: "fork",
                  projectId: project.id,
                  title: request.title ?? `Fork of ${source.label ?? "session"}`,
                  sourceBoundaryId: boundary.id,
                  childSessionId,
                  childWorktreeId,
                },
                progress: { kind: "preparing" },
                createdAt: now,
                updatedAt: now,
              },
              {
                childSessionId,
                sourceSessionId: source.id,
                rootSessionId: inherited?.provenance.rootSessionId ?? source.id,
                sourceBoundaryId: boundary.id,
                sourceTurnId: boundary.anchor.kind === "turn" ? boundary.anchor.turnId : null,
                sourceCheckpointId: boundary.checkpointId,
                sourceNativeSeedId: boundary.nativeSeedId,
                inheritedViewDigest,
                requestedBy: input.actor,
                requestedAt: now,
              },
              view,
            );
          }
          if (
            operation.progress.kind === "awaitingNative" ||
            operation.progress.kind === "complete"
          )
            return operation;
          if (
            operation.progress.kind === "recoveryRequired" ||
            (operation.progress.kind === "failed" && !operation.progress.retryable)
          )
            return yield* forkRefused(
              "preparation_failed",
              "The fork needs recovery before it can be used.",
            );
          const token = crypto.randomUUID();
          if (!(yield* history.claim(operation.id, token)))
            return Schema.decodeUnknownSync(ForkOperation)(
              (yield* history.operation(
                membership.organization.id,
                input.actor,
                input.commandId,
              )) ?? operation,
            );
          const reserved = operation;
          return yield* Effect.gen(function* () {
            const boundary = yield* history.boundary(reserved.intent.sourceBoundaryId);
            if (
              boundary === null ||
              boundary.nativeSeedId === null ||
              (yield* history.seed(boundary.nativeSeedId)) === null
            )
              return yield* forkRefused(
                "boundary_unavailable",
                "The admitted fork's retained evidence is unavailable.",
              );
            const identity = worktreeIdentityFor(reserved.intent.childWorktreeId, null);
            let worktree = yield* worktreesRepo
              .byId(identity.id)
              .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
            if (worktree === null) {
              const created = yield* sessionRepo.createWorktree(
                yield* projectRepositories.ofProject(project),
                identity,
                { kind: "fork", boundary },
                null,
              );
              // The child's id is the fork's own: no other row holds its directory as a name.
              worktree = yield* worktreesRepo
                .create({
                  id: identity.id,
                  projectId: project.id,
                  name: identity.directory,
                  directory: identity.directory,
                  branch: created.branch,
                  baseSha: created.baseSha,
                  baseRef: created.baseRef,
                  handoff: null,
                  sessionRuntime: yield* newWorktreeRuntime(project.organizationId),
                })
                .pipe(Effect.catchTag("WorktreeKeyTakenError", (error) => Effect.die(error)));
            }
            if (capture !== null) {
              layoutSteps.noteRecorded();
              yield* harnessLayouts.requestLayout(worktree.id, "person");
            }
            yield* completeWorktreeCreation(project, worktree);
            if ((yield* checkpoints.countForWorktree(worktree.id)) === 0)
              return yield* forkRefused(
                "preparation_failed",
                "The child's initial checkpoint could not be saved.",
              );
            const child = yield* sessions
              .byId(reserved.intent.childSessionId)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
            if (child === null)
              yield* sessions.create({
                id: reserved.intent.childSessionId,
                projectId: project.id,
                worktreeId: worktree.id,
                harness: boundary.selection.harness,
                label: reserved.intent.title,
                worktree: worktree.directory,
                branch: worktree.branch,
                baseSha: worktree.baseSha,
                baseRef: worktree.baseRef ?? worktree.baseSha,
                contextSnapshotId: null,
                ownerUserId: input.actor,
                origin: "mend",
                autoLand: false,
              });
            yield* sessionLaunchRecords.setLaunchOptions(reserved.intent.childSessionId, {
              model: boundary.selection.model,
              effort: boundary.selection.effort,
            });
            if (!(yield* history.progress(reserved.id, token, { kind: "awaitingNative" })))
              return yield* forkRefused(
                "preparing",
                "Another preparation owns this fork. Retry the same command.",
              );
            return Schema.decodeUnknownSync(ForkOperation)(
              (yield* history.operation(reserved.organizationId, input.actor, input.commandId)) ??
                reserved,
            );
          }).pipe(
            Effect.raceFirst(
              Effect.forever(
                Effect.sleep("30 seconds").pipe(
                  Effect.andThen(history.claim(reserved.id, token)),
                  Effect.flatMap((held) =>
                    held
                      ? Effect.void
                      : Effect.fail(
                          forkRefused(
                            "preparing",
                            "The fork preparation lease was lost. Retry the same command.",
                          ),
                        ),
                  ),
                ),
              ),
            ),
            Effect.ensuring(history.release(reserved.id, token)),
          );
        }).pipe(
          Effect.catch((error) =>
            error._tag === "SessionHistoryRefusedError"
              ? Effect.fail(error)
              : Effect.fail(
                  new SessionHistoryRefusedError({
                    reason: "preparation_failed",
                    message:
                      "The fork could not be prepared. Retry the same command to recover its reserved child.",
                  }),
                ),
          ),
        ),
      );

    return SessionForks.of({ forkSession });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionForks,
    never,
    | ProjectRepositories
    | WorktreesRepo
    | CheckpointsRepo
    | SessionRepository
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorktreeCreation
    | ExecutorLayouts
    | LaunchGating
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | SessionHistoryRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationItemsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionForks,
    never,
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionRepository
    | HotWorkspacesRepo
    | ServiceForwardsRepo
    | SetupRunsRepo
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | ServicesRepo
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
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
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | SessionSocketHost
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | WorkspaceGitHooks
    | AccessPolicies
    | SessionGitOpsRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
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
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          LaunchGating.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          WorktreeCreation.layer,
        ),
      ),
    ),
  );
}
