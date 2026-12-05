import { nativeBootstrapArgv } from "@mend/agent-protocol";
import {
  whileAdmitted,
  SessionProcessesRepo,
  SessionsRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionRunsRepo,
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
} from "@mend/db";
import {
  SessionProcessId,
  SessionId,
  SealantWorkspaceId,
  SealantRunId,
  imageHasScreen,
} from "@mend/domain";
import {
  withPermissionDefaults,
  agentStartingWords,
  canSteerSession,
  AGENT_PROCESS_KINDS,
  type Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  withSealantRequestPriority,
  SealantClient,
  type SealantPlatformError,
  type PersonLayoutPlatform,
} from "@mend/sealant";
import {
  worktreePathOf,
  processStatePathOf,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Option, Cause, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import { withClaudeSessionId } from "../../claude-settings.ts";
import { withCodexLogin } from "../../codex-login.ts";
import { conversationArgv, isConversationHarness } from "../../conversation-home.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { layoutRefused, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { withCodexMemoryOff, withHarnessSetup, launchesCodex } from "../../harness-seeds.ts";
import type { HarnessStateIOError, HarnessStateCommandError } from "../../harness-state.ts";
import { PersonalMcp, mcpPersonOf } from "../../mend-mcp/personal.ts";
import { writeOpencodeLaunchSnapshot } from "../../opencode-state.ts";
import { personalPlaceOf, SHARED_PLACE } from "../../person-readers.ts";
import { ProtocolHost, protocolPipeOf } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { onScreenPath, screenEnvOf } from "../../screen/script.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import {
  workspaceScriptStaging,
  SESSION_SOCKET_MOUNT_PATH,
  SessionSocketHost,
} from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { TurnBoundaries } from "../conversation-state/turn-boundaries.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionNotLiveError } from "../errors.ts";
import { neverShared } from "../executors.ts";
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
import {
  WorkspaceRetiringError,
  LaunchRefusedError,
  ProtocolProcessError,
  type EngineRefusal,
} from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect, untilRecorded } from "../unrecorded.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import {
  type LaunchPlan,
  OPENCODE_SNAPSHOT_MISSING,
  type RetainedLaunch,
  asksInteractiveShell,
  interactiveShellArgv,
  launchModeOf,
  launchOpenOptions,
  protocolLoginOf,
  withHarnessBootstrap,
} from "./launch-plan.ts";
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
  >;
}

/** A launch into the workspace the session kept: its agent started there again without a new workspace. */
export class RetainedLaunches extends Context.Service<RetainedLaunches, RetainedLaunchesShape>()(
  "@mend/sessions/engine/launches/RetainedLaunches",
) {
  static readonly make: Effect.Effect<
    RetainedLaunchesShape,
    never,
    | LaunchSupervision
    | LaunchHooksLink
    | Scope.Scope
    | SealantClient
    | ProtocolHost
    | UserDotfilesRepo
    | SecretFilesRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | SessionPrincipals
    | SessionWords
    | SessionGates
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | ExecutorWiring
    | AgentMemoryReads
    | WorkspaceFiles
    | SecretFilesDelivery
    | ConversationCarries
    | SkillsDelivery
    | SessionRepositoryLinks
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | DotfilesBootstraps
    | LaunchSteps
    | PersonDeliveries
    | TurnBoundaries
    | ProcessExits
    | ProcessWatch
    | AgentEnds
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
  > = Effect.gen(function* () {
    const { launchRecords, screenBesideAgent } = yield* LaunchSupervision;
    const { protocolHooksFor, socketApiFor } = yield* LaunchHooksLink;
    const scope = yield* Effect.scope;
    const sealant = yield* SealantClient;
    const conversations = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const userDotfilesRepo = yield* UserDotfilesRepo;
    const secretFiles = yield* SecretFilesRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const socketHost = yield* SessionSocketHost;
    const projects = yield* ProjectsRepo;
    const removalFences = yield* RemovalFencesRepo;
    const history = yield* SessionHistoryRepo;
    const importedConversations = yield* ImportedConversationsRepo;
    const sessionRepositories = yield* SessionRepositoriesRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { capture, helperStagedIn } = yield* SessionPrincipals;
    const { noteLaunchWords, resourceEnvOf, clearStaleStartSummary, launchLoginOfWorkspace } =
      yield* SessionWords;
    const { stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { requireReplacementSender, layoutSteps, bindConversationProcess, retirementRefusalFor } =
      yield* ExecutorLayouts;
    const { settleRunsOfSettled, createSessionRun } = yield* SessionRunWrites;
    const { opencodeLaunchSnapshot } = yield* CapturedHomes;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { liveHomeOwnerOf } = yield* AgentMemoryReads;
    const {
      placeConvertedFiles,
      relocateHarnessHome,
      appendWorkspaceNote,
      workspaceForSupportingProcess,
    } = yield* WorkspaceFiles;
    const { evictReservedSecretFiles, deliverSecretFiles } = yield* SecretFilesDelivery;
    const { withholdCodexThreads } = yield* ConversationCarries;
    const { deliverPiProfile } = yield* SkillsDelivery;
    const { relinkRepositories } = yield* SessionRepositoryLinks;
    const {
      withClaudeSettings,
      conversationOf,
      undeliveredImportOf,
      startInConversation,
      prepareImportedConversation,
      claudePlanFileFor,
    } = yield* ConversationStarts;
    const { prepareNativeFork } = yield* NativeHistories;
    const { personalMcpFor } = yield* PersonalMcpDelivery;
    const { awaitBootstrap, watchBootstrap } = yield* DotfilesBootstraps;
    const { displayOfLaunch } = yield* LaunchSteps;
    const { startAsPerson } = yield* PersonDeliveries;
    const { forkSelectionFor } = yield* TurnBoundaries;
    const { closeProcessPty } = yield* ProcessExits;
    const { settleSession, endBrokenStart, watchProcess } = yield* ProcessWatch;
    const { finishIfRecorded } = yield* AgentEnds;

    const launchInRetainedWorkspace: typeof launchInRetainedWorkspaceBody = (sessionId, ...rest) =>
      whileAdmitted(removalFences, sessionId, launchInRetainedWorkspaceBody(sessionId, ...rest));

    /** Start the next coding-agent run without replacing a workspace retained by live leases. */
    const launchInRetainedWorkspaceBody = Effect.fn("SessionEngine.launchInRetainedWorkspace")(
      function* (sessionId: SessionId, plan: LaunchPlan, retained: RetainedLaunch = {}) {
        const {
          argv,
          nativeImport,
          launchCorrelationId,
          resumeId: providerSessionId,
          protocolStart,
          protocolAuthor,
        } = plan;
        const workspaceOverride = retained.workspace ?? null;
        const executorOwnerUserId = retained.executorOwnerUserId ?? null;
        const handOver = retained.handOver ?? null;
        const session = yield* sessions.byId(sessionId);
        if (plan.role === "agent")
          yield* requireReplacementSender(session, protocolAuthor ?? session.ownerUserId).pipe(
            Effect.mapError((error) => layoutRefused(error.message)),
          );

        // As at a cold launch: a run the session's settle left open takes its words first.
        yield* settleRunsOfSettled(sessionId);
        const project = yield* projects.byId(session.projectId);
        const worktree = worktreePathOf(project.storePath, session.worktree);
        const workspace =
          workspaceOverride ??
          (yield* workspaceForSupportingProcess(session).pipe(
            Effect.catchTag("SealantPlatformError", () =>
              Effect.fail(new SessionNotLiveError({ sessionId })),
            ),
          ));
        // Read before this launch writes the workspace onto the session's row: a session that
        // joined another person's executor keeps running there on that person's login.
        const workspaceLogin = yield* launchLoginOfWorkspace(
          session,
          SealantWorkspaceId.make(workspace.id),
        );
        const launchedWithLoginOf = protocolStart === null ? null : workspaceLogin;
        if (nativeImport !== null) {
          yield* placeConvertedFiles(
            session,
            workspace,
            worktree,
            nativeImport.files,
            ".mend-native-import-retained",
          );
        }
        yield* socketHost
          .start(sessionId, socketApiFor(sessionId))
          .pipe(withSealantRequestPriority("normal"))
          .pipe(Effect.ignore({ log: "Warn", message: "session engine: start failed; skipped" }));
        if (capture !== null && !helperStagedIn.has(workspace.id)) {
          const executorLayout = yield* layoutSteps.layoutOfLaunch(
            yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
          );
          yield* sealant
            .exec(workspace.id, [
              "sh",
              "-c",
              workspaceScriptStaging(SESSION_SOCKET_MOUNT_PATH, {
                gitCredentialHelper: executorLayout === "person",
              }),
            ])
            .pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.sync(() => helperStagedIn.add(workspace.id))
                  : Effect.logWarning(
                      "session engine: the mend helper was not restaged in the executor",
                    ).pipe(Effect.annotateLogs({ sessionId, stderr: result.stderr })),
              ),
              Effect.catch((error) =>
                Effect.logWarning(
                  "session engine: the mend helper was not restaged in the executor",
                ).pipe(Effect.annotateLogs({ sessionId, message: error.message })),
              ),
            );
        }
        const interactiveShell = asksInteractiveShell(argv);
        // Per-person harness homes (docs/adr/0016): in a person-layout executor the session's
        // owner runs as their own user, made there at their first process (a join's one more
        // exec, and the worktree repair beside it, never awaited), and their own deliveries go
        // into their own home beside their logins (Delivery 15). Null in a shared executor,
        // which asks nothing more than before.
        //
        // Shared steering (decision 6): a conversation's process runs as the person whose turn
        // it runs. A hand-over names them; a start that opens with a steerer's turn while control
        // is shared starts as them, so their turn needs no hand-over of its own.
        const sender =
          handOver?.sender ??
          (protocolStart !== null &&
          protocolAuthor !== null &&
          canSteerSession(session, protocolAuthor) &&
          isConversationHarness(session.harness)
            ? protocolAuthor
            : session.ownerUserId);
        const settleUnlessHandedOver = (words: string) =>
          handOver === null ? settleSession(sessionId, "failed", words) : Effect.void;
        /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
        const settleFailedUnlessInterrupted = (cause: Cause.Cause<unknown>, words: string) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: settle session failed; skipped",
                }),
              );
        // An executor marked to retire takes nobody but its launcher, and nobody while it is
        // being replaced (docs/adr/0016, decision 14).
        const retired = yield* retirementRefusalFor(SealantWorkspaceId.make(workspace.id), sender);
        if (retired !== null) {
          yield* settleUnlessHandedOver(retired);
          return yield* new WorkspaceRetiringError({ message: retired });
        }
        const personStart = yield* startAsPerson(
          session,
          workspace,
          Effect.succeed(sender),
          interactiveShell ? "shell" : session.harness,
          // A hand-over needs only the sender's user, home and logins: in the conversation
          // home nothing personal of theirs is read, and what their tools read (their secret
          // files, their dotfiles) arrived at their first process here (Performance).
          {
            agent: handOver === null,
            resumeId: interactiveShell ? null : providerSessionId,
            conversation: handOver !== null,
          },
        ).pipe(
          onFailureOrDefect((cause) => {
            const error = Option.getOrUndefined(Cause.findErrorOption(cause));
            return settleUnlessHandedOver(
              // A start refused before anything ran (a login not connected, a launch Mend
              // cannot name) is no failed resume: the session never ran here.
              error !== undefined &&
                error._tag === "LaunchRefusedError" &&
                (error.reason === "person-login" || error.reason === "harness-layout")
                ? `launch refused · ${error.message}`
                : error !== undefined &&
                    error._tag === "LaunchStepFailedError" &&
                    error.reason === "pi-profile-not-delivered"
                  ? `launch failed: ${error.message}`
                  : `resume failed: ${failureWords(cause)}`,
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle unless handed over failed; skipped",
              }),
            );
          }),
        );
        const startAs = personStart;
        // In a person executor the person's own secret files were written above, as them.
        let withheldSecretFiles: ReadonlyArray<string> = [];
        let executorOwner: string | null = null;
        if (personStart === null) {
          // A secret file delivered at a path reserved since goes before its directory is
          // captured, or the resume stops here: relocating anyway could save it.
          yield* evictReservedSecretFiles(session, workspace).pipe(
            onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
          );
          const relocation = relocateHarnessHome(session, workspace);
          if (capture === null) {
            yield* relocation.pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: harness-home relocation failed").pipe(
                  Effect.annotateLogs({ sessionId, error: String(error) }),
                ),
              ),
            );
          } else {
            // A retained executor may predate this layout. Re-run the idempotent relocation
            // before every join or resume rather than start another process with an ephemeral
            // HOME.
            yield* relocation.pipe(
              onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
            );
          }
          // The owner's secret files again (docs/adr/0010): a retained executor may predate a
          // file the owner added or replaced since its launch, and this run reads the home as
          // it is now. Only into a home that is the owner's (decision 3): whose it is is decided
          // from the executor, never from how the launch reached it. A join names the lease
          // holder's owner; any other retained run (resume, follow-up, shell resume, mode
          // switch) reads whose launch made the executor (`launchLoginOfWorkspace`), because a
          // session that once joined another person's executor keeps that executor on its row.
          // Delivering there would put the owner's files where the holder's agent reads them,
          // replace the holder's own at the same path, and remove the holder's files as stale.
          // Unknown reads as another person's: nothing is written, and the session line says
          // so.
          executorOwner = workspaceOverride === null ? workspaceLogin : executorOwnerUserId;
          const homeIsOwners =
            session.ownerUserId !== null && executorOwner === session.ownerUserId;
          withheldSecretFiles =
            homeIsOwners || session.ownerUserId === null
              ? []
              : (yield* secretFiles.list(session.ownerUserId)).map((file) => file.path);
          if (homeIsOwners) {
            yield* deliverSecretFiles(session, workspace).pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: secret files were not written").pipe(
                  Effect.annotateLogs({ sessionId, message: error.message }),
                ),
              ),
            );
          } else if (session.ownerUserId !== null) {
            yield* Effect.logInfo(
              executorOwner === null
                ? "session engine: secret files not written · Mend cannot say whose the executor is"
                : "session engine: secret files not written · the executor is another person's",
            ).pipe(Effect.annotateLogs({ sessionId, withheld: withheldSecretFiles.length }));
          }
        }
        // A retained workspace may hold a repository whose add this server did not see end
        // (docs/adr/0011): settle it from what the workspace holds, as a fresh launch would.
        // Never the launch's to fail on.
        yield* relinkRepositories(session, workspace).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("session engine: repositories were not relinked").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                ),
          ),
        );
        // With no pi live here, a pi launch runs on its owner's freshly delivered profile, on
        // none, or not at all, as a fresh launch does (`deliverPiProfile`): the harness home may
        // hold whoever's pi ran here last. With a pi live here, whoever's it is, the launch runs
        // on the profile already there; pi reads one profile per harness home, and per-person
        // homes (docs/adr/0016) are what give each person their own (`deliverToPerson`).
        if (personStart === null && session.harness === "pi" && !interactiveShell) {
          const piLive = (yield* processes.listLiveForWorkspace(
            SealantWorkspaceId.make(workspace.id),
          )).some((process) => process.harness === "pi" && AGENT_PROCESS_KINDS.has(process.kind));
          if (!piLive) {
            // A home that shares one set of logins gets the person's servers only when it is
            // theirs (docs/adr/0024).
            const mcpOf =
              executorOwner !== null && executorOwner === session.ownerUserId
                ? executorOwner
                : null;
            yield* deliverPiProfile(session, project, workspace, mcpOf).pipe(
              onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "launch failed")),
            );
          }
        }
        const shapedArgv = interactiveShell ? interactiveShellArgv(session.workspaceImage) : argv;
        // A Codex in a home that is not the launcher's (a join) touches no thread's memory mode:
        // the home owner's selection stands. It starts with its memory off and makes no thread
        // anyone's Codex will summarise. In a person executor every home is its person's own.
        // Decided on what runs, not the harness's name: a `mend run -- codex` is a Codex too.
        const ownHome =
          personStart !== null ||
          capture === null ||
          !launchesCodex(shapedArgv) ||
          (session.ownerUserId !== null &&
            (yield* liveHomeOwnerOf(session, SealantWorkspaceId.make(workspace.id))) ===
              session.ownerUserId);
        const codexMemoryOn =
          personStart !== null ||
          (ownHome && (yield* withholdCodexThreads(session, workspace, shapedArgv, [])));
        const claudePin =
          protocolStart === null
            ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
            : { argv: shapedArgv, providerSessionId: null };
        const memoryShapedArgv = withCodexLogin(
          yield* withClaudeSettings(
            session,
            codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: !ownHome }),
            personStart === null ? null : sender,
            protocolStart === null,
            personStart?.logins.claude,
          ),
          personStart?.logins.codex,
        );
        // opencode's conversations as they stand before it starts: what it starts afterwards is its
        // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
        const opencodeAtLaunch =
          session.harness === "opencode" && !interactiveShell && protocolStart === null
            ? yield* opencodeLaunchSnapshot(
                session,
                project.storePath,
                workspace,
                personStart !== null && session.ownerUserId !== null
                  ? personalPlaceOf(session.ownerUserId)
                  : SHARED_PLACE,
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("session engine: opencode launch snapshot not read").pipe(
                    Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                    Effect.as(null),
                  ),
                ),
              )
            : null;
        const personRunsAs = personStart === null ? null : (sender ?? session.ownerUserId);
        const personal =
          interactiveShell || plan.role !== "agent"
            ? { mcp: PersonalMcp.none("not an agent"), words: null }
            : yield* personalMcpFor({
                session,
                workspace,
                harness: session.harness,
                person: mcpPersonOf({
                  runsAs: personRunsAs,
                  holder: executorOwner,
                  sessionOwner: session.ownerUserId,
                  onceShared: !neverShared(session),
                  terminal: protocolStart === null,
                }),
                as:
                  personStart === null || personRunsAs === null
                    ? null
                    : { accountId: personRunsAs, user: personStart.user },
              });
        const launchedArgv =
          protocolStart === null
            ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
                captured: capture !== null,
                person: personStart !== null,
                mcp: personal.mcp,
              })
            : withHarnessSetup(session.harness, memoryShapedArgv, {
                captured: capture !== null,
                person: personStart !== null,
                mcp: personal.mcp,
              });
        // A person's `install.sh` at their first process here: their agent starts beside it,
        // unless they turned on "Start my agents after install.sh" (docs/adr/0016, decision 11).
        const bootstrapWaited = yield* awaitBootstrap(
          personStart?.delivered?.bootstrap ?? null,
          session.ownerUserId === null
            ? Effect.succeed(false)
            : userDotfilesRepo.startAgentsAfterInstall(session.ownerUserId),
        );
        // A once-shared conversation's agent starts in its conversation home, as its sender,
        // in the neutral context (docs/adr/0016, decision 6).
        // A terminal agent of a once-shared session (a takeover) continues it there too, under
        // the same one-live-process take (review of mend#572, P2-3).
        const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
        const executorLaunch =
          (personStart === null && replacement === null) ||
          interactiveShell ||
          !isConversationHarness(session.harness)
            ? null
            : yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id));
        const conversation =
          executorLaunch === null
            ? null
            : yield* conversationOf(session, executorLaunch, protocolStart === null);
        // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
        const pendingImport = interactiveShell ? null : yield* undeliveredImportOf(session);
        const inConversation =
          conversation === null || executorLaunch === null || sender === null
            ? null
            : yield* startInConversation({
                session,
                workspace,
                launchId: executorLaunch,
                conversation,
                sender,
                personEnv: personStart?.env ?? {},
                providerSessionId: pendingImport !== null ? null : providerSessionId,
                model: protocolStart?.model ?? null,
                stop: handOver?.stop ?? null,
                replacing: handOver?.replacing ?? null,
                ...(handOver?.beforeStop === undefined ? {} : { beforeStop: handOver.beforeStop }),
              }).pipe(
                onFailureOrDefect((cause) => {
                  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                  return settleUnlessHandedOver(
                    error instanceof LaunchRefusedError && error.reason === "person-login"
                      ? `launch refused · ${error.message}`
                      : `resume failed: ${failureWords(cause)}`,
                  ).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "session engine: settle unless handed over failed; skipped",
                    }),
                  );
                }),
              );
        const releaseRetainedTake = Effect.suspend(() =>
          inConversation === null || inConversation.fence === null
            ? Effect.void
            : harnessLayouts.releaseConversation(sessionId, { fence: inConversation.fence }),
        );
        // A hand-over outside a conversation home (none should reach here): the old process
        // still stops before the next one starts, never beside it.
        if (handOver !== null && inConversation === null) yield* handOver.stop;
        const homeArgv =
          conversation === null || inConversation === null
            ? launchedArgv
            : conversationArgv({
                harness: conversation.harness,
                argv:
                  protocolStart === null
                    ? withPermissionDefaults(session.harness, claudePin.argv)
                    : shapedArgv,
                resumePath: inConversation.resumePath,
                terminal: protocolStart === null,
                login: inConversation.login,
                mcp: personal.mcp,
              });
        const nativeBootstrap = yield* prepareNativeFork(
          session,
          workspace,
          protocolStart !== null,
          conversation?.owner ?? null,
          inConversation?.resumePath ?? null,
        ).pipe(Effect.onError(() => releaseRetainedTake));
        const importedDelivery =
          nativeBootstrap === undefined && pendingImport !== null
            ? yield* prepareImportedConversation(
                session,
                workspace,
                protocolStart !== null,
                conversation?.owner ?? null,
              ).pipe(Effect.onError(() => releaseRetainedTake))
            : undefined;
        const startedArgv =
          nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
        const resourceEnv = yield* resourceEnvOf(session, workspace, sender, true);
        if (!interactiveShell) {
          // A retained executor already has its mounts. Read its launch record, never provision
          // the project's current settings again; a joined session has no mount record of its own.
          yield* Effect.gen(function* () {
            const holder = yield* sessionExecutors.executorSessionOf(
              SealantWorkspaceId.make(workspace.id),
            );
            const mounted = holder ?? session;
            const repositorySessions =
              holder === null || holder.id === sessionId ? [sessionId] : [holder.id, sessionId];
            const repositories = (yield* Effect.forEach(repositorySessions, (id) =>
              sessionRepositories.listForSession(id),
            )).flat();
            yield* appendWorkspaceNote(
              workspace,
              project,
              worktree,
              mounted.referenceMounts,
              mounted.extraMounts,
              repositories,
              session.worktreeId,
              startAs === null
                ? null
                : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
              startAs !== null &&
                imageHasScreen(
                  (yield* sessionExecutors.executorSessionOf(SealantWorkspaceId.make(workspace.id)))
                    ?.workspaceImage ?? session.workspaceImage,
                ),
              session.purpose,
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("session engine: the workspace note was not written").pipe(
                    Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                  ),
            ),
          );
        }
        const records = launchRecords[plan.role];
        const processId = SessionProcessId.make(crypto.randomUUID());
        const workspaceId = SealantWorkspaceId.make(workspace.id);
        // The screen runs as the session's owner: a steerer's process cannot open its cookie.
        const onScreen =
          startAs === null || sender !== session.ownerUserId
            ? null
            : yield* displayOfLaunch(
                sessionId,
                workspaceId,
                (yield* sessionExecutors.executorSessionOf(workspaceId))?.workspaceImage ??
                  session.workspaceImage,
                startAs.user,
              );
        const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
          Effect.andThen(
            sealant.openSession(
              workspace.id,
              onScreen === null ? startedArgv : onScreenPath(startedArgv),
              launchOpenOptions({
                pipe: protocolStart !== null,
                person:
                  startAs === null
                    ? null
                    : { user: startAs.user, env: inConversation?.env ?? startAs.env },
                resources: resourceEnv,
                env: {
                  ...records.processEnv(processId),
                  ...(startAs === null ? inConversation?.env : {}),
                  ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
                },
              }),
            ),
          ),
          Effect.onError(() => releaseRetainedTake),
          onFailureOrDefect((cause) =>
            settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle unless handed over failed; skipped",
              }),
            ),
          ),
        );
        const sealantRunId = SealantRunId.make(pty.runId);
        const claudeSessionFlag = startedArgv.indexOf("--session-id");
        const protocolProviderSessionId =
          protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
            ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
            : null;
        // The PTY just opened in the retained workspace is this launch's until its process row
        // names it: any end before that — a refusal, a write that died, a shutdown — closes it.
        // The workspace stays with what holds it.
        const agentProcess = yield* untilRecorded(
          () =>
            closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
              Effect.ignore({
                log: "Debug",
                message: "session engine: close process pty failed; skipped",
              }),
            ),
          (unrecorded) =>
            Effect.gen(function* () {
              if (records.recordsRun) {
                const previousRun = yield* sessionRuns.latestForSession(sessionId);
                // Refused in words only over a run of the session still live.
                yield* createSessionRun({
                  sessionId,
                  harness: session.harness,
                  sealantRunId,
                  sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                  sealantSessionId: pty.id,
                  ...(previousRun === null
                    ? {}
                    : {
                        environmentRevision: previousRun.environmentRevision,
                        environmentVariableNames: previousRun.environmentVariableNames,
                        secretRevision: previousRun.secretRevision,
                        secretNames: previousRun.secretNames,
                      }),
                });
              }
              yield* sessionLaunchRecords.setSealantIds(
                sessionId,
                records.recordsRun ? sealantRunId : null,
                SealantWorkspaceId.make(workspace.id),
              );
              yield* sessionLaunchRecords.setSealantSessionId(sessionId, pty.id);
              return yield* unrecorded.record(
                processes.create(
                  records.process({
                    id: processId,
                    sessionId,
                    sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                    sealantSessionId: pty.id,
                    sealantRunId,
                    launchCorrelationId,
                    kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                    harness: interactiveShell ? "shell" : session.harness,
                    providerSessionId: interactiveShell
                      ? null
                      : (nativeImport?.providerSessionId ??
                        protocolProviderSessionId ??
                        providerSessionId ??
                        claudePin.providerSessionId),
                    protocolOptions:
                      protocolStart === null
                        ? null
                        : {
                            model: protocolStart.model ?? null,
                            effort: protocolStart.effort ?? null,
                            permissionMode: protocolStart.permissionMode ?? "bypass",
                          },
                    label: session.harness,
                    argv: shapedArgv,
                    // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                    runsAs: inConversation?.runsAs ?? (personStart === null ? null : sender),
                  }),
                ),
              );
            }),
          // The take goes back with the start that failed, not 2 minutes later (review 2, P3-2).
        ).pipe(Effect.onError(() => releaseRetainedTake));
        // The session runs this way from here on (SLNT-1235): its agent has started.
        const startedMode = launchModeOf(plan);
        if (startedMode !== null) yield* sessionLaunchRecords.setMode(sessionId, startedMode);
        if (inConversation !== null && inConversation.fence !== null) {
          yield* bindConversationProcess(agentProcess, inConversation.fence).pipe(
            onFailureOrDefect((cause) =>
              endBrokenStart(
                agentProcess,
                pty.id,
                // Refused: another start took this conversation. A bind that died is a failed
                // resume.
                Option.isSome(Cause.findErrorOption(cause))
                  ? {
                      how: "stopped",
                      exitCode: null,
                      outcome: "stopped",
                      summary: "another start took this conversation",
                    }
                  : {
                      how: "exited",
                      exitCode: null,
                      outcome: "failed",
                      summary: `resume failed: ${failureWords(cause)}`,
                    },
                () => Effect.void,
              ).pipe(
                // A hand-over's own failure is its waiting turn's, never the session's (review of
                // mend#572, P3-5). An agent its close did not end still runs: its watcher settles
                // the session when it ends.
                Effect.flatMap((ended) =>
                  ended
                    ? settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`)
                    : Effect.void,
                ),
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: end broken start failed; skipped",
                }),
              ),
            ),
          );
        }
        if (opencodeAtLaunch !== null) {
          yield* writeOpencodeLaunchSnapshot(
            processStatePathOf(project.storePath, sessionId, agentProcess.id),
            opencodeAtLaunch,
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
                Effect.annotateLogs({ sessionId, error: String(error) }),
              ),
            ),
          );
        }
        if (protocolStart !== null) {
          yield* protocolHost
            .attach({
              process: agentProcess,
              pipe: protocolPipeOf(sealant, agentProcess.sealantWorkspaceId, pty.id),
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
                      conversations.cancelOpenForProcess(agentProcess.id),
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
            yield* protocolHost
              .submitTurn(
                sessionId,
                openingInput,
                protocolAuthor,
                null,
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
    | LaunchSupervision
    | LaunchHooksLink
    | SealantClient
    | ProtocolHost
    | UserDotfilesRepo
    | SecretFilesRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | SessionPrincipals
    | SessionWords
    | SessionGates
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | ExecutorWiring
    | AgentMemoryReads
    | WorkspaceFiles
    | SecretFilesDelivery
    | ConversationCarries
    | SkillsDelivery
    | SessionRepositoryLinks
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | DotfilesBootstraps
    | LaunchSteps
    | PersonDeliveries
    | TurnBoundaries
    | ProcessExits
    | ProcessWatch
    | AgentEnds
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RetainedLaunches,
    never,
    | SealantClient
    | ProtocolHost
    | UserDotfilesRepo
    | SecretFilesRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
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
    | SessionProcessObservationsRepo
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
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
