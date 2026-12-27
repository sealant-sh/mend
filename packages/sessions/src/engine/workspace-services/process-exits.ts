import {
  SessionsRepo,
  SessionLifecycleRepo,
  SessionExecutorsRepo,
  SessionProcessesRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationTerminalTurnsRepo,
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
  ProjectRepositories,
  type ProjectsRepo,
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
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId, type SessionProcessId } from "@mend/domain";
import { type SessionProcess, AGENT_PROCESS_KINDS } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  forkSealantBackground,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Context, Layer, Scope } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { processUserOf } from "../../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { workspaceMissing } from "../capture.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonHomeDeliveries } from "../provisioning/person-home-deliveries.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { notStoppedWords, refusalWordsIn, PTY_CLOSE_RETRY } from "../workspace-services.ts";
import { TerminalTurns } from "./terminal-turns.ts";

/** A process's end: its PTY closed, its row marked exited and what its person held released; and a launch held until earlier stops have settled. */
export interface ProcessExitsShape {
  /** Processes whose close the platform refused, still recorded live (`notStopped`). */
  readonly closeFailed: Map<SessionProcessId, string>;
  /** Record an observed end and clear any earlier refusal, including after a restart. */
  readonly markProcessExited: (
    processId: SessionProcessId,
    how: "exited" | "stopped",
    exitCode: number | null,
  ) => Effect.Effect<void>;
  /**
   * Close a process PTY; the daemon reaps its foreground process group. True once it is closed,
   * or the platform says it (or its workspace) is gone. The lookup and the close run as the
   * workspace's creator whoever asks (`WorkspaceCaller.observe`), so a person who lost access
   * still has their processes ended. A close that keeps failing is tried again, then answers
   * false and is logged: the caller never records such a process as stopped (mend#558 review,
   * P1-1), and the next stop tries again. Meanwhile the process holds the workspace (in use,
   * a capture hold, project removal waits), as a running one should. It cannot stick for
   * good: sealant settles a close on a stopped runtime, or of a session its daemon no longer has,
   * as done; only a runtime that is ready with a daemon it cannot reach keeps refusing.
   */
  readonly closeProcessPty: (
    workspaceId: SealantWorkspaceId,
    ptyId: string,
  ) => Effect.Effect<boolean>;
  /** A process a stop could not end stays live, and the session line says so. */
  /**
   * A process a stop could not end stays live, and the session line says so. While it is in
   * here, no settle-path cleanup records it ended either (`stopWorkspaceQuietly`).
   */
  readonly notStopped: (process: SessionProcess) => Effect.Effect<void>;
  /**
   * A process whose close failed earlier was closed after all: its words come off the line once
   * no other process of its kind in the session is still waiting (review 2 of mend#558, P3-1).
   */
  readonly stoppedAfterAll: (process: SessionProcess) => Effect.Effect<void>;
  /**
   * One launch at a time (`launch-gate.ts`), and the second half of a stop during a launch: a
   * stop that came after the launch's last look found no agent to end, and the launch started
   * one anyway. Stopped again as the launch ends, it finds the agent's row and ends it, so the
   * session ends on the stop. A launch the gate refuses leaves the one under way its mark.
   *
   * Without capture, a launch starts once the session's Stops have run their tails: a tail still
   * harvesting when a resume stops the old workspace would then settle the session and sweep the
   * workspace the resume had just created (CI, 2026-10-10: two stops of it). A Stop arriving
   * during the wait finds the launch under way and stands it down, as it does later. Capture
   * mode does not wait: its relaunch is planned durably while the Stop's drain saves, and waits
   * on that drain itself (`launchInternal`).
   *
   * Defined ahead of the boot pass and the reaper: both start agents under the gate.
   */
  readonly holdingLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** A process's end: its PTY closed, its row marked exited and what its person held released; and a launch held until earlier stops have settled. */
export class ProcessExits extends Context.Service<ProcessExits, ProcessExitsShape>()(
  "@mend/sessions/engine/workspace-services/ProcessExits",
) {
  static readonly make: Effect.Effect<
    ProcessExitsShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | WorkspaceCaller
    | SessionPrincipals
    | ExecutorIdentity
    | SessionGates
    | ExecutorLayouts
    | PersonDeliveries
    | PersonHomeDeliveries
    | TerminalTurns
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;

    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const processes = yield* SessionProcessesRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const linuxIdentities = yield* LinuxIdentitiesRepo;
    const sharedConversations = yield* SharedConversationsRepo;
    const { capture, owned } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { stopTailsSettled } = yield* SessionGates;
    const { layoutSteps, conversationSteps } = yield* ExecutorLayouts;
    const { peopleLiveIn } = yield* PersonDeliveries;
    const { scrubOpencodeAs } = yield* PersonHomeDeliveries;
    const { terminalTypedAt } = yield* TerminalTurns;

    /** Processes whose close the platform refused, still recorded live (`notStopped`). */
    const closeFailed = new Map<SessionProcessId, string>();

    /**
     * Close a process PTY; the daemon reaps its foreground process group. True once it is closed,
     * or the platform says it (or its workspace) is gone. The lookup and the close run as the
     * workspace's creator whoever asks (`WorkspaceCaller.observe`), so a person who lost access
     * still has their processes ended. A close that keeps failing is tried again, then answers
     * false and is logged: the caller never records such a process as stopped (mend#558 review,
     * P1-1), and the next stop tries again. Meanwhile the process holds the workspace (in use,
     * a capture hold, project removal waits), as a running one should. It cannot stick for
     * good: sealant settles a close on a stopped runtime, or of a session its daemon no longer has,
     * as done; only a runtime that is ready with a daemon it cannot reach keeps refusing.
     */
    const closeProcessPty = (
      workspaceId: SealantWorkspaceId,
      ptyId: string,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        // A 404 says "gone" only when the call was made as someone who could see it: the
        // recorded creator, or anyone outside capture mode, where a session's workspace is its
        // own. With no creator recorded it says nothing (review 2 of mend#558, P3-4).
        const goneMeansClosed =
          capture === null ||
          (yield* workspaceCaller.creatorOf(workspaceId).pipe(Effect.orDie)) !== null;
        return yield* closePty(workspaceId, ptyId, goneMeansClosed);
      });

    const closePty = (
      workspaceId: SealantWorkspaceId,
      ptyId: string,
      goneMeansClosed: boolean,
    ): Effect.Effect<boolean> =>
      sealantProcesses.closeSession(workspaceId, ptyId).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => goneMeansClosed && workspaceMissing(error),
          () => Effect.succeed(true),
        ),
        Effect.retry(PTY_CLOSE_RETRY),
        Effect.catch((error) =>
          Effect.logWarning("session engine: a process could not be stopped").pipe(
            Effect.annotateLogs({ workspaceId, ptyId, code: error.code, message: error.message }),
            Effect.as(false),
          ),
        ),
      );

    /** A process a stop could not end stays live, and the session line says so. */
    /**
     * A process a stop could not end stays live, and the session line says so. While it is in
     * here, no settle-path cleanup records it ended either (`stopWorkspaceQuietly`).
     */
    const notStopped = Effect.fnUntraced(function* (process: SessionProcess) {
      const words = closeFailed.get(process.id) ?? notStoppedWords(process);
      closeFailed.set(process.id, words);
      const session = yield* sessions
        .byId(process.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null) return;
      if ((session.summary ?? "").includes(words)) return;
      yield* sessionLifecycle.setSummary(
        process.sessionId,
        session.summary === null ? words : `${session.summary} · ${words}`,
      );
    });

    /**
     * A process whose close failed earlier was closed after all: its words come off the line once
     * no other process of its kind in the session is still waiting (review 2 of mend#558, P3-1).
     */
    const stoppedAfterAll = Effect.fnUntraced(function* (process: SessionProcess) {
      // Nothing was refused (the set is restored from the session line at boot): no read at all
      // on an ordinary end (review 4 of mend#558, P3-2).
      if (!closeFailed.delete(process.id)) return;
      const session = yield* sessions
        .byId(process.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const summary = session?.summary ?? null;
      // The words as the refusal wrote them, found by the process's id: a rename since changes
      // nothing.
      const words = refusalWordsIn(summary, process.id);
      if (summary === null || words === null) return;
      const rest =
        summary === words ? "" : summary.replace(` · ${words}`, "").replace(`${words} · `, "");
      yield* sessionLifecycle.setSummary(process.sessionId, rest === "" ? null : rest);
    });

    /**
     * A process ended: a person who holds a home in its executor and has nothing live there any
     * more has their logins released (docs/adr/0016, decision 5). Off the caller's path, and
     * with the flag off and nothing recorded, not even a read.
     */
    const releaseLoginsAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
      layoutSteps.personPossible()
        ? Effect.gen(function* () {
            const process = yield* processes.byId(processId);
            if (process === null || !layoutSteps.holdsReleasable(process.sealantWorkspaceId)) {
              return;
            }
            yield* layoutSteps.releaseIdle({
              workspaceId: process.sealantWorkspaceId,
              workspace: owned(process.sessionId)(
                sealantWorkspaces
                  .workspaceStatus(process.sealantWorkspaceId)
                  .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
              ),
              live: peopleLiveIn(process.sealantWorkspaceId),
              launcher: sessionExecutors.executorSessionOf(process.sealantWorkspaceId).pipe(
                Effect.orDie,
                Effect.map((creator) => creator?.ownerUserId ?? null),
              ),
            });
          }).pipe(forkSealantBackground(scope), Effect.asVoid)
        : Effect.void;

    /**
     * An opencode agent ended in a person executor: the in-app logins its person made inside it
     * are deleted from their own database, as them (docs/adr/0016, decision 8a). Off the
     * caller's path, and with the flag off and nothing recorded, not even a read.
     */
    const scrubOpencodeAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
      layoutSteps.personPossible()
        ? Effect.gen(function* () {
            const process = yield* processes.byId(processId);
            if (
              process === null ||
              process.harness !== "opencode" ||
              !AGENT_PROCESS_KINDS.has(process.kind)
            ) {
              return;
            }
            const session = yield* sessions
              .byId(process.sessionId)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
            if (session === null || session.ownerUserId === null) return;
            const launchId = yield* executorLaunchIdOf(session, process.sealantWorkspaceId);
            if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return;
            const [identity] = yield* linuxIdentities.identitiesOf([session.ownerUserId]);
            if (identity === undefined) return;
            const workspace = yield* owned(process.sessionId)(
              sealantWorkspaces
                .workspaceStatus(process.sealantWorkspaceId)
                .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
            );
            yield* scrubOpencodeAs(
              session.id,
              workspace,
              {
                person: identity,
                user: processUserOf(identity),
                sessionId: session.id,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, identity),
              },
              "after",
            );
          }).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
                Effect.annotateLogs({ processId, cause: Cause.pretty(cause) }),
              ),
            ),
            forkSealantBackground(scope),
            Effect.asVoid,
          )
        : Effect.void;

    /**
     * A conversation's process ended (docs/adr/0016, decision 6): the conversation is free for
     * its next start, and its conversation home's login is released, off the caller's path,
     * unless a newer start owns the home. With the flag off and nothing recorded, not a read.
     */
    const releaseConversationAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
      Effect.gen(function* () {
        const process = yield* processes.byId(processId);
        if (
          process === null ||
          (process.kind !== "agent-protocol" && process.kind !== "agent-pty") ||
          process.runsAs === null
        ) {
          return;
        }
        yield* sharedConversations.releaseConversation(process.sessionId, { processId });
        yield* conversationSteps
          .release({
            workspace: owned(process.sessionId)(
              sealantWorkspaces
                .workspaceStatus(process.sealantWorkspaceId)
                .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
            ),
            workspaceId: process.sealantWorkspaceId,
            sessionId: process.sessionId,
            processId,
          })
          .pipe(forkSealantBackground(scope), Effect.asVoid);
      });

    /** Record an observed end and clear any earlier refusal, including after a restart. */
    const markProcessExited = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      how: "exited" | "stopped",
      exitCode: number | null,
    ) {
      yield* processes.markExited(processId, how, exitCode);
      terminalTypedAt.delete(processId);
      yield* releaseConversationAfterExit(processId);
      yield* scrubOpencodeAfterExit(processId);
      yield* releaseLoginsAfterExit(processId);
      if (!closeFailed.has(processId)) return;
      const process = yield* processes.byId(processId);
      if (process !== null) yield* stoppedAfterAll(process);
    });

    /**
     * One launch at a time (`launch-gate.ts`), and the second half of a stop during a launch: a
     * stop that came after the launch's last look found no agent to end, and the launch started
     * one anyway. Stopped again as the launch ends, it finds the agent's row and ends it, so the
     * session ends on the stop. A launch the gate refuses leaves the one under way its mark.
     *
     * Without capture, a launch starts once the session's Stops have run their tails: a tail still
     * harvesting when a resume stops the old workspace would then settle the session and sweep the
     * workspace the resume had just created (CI, 2026-10-10: two stops of it). A Stop arriving
     * during the wait finds the launch under way and stands it down, as it does later. Capture
     * mode does not wait: its relaunch is planned durably while the Stop's drain saves, and waits
     * on that drain itself (`launchInternal`).
     *
     * Defined ahead of the boot pass and the reaper: both start agents under the gate.
     */
    const holdingLaunch =
      (sessionId: SessionId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        capture === null ? Effect.andThen(stopTailsSettled(sessionId), effect) : effect;

    return ProcessExits.of({
      closeFailed,
      markProcessExited,
      closeProcessPty,
      notStopped,
      stoppedAfterAll,
      holdingLaunch,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ProcessExits,
    never,
    | SealantPlatformServices
    | WorkspaceCaller
    | SessionPrincipals
    | ExecutorIdentity
    | SessionGates
    | ExecutorLayouts
    | PersonDeliveries
    | PersonHomeDeliveries
    | TerminalTurns
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ProcessExits,
    never,
    | SealantPlatformServices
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
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | OrganizationMembersRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          Layer.mergeAll(PersonDeliveries.layer, PersonHomeDeliveries.layer),
          PersonHomeDeliveries.layer,
          ExecutorIdentity.layer,
          SessionGates.layer,
          TerminalTurns.layer,
        ),
      ),
    ),
  );
}
