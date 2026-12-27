import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  whileAdmittedOrRefused,
  SessionsRepo,
  SessionListsRepo,
  ProjectRepositories,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  RemovalFencesRepo,
  ConversationTurnsRepo,
  SessionProcessesRepo,
  CheckpointsRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type SessionHistoryRepo,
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
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type EventPublisher,
  type MessageSettingsRepo,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type CheckpointId,
  type WorktreeId,
} from "@mend/domain";
import {
  type Worktree,
  type Session,
  WorktreeGitRefused,
  type WorktreeBranchAction,
  type WorktreeBranchResult,
  type WorktreeCommitRequest,
  type WorktreeCommitResult,
  type CheckpointRestore,
  type WorktreePullResult,
  type HistoryAdmissionRefusedError,
  WORKSPACE_REPO,
  checkpointAt,
  setOrdinalOf,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type WorkspaceRef,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  worktreePathOf,
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Schema, Context, Layer, type Scope } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  terminalAgentWorking,
  restoreCheckpointExec,
  restoreFailureWords,
  RestoreOutcome,
} from "../../checkpoint-restore.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { placedCheckouts } from "../../placed-checkouts.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceFileError } from "../../workspace-files.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import {
  type WorktreeGitExec,
  commitWorktree,
  type WorktreeCommitContext,
} from "../../worktree-commit.ts";
import { writeWorktreeFileOnHost } from "../../worktree-file-write.ts";
import { changeWorktreeBranch } from "../../worktree-git.ts";
import { pullWorktree } from "../../worktree-pull.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { withEnvArgv } from "../capture.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorkspaceWakes } from "../conversations/workspace-wakes.ts";
import { restoreRefused } from "../deliveries.ts";
import { type PersonExec } from "../executors.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { LaunchGating } from "../launches/gate.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type LaunchStepFailedError, type LaunchRefusedError } from "../refusals.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { ChangeCheckpoints } from "./change-checkpoints.ts";

/** A person's git actions on a session's worktree, run as its owner, and the files they write into it. */
export interface WorktreeGitActionsShape {
  /** A person's explicit branch action, against the one authoritative worktree. */
  readonly changeWorktreeBranch: (
    sessionId: SessionId,
    actor: string,
    action: WorktreeBranchAction,
  ) => Effect.Effect<WorktreeBranchResult, WorktreeGitRefused>;
  /** Commit locally as the change owner; generation runs only after admission and preview. */
  readonly commitWorktree: (
    sessionId: SessionId,
    actor: string,
    input: WorktreeCommitRequest,
    generate: (context: WorktreeCommitContext) => Effect.Effect<string, WorktreeGitRefused>,
  ) => Effect.Effect<WorktreeCommitResult, WorktreeGitRefused>;
  /**
   * Going back to a checkpoint (SLNT-1259): the worktree's files go back to how they were at
   * `checkpointId`. Mend saves the files as they are first, as a checkpoint of their own, and
   * refuses while any session in the worktree has an agent at work. Every session in the
   * worktree tells its agent on its next message. The change's owner only.
   */
  readonly restoreCheckpoint: (
    sessionId: SessionId,
    checkpointId: CheckpointId,
    actor: string,
  ) => Effect.Effect<CheckpointRestore, WorktreeGitRefused>;
  /** Fast-forward the owner's current branch from its configured upstream, without a turn. */
  readonly pullWorktree: (
    sessionId: SessionId,
    actor: string,
  ) => Effect.Effect<WorktreePullResult, WorktreeGitRefused>;
  readonly writeWorktreeFile: (
    sessionId: SessionId,
    relative: string,
    contents: string,
    sender: string,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | ProjectNotFoundError
    | WorkspaceFileError
    | SealantPlatformError
    | LaunchRefusedError
    | LaunchStepFailedError
    | HistoryAdmissionRefusedError
  >;
}

/** A person's git actions on a session's worktree, run as its owner, and the files they write into it. */
export class WorktreeGitActions extends Context.Service<
  WorktreeGitActions,
  WorktreeGitActionsShape
>()("@mend/sessions/engine/deliveries/WorktreeGitActions") {
  static readonly make: Effect.Effect<
    WorktreeGitActionsShape,
    never,
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | CheckpointsRepo
    | SessionRepository
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | Checkpoints
    | WorkspaceFiles
    | PersonDeliveries
    | LaunchGating
    | SessionProvisioning
    | WorkspaceWakes
    | ChangeCheckpoints
    | Scope.Scope
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationTurnsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const removalFences = yield* RemovalFencesRepo;
    const checkpoints = yield* CheckpointsRepo;
    const sessionRepo = yield* SessionRepository;
    const { capture, owned } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps, turnsBeingQueued, retirementRefusalFor } = yield* ExecutorLayouts;
    const { takeWorktreeSnapshot, refreshChangeHead, takeWorktreeCheckpoint } = yield* Checkpoints;

    const { workspaceForSupportingProcess, writeWorkspaceFiles } = yield* WorkspaceFiles;
    const { startAsPerson } = yield* PersonDeliveries;

    const { oneLaunch } = yield* LaunchGating;
    const { withWorktreeGit } = yield* SessionProvisioning;
    const { wakeWorkspace } = yield* WorkspaceWakes;
    const { flushCaptures } = yield* ChangeCheckpoints;

    /** Where a checkout is in its workspace: a directory of its own beside others, else the whole. */
    const checkoutPathOf = (worktreeId: WorktreeId) =>
      placedCheckouts(worktreesRepo, worktreeId).pipe(
        Effect.map(
          (checkouts) =>
            checkouts.find(({ worktree }) => worktree.id === worktreeId)?.path ?? WORKSPACE_REPO,
        ),
      );

    const writeWorktreeFile = Effect.fnUntraced(function* (
      sessionId: SessionId,
      relative: string,
      contents: string,
      sender: string,
    ) {
      const session = yield* sessions.byId(sessionId);
      if (capture === null) {
        const repository = yield* projectRepositories.firstOf(session.projectId);
        return yield* writeWorktreeFileOnHost(
          worktreePathOf(repository.storePath, session.worktree),
          relative,
          contents,
        );
      }
      const workspace = yield* workspaceForSupportingProcess(session).pipe(
        Effect.catchTag("SessionNotLiveError", () =>
          oneLaunch(sessionId)(wakeWorkspace(sessionId, { reason: "files", runsAs: sender })).pipe(
            Effect.flatMap(workspaceForSupportingProcess),
            Effect.mapError(
              (error) => new WorkspaceFileError({ path: relative, message: error.message }),
            ),
          ),
        ),
      );
      const checkout = yield* checkoutPathOf(session.worktreeId);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const home = yield* layoutSteps.homeForWrite({
            workspace,
            launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
            accountId: sender,
            sessionId: session.id,
            worktreeId: session.worktreeId,
          });
          const as: PersonExec | undefined =
            home === null
              ? undefined
              : {
                  person: home.identity,
                  user: home.user,
                  sessionId: session.id,
                  places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
                  tokenFile: home.tokenFile,
                };
          yield* writeWorkspaceFiles(
            session,
            workspace,
            [
              {
                path: `${checkout}/${relative}`,
                bytes: new TextEncoder().encode(contents),
                replaceWithin: checkout,
              },
            ],
            "workspace-files",
            as,
          );
        }),
      );
      if ((yield* flushCaptures(sessionId, "file write")) === "incomplete")
        return yield* new WorkspaceFileError({
          path: relative,
          message:
            "The file was written, but its capture has not reached Mend yet. Refresh the file shortly.",
        });
    });

    // One authority for person-scoped Git mutations. Callers supply only the actual Git operation.
    // `files` rewrites the worktree's files under every session in it (going back to a
    // checkpoint): refused while any of them has an agent at work, whatever its mode.
    const withOwnedWorktreeGit = <A>(
      sessionId: SessionId,
      actor: string,
      mutationScope: "checkout" | "branch" | "worktree" | "files",
      operate: (
        execute: WorktreeGitExec,
        worktree: Worktree,
        workspace: {
          readonly session: Session;
          readonly workspace: WorkspaceRef;
          /** Where the worktree's repository is checked out there. */
          readonly checkout: string;
        },
      ) => Effect.Effect<A, WorktreeGitRefused>,
    ): Effect.Effect<A, WorktreeGitRefused> =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        return yield* withWorktreeGit(
          session.worktreeId,
          whileAdmittedOrRefused(
            removalFences,
            sessionId,
            Effect.gen(function* () {
              const worktree = yield* worktreesRepo.byId(session.worktreeId);
              if (
                !worktree.changeOwnerProven ||
                worktree.changeOwnerUserId !== actor ||
                session.ownerUserId !== actor
              )
                return yield* new WorktreeGitRefused({
                  code: "forbidden",
                  message: "Only the change's owner runs Git actions on this worktree.",
                });
              const members = yield* sessionLists.listForWorktree(session.worktreeId);
              if (mutationScope === "checkout" || mutationScope === "files") {
                for (const member of members) {
                  if (
                    (turnsBeingQueued.get(member.id) ?? 0) > 0 ||
                    (yield* conversations.openTurns(member.id)).length > 0 ||
                    (mutationScope === "files" &&
                      terminalAgentWorking(yield* processes.listForSession(member.id)))
                  )
                    return yield* new WorktreeGitRefused({
                      code: "busy",
                      message:
                        mutationScope === "files"
                          ? "An agent in this worktree is working. Stop its turn or wait for it to end, then try again."
                          : "Wait for the running turn to finish, or stop the turn before switching branches.",
                    });
                }
              }
              if (mutationScope !== "worktree" && mutationScope !== "files" && members.length !== 1)
                return yield* new WorktreeGitRefused({
                  code: "busy",
                  message:
                    "This worktree has more than one conversation. Start a separate worktree to change its branch.",
                });
              // Reuse the ordinary shell's workspace, home, uid, groups and umask. A wake starts no agent turn.
              yield* oneLaunch(sessionId)(
                wakeWorkspace(sessionId, { reason: "git", runsAs: actor }),
              );
              const current = yield* sessions.byId(sessionId);
              const workspace = yield* workspaceForSupportingProcess(current);
              const retired = yield* retirementRefusalFor(
                SealantWorkspaceId.make(workspace.id),
                actor,
              );
              if (retired !== null)
                return yield* new WorktreeGitRefused({ code: "busy", message: retired });
              const person = yield* startAsPerson(
                current,
                workspace,
                Effect.succeed(actor),
                "shell",
              );
              const result = yield* operate(
                (argv) =>
                  sealantProcesses
                    .exec(
                      workspace.id,
                      withEnvArgv(person?.env ?? {}, argv),
                      person === null ? {} : { user: person.user },
                    )
                    .pipe(
                      Effect.mapError(
                        (error) =>
                          new WorktreeGitRefused({ code: "unavailable", message: error.message }),
                      ),
                    ),
                worktree,
                { session: current, workspace, checkout: yield* checkoutPathOf(worktree.id) },
              );
              yield* flushCaptures(sessionId, "Git action finished");
              return result;
            }),
          ),
        );
      }).pipe(
        owned(sessionId),
        withInteractiveSealant,
        // A rollback holding the worktree is a busy worktree; a removal's mark stays the refusal
        // every start answers alike.
        Effect.catchTags({
          HistoryAdmissionRefusedError: (refusal) =>
            Effect.fail(new WorktreeGitRefused({ code: "busy", message: refusal.message })),
          RemovalFencedError: (refusal) => Effect.die(refusal.cause),
        }),
        Effect.mapError((error) =>
          error._tag === "WorktreeGitRefused"
            ? error
            : new WorktreeGitRefused({
                code: "unavailable",
                message:
                  "message" in error && typeof error.message === "string"
                    ? error.message
                    : "The workspace is unavailable. Nothing more was started.",
              }),
        ),
      );

    const editWorktreeBranch: WorktreeGitActionsShape["changeWorktreeBranch"] = (
      sessionId,
      actor,
      action,
    ) =>
      withOwnedWorktreeGit(
        sessionId,
        actor,
        action.kind === "switch" || action.switchRef ? "checkout" : "branch",
        (execute, worktree, { checkout }) =>
          changeWorktreeBranch(checkout, action, execute).pipe(
            Effect.tap((result) =>
              result.branch === null
                ? Effect.void
                : worktreesRepo.setBranch(worktree.id, result.branch),
            ),
          ),
      );

    const commitWorktreeAsOwner: WorktreeGitActionsShape["commitWorktree"] = (
      sessionId,
      actor,
      input,
      generate,
    ) =>
      withOwnedWorktreeGit(sessionId, actor, "worktree", (execute, _worktree, { checkout }) =>
        commitWorktree(checkout, input, execute, generate),
      );

    const pullWorktreeAsOwner: WorktreeGitActionsShape["pullWorktree"] = (sessionId, actor) =>
      withOwnedWorktreeGit(sessionId, actor, "worktree", (execute, _worktree, { checkout }) =>
        pullWorktree(checkout, execute),
      );

    const restoreCheckpointAsOwner: WorktreeGitActionsShape["restoreCheckpoint"] = (
      sessionId,
      checkpointId,
      actor,
    ) =>
      withOwnedWorktreeGit(sessionId, actor, "files", (execute, worktree, live) =>
        Effect.gen(function* () {
          const target = yield* checkpoints.byId(checkpointId);
          if (target === null || target.worktreeId !== worktree.id)
            return yield* restoreRefused("That checkpoint isn't in this worktree.");
          const latestRun = yield* sessionRuns.latestForSession(sessionId);
          const cursor = {
            sealantRunId: latestRun?.sealantRunId ?? null,
            sequence: latestRun?.lastSeenSequence ?? 0n,
          };
          // The files as they are, saved before any is touched: going back to this undoes it.
          // Only from a disk Mend knows it has caught up with, or nothing changes.
          const saved = yield* takeWorktreeSnapshot(
            worktree,
            "restore-save",
            sessionId,
            cursor,
            true,
          ).pipe(
            Effect.map((taken) => taken.checkpoint),
            Effect.catchTag("CapturesBehindError", () =>
              Effect.fail(
                restoreRefused(
                  "Mend couldn't save the current files first, so nothing changed. Try again in a moment.",
                ),
              ),
            ),
            Effect.mapError((error) =>
              error._tag === "WorktreeGitRefused"
                ? error
                : restoreRefused(
                    "Mend couldn't save the current files first, so nothing changed. Try again in a moment.",
                  ),
            ),
          );
          // Every repository goes back to what it held at that moment (docs/adr/0032). All of
          // their files are here before any repository's are touched.
          const places = yield* placedCheckouts(worktreesRepo, worktree.id);
          const goingBack = yield* Effect.forEach(places, (place) =>
            Effect.gen(function* () {
              const held =
                place.worktree.id === worktree.id
                  ? target
                  : checkpointAt(
                      yield* checkpoints.listForWorktree(place.worktree.id),
                      setOrdinalOf(target),
                    );
              return held === null ? [] : [{ place, target: held }];
            }),
          ).pipe(Effect.map((found) => found.flat()));
          // Capture mode: Mend made the checkpoint on its side, so the workspace gets its objects.
          const packed = yield* Effect.forEach(goingBack, ({ place, target: held }) =>
            Effect.gen(function* () {
              if (capture === null || sessionRepo.packCheckpoint === undefined)
                return { place, target: held, pack: null };
              const pack = `/tmp/mend-restore-${crypto.randomUUID()}.pack`;
              const bytes = yield* sessionRepo
                .packCheckpoint({
                  projectId: worktree.projectId,
                  worktreeId: place.worktree.id,
                  captureId: yield* checkpoints.captureIdOf(held.id, place.worktree.id),
                  sha: held.sha,
                  have: place.worktree.baseSha,
                })
                .pipe(
                  Effect.mapError(() =>
                    restoreRefused(
                      "Mend couldn't read the checkpoint's files, so nothing changed. Your files are saved as checkpoint " +
                        `${saved.ordinal}.`,
                    ),
                  ),
                );
              if (bytes === null) return { place, target: held, pack: null };
              yield* writeWorkspaceFiles(live.session, live.workspace, [
                {
                  path: pack,
                  bytes,
                  absent: true,
                  within: { root: "/tmp", directoryMode: 0o700, fileMode: 0o644 },
                },
              ]).pipe(
                Effect.mapError(() =>
                  restoreRefused(
                    "Mend couldn't send the checkpoint's files to the workspace, so nothing changed.",
                  ),
                ),
              );
              return { place, target: held, pack };
            }),
          );
          yield* Effect.forEach(
            packed,
            ({ place, target: held, pack }) =>
              Effect.gen(function* () {
                const ran = yield* execute(
                  restoreCheckpointExec({ repository: place.path, commit: held.sha, pack }),
                );
                if (ran.exitCode !== 0) {
                  const words = restoreFailureWords(ran.stderr);
                  return yield* new WorktreeGitRefused({
                    code: "git",
                    message:
                      place.name === null
                        ? words
                        : `${place.name}: ${words} Your files from before are checkpoint ${saved.ordinal}.`,
                  });
                }
                yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RestoreOutcome))(
                  ran.stdout,
                ).pipe(
                  Effect.mapError(() =>
                    restoreRefused("The workspace didn't say whether the files went back."),
                  ),
                );
              }),
            { discard: true },
          ).pipe(
            Effect.ensuring(
              Effect.forEach(
                packed.flatMap(({ pack }) => (pack === null ? [] : [pack])),
                (pack) =>
                  sealantProcesses.exec(live.workspace.id, ["rm", "-f", pack]).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "session engine: exec failed; skipped",
                    }),
                  ),
                { discard: true },
              ),
            ),
          );
          const result = yield* takeWorktreeCheckpoint(worktree, "restore", sessionId, cursor).pipe(
            Effect.mapError(() =>
              restoreRefused(
                `The files went back, but Mend couldn't take a checkpoint after. Your files from before are checkpoint ${saved.ordinal}.`,
              ),
            ),
          );
          const members = yield* sessionLists.listForWorktree(worktree.id);
          const restore = yield* checkpoints.recordRestore({
            worktreeId: worktree.id,
            sessionId,
            actorId: actor,
            target,
            saved,
            result,
            notify: members.map((member) => member.id),
          });
          yield* refreshChangeHead(live.session).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: refresh change head failed; skipped",
            }),
          );
          yield* Effect.logInfo("session engine: worktree went back to a checkpoint").pipe(
            Effect.annotateLogs({
              sessionId,
              worktreeId: worktree.id,
              target: target.ordinal,
              saved: saved.ordinal,
              result: result.ordinal,
            }),
          );
          return restore;
        }),
      );

    return WorktreeGitActions.of({
      changeWorktreeBranch: editWorktreeBranch,
      commitWorktree: commitWorktreeAsOwner,
      restoreCheckpoint: restoreCheckpointAsOwner,
      pullWorktree: pullWorktreeAsOwner,
      writeWorktreeFile,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorktreeGitActions,
    never,
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | CheckpointsRepo
    | SessionRepository
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorLayouts
    | Checkpoints
    | WorkspaceFiles
    | PersonDeliveries
    | LaunchGating
    | SessionProvisioning
    | WorkspaceWakes
    | ChangeCheckpoints
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorktreeGitActions,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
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
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | MessageSettingsRepo
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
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
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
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
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          WorkspaceFiles.layer,
          PersonDeliveries.layer,
          LaunchGating.layer,
          WorkspaceWakes.layer,
          ExecutorLayouts.layer,
          ExecutorIdentity.layer,
          SessionProvisioning.layer,
          Checkpoints.layer,
          ChangeCheckpoints.layer,
        ),
      ),
    ),
  );
}
