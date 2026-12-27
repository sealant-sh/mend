import {
  SessionProcessesRepo,
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SecretFilesRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
} from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  canSteerSession,
  AGENT_PROCESS_KINDS,
  type ComputeNodeRuntime,
  personalNodeTurnRefusal,
  type Session,
  type ProjectRepository,
} from "@mend/domain/workbench";
import type { HistoryAdmissionRefusedError, Project } from "@mend/domain/workbench";
import {
  withSealantRequestPriority,
  type SealantPlatformError,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type { WorkspaceRef } from "@mend/sealant";
import { worktreePathOf } from "@mend/store";
import { Effect, Option, Cause, Context, Layer } from "effect";

import { isConversationHarness } from "../../conversation-home.ts";
import { layoutRefused } from "../../harness-layout-steps.ts";
import type { HarnessStateIOError, HarnessStateCommandError } from "../../harness-state.ts";
import {
  workspaceScriptStaging,
  SESSION_SOCKET_MOUNT_PATH,
  SessionSocketHost,
} from "../../session-socket.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionNotLiveError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import type { PersonDeliveriesShape } from "../provisioning/person-delivery.ts";
import { SecretFilesDelivery } from "../provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { SkillsDelivery } from "../provisioning/skills-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { LaunchRefusedError, WorkspaceRetiringError, type EngineRefusal } from "../refusals.ts";
import { SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import { type LaunchPlan, type RetainedLaunch, asksInteractiveShell } from "./launch-plan.ts";

/** What a retained launch can fail with, at any of its phases. */
export type RetainedLaunchError =
  | SessionNotFoundError
  | SessionNotLiveError
  | SealantPlatformError
  | EngineRefusal
  | ProjectNotFoundError
  | HarnessStateIOError
  | HarnessStateCommandError
  | HistoryAdmissionRefusedError;

/** The user a process starts as in a person-layout executor; null in a shared one (`startAsPerson`). */
export type PersonStart = Effect.Success<ReturnType<PersonDeliveriesShape["startAsPerson"]>>;

/** The executor a retained launch runs its next process in, made ready for that process. */
export interface PreparedRetainedExecutor {
  readonly session: Session;
  readonly project: Project;
  /** The project's repository the worktree is a checkout of. */
  readonly repository: ProjectRepository;
  /** The session's worktree in the project's store. */
  readonly worktree: string;
  readonly workspace: WorkspaceRef;
  /** Whose login the executor's launch ran on, for a protocol start; null for a terminal one. */
  readonly launchedWithLoginOf: string | null;
  /** The launch asks for the image's login shell, not the session's harness. */
  readonly interactiveShell: boolean;
  /** The person whose turn the process runs (decision 6): a hand-over's sender, a steerer, or the owner. */
  readonly sender: string | null;
  readonly personStart: PersonStart;
  /** The owner's secret files not written, because the executor's home is not theirs. */
  readonly withheldSecretFiles: ReadonlyArray<string>;
  /** Whose launch made the executor: unknown reads as another person's (decision 3). */
  readonly executorOwner: string | null;
  /** Paired compute node identity of the retained/joined executor, or null when running on server. */
  readonly executorNode: {
    readonly nodeId: string;
    readonly nodeName: string | null;
    readonly runtime: ComputeNodeRuntime | null;
  } | null;
}

/**
 * How a retained launch settles its session: failed after a step's failure, unless a hand-over
 * runs it (its own failure is its waiting turn's), and never for an interruption.
 */
export const retainedSettles = (
  settleSession: ProcessWatch["Service"]["settleSession"],
  sessionId: SessionId,
  handOver: RetainedLaunch["handOver"] | null,
) => ({
  settleUnlessHandedOver: (words: string) =>
    handOver === null ? settleSession(sessionId, "failed", words) : Effect.void,
  /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
  settleFailedUnlessInterrupted: (cause: Cause.Cause<unknown>, words: string) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: settle session failed; skipped",
          }),
        ),
});

/** A retained executor made ready for a launch's next process: its socket, helper, person and files. */
export interface RetainedExecutorPreparationsShape {
  /**
   * The workspace the session kept, readied for the process this launch starts: the session's
   * socket and helper, the person it runs as and their deliveries, the owner's secret files
   * where the home is theirs, repositories relinked, and a pi profile where no pi runs.
   */
  readonly prepare: (
    sessionId: SessionId,
    plan: LaunchPlan,
    retained: RetainedLaunch,
  ) => Effect.Effect<PreparedRetainedExecutor, RetainedLaunchError>;
}

export class RetainedExecutorPreparations extends Context.Service<
  RetainedExecutorPreparations,
  RetainedExecutorPreparationsShape
>()("@mend/sessions/engine/launches/RetainedExecutorPreparations") {
  static readonly make: Effect.Effect<
    RetainedExecutorPreparationsShape,
    never,
    | LaunchHooksLink
    | SealantPlatformServices
    | SessionsRepo
    | SecretFilesRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | ProjectRepositories
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | SessionRepositoryLinks
    | PersonDeliveries
    | ProcessWatch
  > = Effect.gen(function* () {
    const { socketApiFor } = yield* LaunchHooksLink;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionsRepo;
    const secretFiles = yield* SecretFilesRepo;
    const processes = yield* SessionProcessesRepo;
    const socketHost = yield* SessionSocketHost;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture, helperStagedIn } = yield* SessionPrincipals;
    const { launchLoginOfWorkspace } = yield* SessionWords;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { requireReplacementSender, layoutSteps, retirementRefusalFor } = yield* ExecutorLayouts;
    const { settleRunsOfSettled } = yield* SessionRunWrites;
    const { placeConvertedFiles, relocateHarnessHome, workspaceForSupportingProcess } =
      yield* WorkspaceFiles;
    const { evictReservedSecretFiles, deliverSecretFiles } = yield* SecretFilesDelivery;
    const { deliverPiProfile } = yield* SkillsDelivery;
    const { relinkRepositories } = yield* SessionRepositoryLinks;
    const { startAsPerson } = yield* PersonDeliveries;
    const { settleSession } = yield* ProcessWatch;

    const prepare = Effect.fn("RetainedExecutorPreparations.prepare")(function* (
      sessionId: SessionId,
      plan: LaunchPlan,
      retained: RetainedLaunch,
    ) {
      const {
        argv,
        nativeImport,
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
      const repository = yield* projectRepositories.ofProject(project);
      const worktree = worktreePathOf(repository.storePath, session.worktree);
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
        yield* sealantProcesses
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
      const { settleUnlessHandedOver, settleFailedUnlessInterrupted } = retainedSettles(
        settleSession,
        sessionId,
        handOver,
      );
      // An executor marked to retire takes nobody but its launcher, and nobody while it is
      // being replaced (docs/adr/0016, decision 14).
      const effectiveNode =
        retained.executorNode !== undefined
          ? retained.executorNode
          : session.executorNodeId !== null
            ? {
                nodeId: session.executorNodeId,
                nodeName: session.executorNodeName,
                runtime: session.executorNodeRuntime,
              }
            : null;
      const effectiveExecutorOwner =
        workspaceOverride !== null ? executorOwnerUserId : session.ownerUserId;
      if (effectiveNode !== null) {
        const nodeRefusal = personalNodeTurnRefusal(
          {
            ownerUserId: effectiveExecutorOwner,
            executorNodeId: effectiveNode.nodeId,
            executorNodeName: effectiveNode.nodeName,
          },
          sender,
        );
        if (nodeRefusal !== null) {
          yield* settleUnlessHandedOver(`launch refused · ${nodeRefusal}`).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle session failed; skipped",
            }),
          );
          return yield* new LaunchRefusedError({
            reason: "compute-placement",
            message: nodeRefusal,
          });
        }
      }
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
        const homeIsOwners = session.ownerUserId !== null && executorOwner === session.ownerUserId;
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
        Effect.catch((error) =>
          Effect.logWarning("session engine: repositories were not relinked").pipe(
            Effect.annotateLogs({ sessionId, cause: Cause.pretty(Cause.fail(error)) }),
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
            executorOwner !== null && executorOwner === session.ownerUserId ? executorOwner : null;
          yield* deliverPiProfile(session, project, workspace, mcpOf).pipe(
            onFailureOrDefect((cause) => settleFailedUnlessInterrupted(cause, "launch failed")),
          );
        }
      }
      return {
        session,
        project,
        repository,
        worktree,
        workspace,
        launchedWithLoginOf,
        interactiveShell,
        sender,
        personStart,
        withheldSecretFiles,
        executorOwner,
        executorNode: effectiveNode,
      } satisfies PreparedRetainedExecutor;
    });

    return RetainedExecutorPreparations.of({ prepare });
  });

  static readonly layerNoDeps: Layer.Layer<
    RetainedExecutorPreparations,
    never,
    | LaunchHooksLink
    | SealantPlatformServices
    | SessionsRepo
    | SecretFilesRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | ProjectRepositories
    | SessionPrincipals
    | SessionWords
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | SessionRepositoryLinks
    | PersonDeliveries
    | ProcessWatch
  > = Layer.effect(this, this.make);
}
