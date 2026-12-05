import { createHash } from "node:crypto";

import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  InstanceRolesRepo,
  HotWorkspacesRepo,
  SetupRunsRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ScreensRepo,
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
  SessionNotFoundError,
} from "@mend/db";
import {
  SessionRunsRepo,
  SessionsRepo,
  PreviewsRepo,
  WorktreesRepo,
  ProjectsRepo,
  HarnessLayoutsRepo,
  OrganizationsRepo,
  SessionHistoryRepo,
  AgentConversationRepo,
  CheckpointsRepo,
  SessionProcessesRepo,
  type EventPublisher,
} from "@mend/db";
import {
  SessionId,
  WorktreeId,
  type SealantRunId,
  type SealantWorkspaceId,
  type OrganizationId,
  type AgentTurnId,
  type CheckpointId,
  type ProjectId,
} from "@mend/domain";
import {
  type ServiceStartCause,
  type Worktree,
  type Project,
  type SessionOrigin,
  type SessionPurpose,
  ForkRequest,
  canSeeProject,
  ForkOperation,
  InheritedHistory,
  HistoryOperationId,
  SessionHistoryRefusedError,
  type TurnBoundaryId,
  type Session,
  type AgentItem,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  PersonLayoutPlatform,
  SealantClient,
  type WorkspaceRef,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { GitError } from "@mend/store";
import { Effect, Schema, Option, Cause, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import type { ProtocolHost } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import {
  type WorktreeStart,
  WorktreeNameTakenError,
  SessionRepository,
  type SessionRepositoryError,
  type WorktreeStartUnsupportedError,
  type HandoffReplayedError,
} from "../session-repository.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import { makeWorktreeGitGate, type WorktreeGitGate } from "../worktree-git.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { WorktreeBaseConflictError, HarnessLayoutNotAppliedError } from "./errors.ts";
import { type AcceptedStart, worktreeIdentityFor } from "./executors.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionRunWrites } from "./executors/session-runs.ts";
import { WorktreeCreation } from "./executors/worktree-creation.ts";
import { HotPoolReconciles } from "./hot-pool/hot-pool-reconciles.ts";
import { HotSessionClaims } from "./hot-pool/hot-session-claims.ts";
import { SessionLaunches } from "./launches.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { refuseUnsupportedProject } from "./provisioning/session-repositories.ts";
import { type ProvisionInput } from "./service.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";

const forkRefused = (reason: SessionHistoryRefusedError["reason"], message: string) =>
  new SessionHistoryRefusedError({ reason, message });

/** Join guard: a durable worktree is never silently re-based. */
const refuseBaseConflict = (worktree: Worktree, base: string | null) =>
  base === null || base === worktree.baseRef || base === worktree.baseSha
    ? Effect.void
    : new WorktreeBaseConflictError({
        worktreeId: worktree.id,
        name: worktree.name,
        requestedBase: base,
        baseRef: worktree.baseRef,
      });

/** What the service yields itself, its sibling services included. */
type SessionProvisioningRequirementsNoDeps =
  | SealantClient
  | AgentConversationRepo
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | PreviewsRepo
  | ProjectsRepo
  | WorktreesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionPrincipals
  | SessionRunWrites
  | WorktreeCreation
  | Checkpoints
  | ExecutorLayouts
  | WorkspaceProvisioning
  | SessionLaunches
  | HotSessionClaims
  | HotPoolReconciles;
/** The infrastructure the composition root provides. */
type SessionProvisioningRequirements =
  | EventPublisher
  | SealantClient
  | AgentConversationRepo
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | PreviewsRepo
  | ProjectsRepo
  | WorktreesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | UserGitAuthorRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutConfig
  | ResourceRuntime
  | HotWorkspacesRepo
  | SetupRunsRepo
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
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | WorkspaceGitHooks
  | SessionSocketHost
  | AccessPolicies
  | SessionGitOpsRepo
  | PreviewUrls
  | ForwardAdapter;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const sealant = yield* SealantClient;

  const conversations = yield* AgentConversationRepo;

  const sessions = yield* SessionsRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const previews = yield* PreviewsRepo;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const checkpoints = yield* CheckpointsRepo;

  const history = yield* SessionHistoryRepo;

  const organizations = yield* OrganizationsRepo;

  const sessionRepo = yield* SessionRepository;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const personPlatform = yield* PersonLayoutPlatform;
  const { capture, newWorktreeRuntime, owned } = yield* SessionPrincipals;
  const { settleRunsOfSettled, createSessionRun } = yield* SessionRunWrites;
  const { completeWorktreeCreation, createWorktreeIn } = yield* WorktreeCreation;
  const { tryCheckpoint } = yield* Checkpoints;
  const { layoutSteps, conversationSteps } = yield* ExecutorLayouts;
  const { peopleLiveIn } = yield* WorkspaceProvisioning;
  const { detached, forkSupervision } = yield* SessionLaunches;
  const { claimHotSession } = yield* HotSessionClaims;
  const { requestHotReconcile } = yield* HotPoolReconciles;

  /**
   * Runs left `running` under sessions that settled, each settled with its session's outcome
   * and summary and said once. Startup runs it and the lease reaper every tick. A run whose
   * session is not settled is live work, or the fold's to settle: left alone.
   */
  const reconcileStaleRuns = Effect.fnUntraced(function* () {
    for (const run of yield* sessionRuns.listActive()) {
      const session = yield* sessions
        .byId(run.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt === null) continue;
      const settled = yield* settleRunsOfSettled(session.id);
      if (settled === null) continue;
      yield* Effect.logInfo(
        "session engine: a run left open under a settled session · settled with it",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          sealantRunId: settled.sealantRunId,
          outcome: session.status,
          summary: session.summary,
        }),
      );
    }
  });

  const withWorktreeGit = makeWorktreeGitGate();

  const acceptStart = (cause: ServiceStartCause): Effect.Effect<AcceptedStart> =>
    cause.kind === "person"
      ? Effect.map(previews.nextControlSeq(), (seq) => ({ ...cause, seq }))
      : Effect.succeed(cause);

  const provision = Effect.fn("SessionEngine.provision")(
    function* (input: ProvisionInput) {
      return yield* provisionAs(input);
    },
    (effect, input) => effect.pipe(asSealantUser(input.ownerUserId)),
  );

  /**
   * The container half of provisioning: return the named worktree (join)
   * or create it — git worktree, row, ordinal-0 checkpoint (the place's
   * base state, no session attached), change row. A worktree with zero
   * sessions is a legal durable place.
   */
  const ensureWorktreeIn = Effect.fnUntraced(function* (
    project: Project,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    ownerUserId: string | null,
  ) {
    yield* refuseUnsupportedProject(project);
    if (input.start.kind === "local") {
      const existing = yield* worktreesRepo
        .byId(input.start.worktreeId)
        .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
      if (existing !== null) {
        if (existing.projectId !== project.id)
          return yield* Effect.die(new Error("Local worktree belongs to another project"));
        yield* completeWorktreeCreation(project, existing);
        return existing;
      }
      const holder = (yield* worktreesRepo.listForProject(project.id)).find(
        (row) => row.branch === project.defaultBranch,
      );
      if (holder !== undefined)
        return yield* new WorktreeNameTakenError({
          branch: project.defaultBranch,
          message: `Local cannot start: branch "${project.defaultBranch}" is already checked out by worktree "${holder.name}". Switch that worktree to another branch before starting Local. Mend has left it unchanged.`,
        });
    }
    if (input.start.kind === "base" && input.start.targetBranch !== undefined) {
      if (ownerUserId === null || input.start.base !== null)
        return yield* new GitError({
          args: ["worktree", "add"],
          cwd: project.storePath,
          exitCode: null,
          stderr:
            ownerUserId === null
              ? "An identified person must create a worktree on a selected branch."
              : "Choose either base or targetBranch, not both.",
        });
    }
    if (input.name !== null && input.start.kind === "base") {
      const existing = yield* worktreesRepo.byName(project.id, input.name);
      if (existing !== null) {
        if (input.start.targetBranch !== undefined)
          return yield* new GitError({
            args: ["worktree", "add"],
            cwd: project.storePath,
            exitCode: null,
            stderr: `Worktree "${input.name}" already exists. Choose another name.`,
          });
        yield* refuseBaseConflict(existing, input.start.base);
        yield* completeWorktreeCreation(project, existing);
        return existing;
      }
    }
    return yield* createWorktreeIn(project, input, ownerUserId);
  });

  /** A new conversation inside a worktree: session row + its start checkpoint. */
  const provisionSessionIn = Effect.fnUntraced(function* (
    project: Project,
    worktree: Worktree,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
    },
  ) {
    const session = yield* sessions.create({
      id: SessionId.make(crypto.randomUUID()),
      projectId: project.id,
      worktreeId: worktree.id,
      harness: input.harness,
      label: input.label,
      ownerUserId: input.ownerUserId,
      origin: input.origin ?? "mend",
      autoLand: input.autoLand ?? null,
      purpose: input.purpose ?? null,
      worktree: worktree.directory,
      branch: worktree.branch,
      baseSha: worktree.baseSha,
      // Legacy rows never recorded the human base name; the pinned sha is the honest stand-in.
      baseRef: worktree.baseRef ?? worktree.baseSha,
      contextSnapshotId: null,
    });
    yield* tryCheckpoint(session, "session-start", { sealantRunId: null, sequence: 0n });
    return session;
  });

  /**
   * A new conversation in a worktree, hot when the pool can serve it (ADR-0001): a standby
   * skeleton serves ANY worktree — new, joined, or one that already holds sessions — because
   * the pool mounts the project's worktrees root and the launch binds this one. Any failure
   * here falls back to the cold path; a claim must never cost a session.
   */
  const provisionInWorktree = Effect.fnUntraced(function* (
    project: Project,
    worktree: Worktree,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
    },
  ) {
    if (project.hotSessions > 0 && input.purpose !== "setup") {
      const claimed = yield* claimHotSession(project, worktree, input).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: hot claim failed — cold provision").pipe(
            Effect.annotateLogs({ projectId: project.id, error: String(error) }),
            Effect.as(null),
          ),
        ),
      );
      if (claimed !== null) return claimed;
      // Nothing of this owner's was ready. Their new session makes them a recent owner, so
      // the pool starts warming for them now instead of at the next heartbeat.
      const session = yield* provisionSessionIn(project, worktree, input);
      yield* requestHotReconcile(project.id);
      return session;
    }
    return yield* provisionSessionIn(project, worktree, input);
  });

  const provisionAs = Effect.fnUntraced(function* (input: ProvisionInput) {
    const project = yield* projects.byId(input.projectId);
    // The operator's layout is for a worktree this start makes (docs/adr/0016): an existing
    // one keeps its own, and asking for another is refused before anything is made.
    const requested = input.harnessLayout;
    const joined =
      requested === undefined || input.name === null
        ? null
        : yield* worktreesRepo.byName(project.id, input.name);
    if (requested !== undefined && joined !== null) {
      const current = (yield* harnessLayouts.worktreeLayout(joined.id)).layout ?? "shared";
      if (current !== requested) {
        return yield* new HarnessLayoutNotAppliedError({
          message: `worktree "${joined.name}" runs the ${current} layout; harnessLayout ${requested} applies only to a start that creates its worktree`,
        });
      }
    }
    // The place first: join by name (an existing name IS "a new conversation in that
    // worktree") or create it — git worktree, row, ordinal-0 checkpoint.
    const worktree = yield* ensureWorktreeIn(project, input, input.ownerUserId);
    if (requested !== undefined && joined === null) {
      // Noted before the write: a start interrupted once the write commits (its client gone)
      // must not leave the worktree requested in the store and unseen here until a restart.
      // Noted for a write that then fails only turns the store reads back on.
      layoutSteps.noteRecorded();
      yield* harnessLayouts.requestLayout(worktree.id, requested);
    }
    return yield* provisionInWorktree(project, worktree, input);
  });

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
          const turns = yield* conversations.listTurns(source.id);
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
            const page = yield* conversations.listItems(source.id, after, 512);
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
        if (operation.progress.kind === "awaitingNative" || operation.progress.kind === "complete")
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
            (yield* history.operation(membership.organization.id, input.actor, input.commandId)) ??
              operation,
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
              project.id,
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
          yield* sessions.setLaunchOptions(reserved.intent.childSessionId, {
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

  const attachRun = Effect.fn("SessionEngine.attachRun")(function* (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    workspaceId: SealantWorkspaceId,
  ) {
    const session = yield* sessions.byId(sessionId);
    const existing = yield* sessionRuns.bySealantRunId(sealantRunId);
    if (existing === null) {
      // A run of the session still open and still live refuses this one: the session keeps
      // the run it has, and the attach changes nothing. Said in the log, never raised.
      const recorded = yield* createSessionRun({
        sessionId,
        harness: session.harness,
        sealantRunId,
        sealantWorkspaceId: workspaceId,
        sealantSessionId: null,
      }).pipe(
        Effect.as(true),
        Effect.catchTag("SessionBusyError", (error) =>
          Effect.logWarning("session engine: attached run not recorded").pipe(
            Effect.annotateLogs({ sessionId, sealantRunId, message: error.message }),
            Effect.as(false),
          ),
        ),
      );
      if (!recorded) return;
    }
    yield* sessions.setSealantIds(sessionId, sealantRunId, workspaceId);
    yield* sessions.setStatus(sessionId, "running", [session.status]);
    yield* forkSupervision(sessionId, sealantRunId);
  });

  /** Every live person executor's homes against sealant's `GET`, once, at startup. */
  const reconcileLoginsAtStartup = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const workspaceIds = new Set(
        (yield* processes.listLive()).map((process) => process.sealantWorkspaceId),
      );
      for (const workspaceId of workspaceIds) {
        const creator = yield* sessions.executorSessionOf(workspaceId);
        if (creator === null || creator.ownerUserId === null) continue;
        const launch = yield* sessions.executorLaunchOf(creator.id);
        if (launch === null || launch.workspaceId !== workspaceId) continue;
        if ((yield* layoutSteps.layoutOfLaunch(launch.launchId)) !== "person") continue;
        const workspace = yield* owned(creator.id)(
          sealant.workspaceStatus(workspaceId).pipe(Effect.as<WorkspaceRef>({ id: workspaceId })),
        ).pipe(Effect.option);
        if (Option.isNone(workspace)) continue;
        const handle = workspace.value;
        yield* layoutSteps.reconcileLogins({
          workspace: handle,
          launchId: launch.launchId,
          launcher: creator.ownerUserId,
          live: peopleLiveIn(workspaceId),
          // A conversation home stays its live process's; one whose conversation runs
          // nothing here is released (docs/adr/0016, decision 6).
          conversationHome: (held) =>
            Effect.gen(function* () {
              const sessionId = held.home.slice(held.home.lastIndexOf("/") + 1);
              conversationSteps.noteHeld(workspaceId, sessionId);
              const running = (yield* processes.listLiveForWorkspace(workspaceId)).find(
                (process) => process.sessionId === sessionId && process.kind === "agent-protocol",
              );
              if (running !== undefined) {
                conversationSteps.started(workspaceId, sessionId, running.id);
                return;
              }
              yield* conversationSteps.release({
                workspace: Effect.succeed(handle),
                workspaceId,
                sessionId,
                processId: null,
              });
            }),
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: logins were not reconciled at startup").pipe(
          Effect.annotateLogs({ cause: Cause.pretty(cause) }),
        ),
      ),
    );
  return {
    withWorktreeGit,
    reconcileStaleRuns,
    reconcileLoginsAtStartup,
    forkSession,
    provision,
    ensureWorktreeIn,
    provisionInWorktree,
    attachRun,
    acceptStart,
  };
});

/** What SessionProvisioning offers the rest of the engine. */
export interface SessionProvisioningShape {
  readonly withWorktreeGit: WorktreeGitGate;
  readonly reconcileStaleRuns: () => Effect.Effect<void>;
  readonly reconcileLoginsAtStartup: () => Effect.Effect<void>;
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
  readonly provision: (
    input: ProvisionInput,
  ) => Effect.Effect<
    Session,
    | HarnessLayoutNotAppliedError
    | SessionRepositoryError
    | WorktreeNameTakenError
    | WorktreeStartUnsupportedError
    | HandoffReplayedError
    | WorktreeBaseConflictError
  >;
  readonly ensureWorktreeIn: (
    project: Project,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    ownerUserId: string | null,
  ) => Effect.Effect<
    Worktree,
    | SessionRepositoryError
    | WorktreeNameTakenError
    | WorktreeStartUnsupportedError
    | HandoffReplayedError
    | WorktreeBaseConflictError
  >;
  readonly provisionInWorktree: (
    project: Project,
    worktree: Worktree,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
    },
  ) => Effect.Effect<Session>;
  readonly attachRun: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly acceptStart: (cause: ServiceStartCause) => Effect.Effect<AcceptedStart>;
}

/**
 * A session's worktree and row: provisioning, forks and run attachment.
 */
export class SessionProvisioning extends Context.Service<
  SessionProvisioning,
  SessionProvisioningShape
>()("@mend/sessions/engine/SessionProvisioning") {
  static readonly make: Effect.Effect<
    SessionProvisioningShape,
    never,
    SessionProvisioningRequirementsNoDeps
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    SessionProvisioning,
    never,
    SessionProvisioningRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionProvisioning, never, SessionProvisioningRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionRunWrites.layer,
          WorktreeCreation.layer,
          Checkpoints.layer,
          ExecutorLayouts.layer,
          WorkspaceProvisioning.layer,
          SessionLaunches.layer,
          HotSessionClaims.layer,
          HotPoolReconciles.layer,
        ),
      ),
    );
}
