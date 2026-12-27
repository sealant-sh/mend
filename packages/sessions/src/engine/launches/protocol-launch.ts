import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  SessionProcessesRepo,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionHistoryRepo,
  ConversationAdmissionsRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  ProjectRepositories,
  type ProjectsRepo,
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
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationDispatchRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  type LaunchStart,
  isLiveAgentProcess,
  currentAgentProcess,
  lastPermissionMode,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  resumesOwnHarness,
  noResumeLine,
  PROMPTABLE_HARNESSES,
  nextTerminalLaunch,
  type PermissionMode,
  type Session,
  type HistoryAdmissionRefusedError,
  WAITING_TURN_NOT_STARTED,
  WAITING_TURN_STOPPED,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type {
  SealantPlatformError,
  PersonLayoutPlatform,
  SealantPlatformServices,
} from "@mend/sealant";
import type {
  DotfilesStore,
  SourcePolicy,
  SecretCipher,
  MendKeys,
  AgentBridge,
  DeploymentConfig,
} from "@mend/store";
import { Cause, Effect, Exit, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesResolveError, DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { layoutRefused, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  HarnessStateIOError,
  HarnessStateInvalidError,
  extractTranscript,
  distillOpeningPrompt,
  nativeResumeArgv,
  type LocatedHarnessState,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
} from "../../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { convertNativeSession, type ConvertedNativeSession } from "../../native-convert.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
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
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { SteeringRefusals } from "../conversation-state/steering-refusals.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import {
  LegacyBenchReadOnlyError,
  type SessionLaunchSetupError,
  type SessionNotLiveError,
} from "../errors.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import {
  SessionBusyError,
  CapturesNotSavedError,
  HarnessUnsupportedError,
  type EngineRefusal,
} from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { launchEndWords } from "./fresh-launch-state.ts";
import { FreshLaunches } from "./fresh-launch.ts";
import { agentLaunch, promptArgv, savedConversationArgv } from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";

export interface TerminalSwitch {
  readonly saved:
    | { readonly kind: "harvested"; readonly state: LocatedHarnessState }
    | { readonly kind: "latest" };
  readonly retainedWorkspace: boolean;
  readonly permissionOverride: PermissionMode | undefined;
}

/** A conversation agent launched or resumed over its protocol, in a fresh or a retained workspace. */
export interface ProtocolLaunchesShape {
  readonly launchProtocol: (
    sessionId: SessionId,
    requested: LaunchStart,
    author: string | null,
    launchCorrelationId?: string | null,
    forceFreshWorkspace?: boolean,
    handedOver?: boolean,
    deviceId?: string | null,
  ) => Effect.Effect<
    Session,
    | ProtocolHarnessUnsupportedError
    | SessionNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | LegacyBenchReadOnlyError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
  readonly resumeSession: (
    sessionId: SessionId,
    harness: string | null,
    fresh?: boolean,
    switched?: TerminalSwitch | null,
    callerUserId?: string | null,
    deviceId?: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | SessionNotLiveError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | LegacyBenchReadOnlyError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
}

/** A conversation agent launched or resumed over its protocol, in a fresh or a retained workspace. */
export class ProtocolLaunches extends Context.Service<ProtocolLaunches, ProtocolLaunchesShape>()(
  "@mend/sessions/engine/launches/ProtocolLaunches",
) {
  static readonly make: Effect.Effect<
    ProtocolLaunchesShape,
    never,
    | RetainedLaunches
    | FreshLaunches
    | SessionScopeRegistry
    | SessionPrincipals
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | ConversationStarts
    | SteeringRefusals
    | SessionLiveness
    | SessionReconciles
    | SessionHistoryRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    const { launchInternal } = yield* FreshLaunches;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;

    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const conversations = yield* ConversationAdmissionsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const processes = yield* SessionProcessesRepo;
    const history = yield* SessionHistoryRepo;
    const { capture } = yield* SessionPrincipals;
    const { requireReplacementSender } = yield* ExecutorLayouts;
    const { settleRunsOfSettled } = yield* SessionRunWrites;
    const { harnessStateFor } = yield* CaptureHarvests;
    const { undeliveredImportOf } = yield* ConversationStarts;
    const { refuseSteeringAt } = yield* SteeringRefusals;
    const { retainedWorkspaceAvailable, agentIsLive } = yield* SessionLiveness;
    const { confirmDeadExecutor } = yield* SessionReconciles;

    const launchProtocol = Effect.fn("SessionEngine.launchProtocol")(function* (
      sessionId: SessionId,
      requested: LaunchStart,
      author: string | null,
      launchCorrelationId: string | null = null,
      forceFreshWorkspace = false,
      /**
       * A mode switch's: the agent it just ended held the current workspace, and its
       * successor starts there (one live agent process at a time, same executor).
       */
      handedOver = false,
      deviceId: string | null = null,
    ) {
      const session = yield* sessions.byId(sessionId);
      yield* requireReplacementSender(session, author).pipe(
        Effect.mapError((error) => layoutRefused(error.message)),
      );
      // A start that opens with another person's words is their turn: refused, as at submit,
      // when it could not run on their own login (review of mend#572, P2-2).
      if ((requested.prompt?.trim() ?? "") !== "") yield* refuseSteeringAt(session, author);
      const rows = yield* processes.listForSession(sessionId);
      if (rows.some(isLiveAgentProcess)) {
        return yield* new SessionBusyError({
          reason: "agent-live",
          message: "The session already has a live agent process.",
        });
      }
      // A conversation from here on (SLNT-1235): a page that opens it while it starts reads so.
      yield* sessionLaunchRecords.setMode(sessionId, "conversation");
      const previous = currentAgentProcess(rows);
      // A continuation that names neither a model nor an effort (a resume, a stopped session's
      // follow-up) runs on what the session was started with (docs/models-audit.md); a start
      // that names either is taken as given.
      const withModel: LaunchStart =
        requested.model === undefined && requested.effort === undefined
          ? {
              ...requested,
              ...(session.model === null ? {} : { model: session.model }),
              ...(session.effort === null ? {} : { effort: session.effort }),
            }
          : requested;
      // A first agent over an imported conversation (SLNT-895) resumes it by its own id, in
      // the permission mode it ran in, unless the start names one.
      const pendingImport = previous === null ? yield* undeliveredImportOf(session) : null;
      const recordedPermissionMode =
        lastPermissionMode(rows) ?? pendingImport?.permissionMode ?? undefined;
      const start: LaunchStart =
        requested.permissionMode === undefined && recordedPermissionMode !== undefined
          ? { ...withModel, permissionMode: recordedPermissionMode }
          : withModel;
      // Any prior same-harness agent resumes by provider id — a PTY-born
      // session picked up in protocol mode continues the same conversation
      // (mode switch), not a fresh one.
      const binding = yield* history.nativeBinding?.(sessionId) ?? Effect.succeed(null);
      const providerSessionId =
        binding?.providerSessionId ??
        (previous !== null && previous.harness === session.harness
          ? (previous.providerSessionId ?? undefined)
          : (pendingImport?.nativeId ?? undefined));
      const composed = composeProtocolArgv(session.harness, start, providerSessionId);
      if (composed instanceof ProtocolHarnessUnsupportedError) {
        return yield* Effect.fail(composed);
      }
      // Admitted and composable: the model and effort this launch runs on are the session's
      // from here, written before the workspace builds so the row says what runs.
      yield* sessionLaunchRecords.setLaunchOptions(sessionId, {
        model: start.model ?? null,
        effort: start.effort ?? null,
      });
      // The first message is the session's opening turn from here (SLNT-1237), before the
      // workspace builds: a reload or another device reads it, and the session's title from it,
      // while the agent starts. It waits for the process this launch brings up, which takes it
      // first; the submit at the launch's end finds it by the correlation id and moves nothing
      // more. A launch that carries its own id (a follow-up's) keeps submitting at the end.
      const openingInput = start.prompt?.trim() ?? "";
      const correlation =
        launchCorrelationId ?? (openingInput === "" ? null : `opening:${crypto.randomUUID()}`);
      // Messages sent from here until its process is hosted wait for it (`sendMessage`), the
      // opening turn written first; set before anything this launch awaits can fail, and cleared
      // however it ends.
      const starting = (conversationStarting: boolean) =>
        sessionScopes.update(sessionId, (state) => ({ ...state, conversationStarting }));
      // A resume keeps the session's row settled until its agent runs, so nothing settles it
      // again if the launch fails (SLNT-1666). When its row reads settled as it ends (the launch
      // failed, or a Stop settled the session after its agent started), what waited for its agent
      // ends with it, and a failed launch leaves the session reading its failure in its own words,
      // as a failed first start does. It runs once the flag is down: a message admitted after it
      // finds no launch under way and ends its own turn (`ConversationMessages.sendMessage`).
      const endResume = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.gen(function* () {
          if (session.settledAt === null) return;
          if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
          const current = yield* sessions.byId(sessionId);
          if (current.settledAt === null) return;
          const stopped = sessionScopes.peek(sessionId).stoppedDuringLaunch;
          yield* conversations.endWaitingTurns(
            sessionId,
            stopped
              ? { status: "cancelled", error: WAITING_TURN_STOPPED }
              : { status: "failed", error: WAITING_TURN_NOT_STARTED },
          );
          if (!stopped && Exit.isFailure(exit))
            yield* sessionLifecycle.restate(
              sessionId,
              "failed",
              launchEndWords(Cause.squash(exit.cause)),
            );
        }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: a resume's end was not recorded; skipped",
          }),
        );
      return yield* sessionScopes.hold(sessionId)(
        Effect.acquireUseRelease(
          starting(true),
          () =>
            Effect.gen(function* () {
              if (launchCorrelationId === null && correlation !== null) {
                yield* conversations
                  .queueOpeningTurn(sessionId, openingInput, author, correlation)
                  .pipe(
                    Effect.catchTag("HistoryAdmissionRefusedError", () => Effect.succeed(null)),
                  );
              }
              // A fresh-workspace relaunch must carry the harvested state with it: the composed
              // argv resumes by provider id, and without the restored transcript the harness
              // refuses the resume ("No conversation found"). A first launch (no prior protocol
              // process) keeps the explicit null, which skips the read and stays hot-claimable.
              const located =
                providerSessionId === undefined || binding !== null
                  ? null
                  : yield* harnessStateFor(session).pipe(
                      Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed(null)),
                    );
              const launchPlan = agentLaunch(composed, {
                launchCorrelationId: correlation,
                resumeId: providerSessionId ?? null,
                protocolStart: start,
                protocolAuthor: author,
                deviceId,
              });
              const launchFresh = () =>
                launchInternal(sessionId, { ...launchPlan, state: located });
              const retainCurrentWorkspace =
                !forceFreshWorkspace && (yield* retainedWorkspaceAvailable(session, handedOver));
              return yield* retainCurrentWorkspace
                ? launchInRetainedWorkspace(sessionId, launchPlan).pipe(
                    Effect.catchTag("SessionNotLiveError", launchFresh),
                  )
                : launchFresh();
            }),
          (_, exit) => starting(false).pipe(Effect.andThen(endResume(exit))),
        ),
      );
    });

    const resumeSession = Effect.fn("SessionEngine.resumeSession")(function* (
      sessionId: SessionId,
      harness: string | null,
      fresh = false,
      switched: TerminalSwitch | null = null,
      callerUserId: string | null = null,
      deviceId: string | null = null,
    ) {
      const forcePty = switched !== null;
      const handedOver = switched?.retainedWorkspace ?? false;
      const requestedPermissionMode = switched?.permissionOverride;
      const session = yield* sessions.byId(sessionId);
      yield* requireReplacementSender(session, callerUserId ?? session.ownerUserId).pipe(
        Effect.mapError((error) => layoutRefused(error.message)),
      );

      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      // A `mend run` command has no agent to come back: it resumes as a shell or another harness.
      if ((harness ?? session.harness) === session.harness && !resumesOwnHarness(session.harness)) {
        return yield* new HarnessUnsupportedError({
          harness: session.harness,
          message: noResumeLine(session.harness),
        });
      }
      // A settled session resumes with no run of it open: one left `running` when it settled
      // takes the session's words now, before the launch below records the next one.
      yield* settleRunsOfSettled(sessionId);
      if (yield* agentIsLive(session)) {
        // Capture mode: "already live" holds only while the worktree lease does. An expired
        // lease with a dead executor is a PICKUP, never `session_active` — confirm the
        // termination on the platform, fence the old token, and fall through to a relaunch
        // whose first plan claims epoch + 1 (ADR-0002 "Replacement and pickup").
        const pickup = capture === null ? "live-lease" : yield* confirmDeadExecutor(session);
        if (pickup === "live-lease") {
          return yield* new SessionBusyError({
            reason: "agent-live",
            message: "The session is already live — attach to it instead of resuming.",
          });
        }
        // Only a positively dead executor is picked up: one that still answers holds what it
        // has not shipped, and one the platform did not answer for may too. Nothing is stopped.
        if (pickup === "answering") {
          return yield* new SessionBusyError({
            reason: "executor-paused",
            message:
              "executor paused · lease expired · it still answers · nothing stopped · it resumes once its heartbeat lands",
          });
        }
        if (pickup === "unknown") {
          return yield* new SessionBusyError({
            reason: "executor-unknown",
            message:
              "lease expired · the platform did not answer for the executor · nothing stopped · try again",
          });
        }
        // Ended on its runtime and kept by the platform: its disk may hold work only it has,
        // and the platform may boot it again to save it. Nothing new starts over it.
        if (pickup === "kept") {
          return yield* new CapturesNotSavedError({
            message:
              "not saved · executor kept for recovery · nothing started · resume again once it saves, or discard unsaved and stop",
          });
        }
      }
      const target = harness ?? session.harness;
      const rows = yield* processes.listForSession(sessionId);
      // The session's recorded mode says how it comes back (SLNT-1235).
      if (!forcePty && session.mode === "conversation" && target === session.harness) {
        return yield* launchProtocol(
          sessionId,
          // No permission mode named: the relaunch keeps the one recorded (`launchProtocol`).
          { mode: "protocol" },
          callerUserId,
          null,
          fresh,
          false,
          deviceId,
        ).pipe(
          Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
            Effect.fail(
              new HarnessUnsupportedError({
                harness: error.harness,
                message: error.message,
                cause: error,
              }),
            ),
          ),
        );
      }
      const retainCurrentWorkspace =
        !fresh && (yield* retainedWorkspaceAvailable(session, handedOver));
      // A shell resume reopens the worktree with no agent: saved state
      // restored when it exists — and none required, because the session
      // that died before harvesting is exactly the one worth a shell. The
      // session keeps its harness identity; only this launch runs a shell.
      // launchInternal lays the conversation down for every supported
      // harness, so either agent opens it natively from inside the shell.
      if (target === "shell") {
        // A shell opens no conversation: saved state it cannot read, or a conversation Mend
        // cannot tell is the session's (opencode, review 2026-10-04 round 4), is no state here,
        // never a refusal.
        const located = yield* harnessStateFor(session).pipe(
          Effect.catchTags({
            HarnessStateNotFoundError: () => Effect.succeed(null),
            HarnessStateIOError: () => Effect.succeed(null),
            HarnessStateInvalidError: () => Effect.succeed(null),
          }),
        );
        yield* sessionLifecycle.reopen(sessionId, "running");
        return yield* retainCurrentWorkspace
          ? launchInRetainedWorkspace(
              sessionId,
              agentLaunch(["bash"], { protocolAuthor: callerUserId, deviceId }),
            )
          : launchInternal(
              sessionId,
              agentLaunch(["bash"], { state: located, protocolAuthor: callerUserId, deviceId }),
            );
      }
      if (!PROMPTABLE_HARNESSES.has(target)) {
        return yield* new HarnessUnsupportedError({
          harness: target,
          message: `Unknown harness "${target}" — resumable harnesses: ${[...PROMPTABLE_HARNESSES].join(", ")}, shell.`,
        });
      }

      const located = yield* (
        switched?.saved.kind === "harvested"
          ? Effect.succeed(switched.saved.state)
          : harnessStateFor(session)
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "HarnessStateNotFoundError" && session.harness === "opencode"
            ? new HarnessStateInvalidError({
                sessionId,
                path: error.path,
                message: `opencode left no conversation Mend can tell is session ${sessionId}'s; refusing to open another one.`,
                cause: error,
              })
            : error,
        ),
      );
      const { stateDir, manifest } = located;
      const terminal = nextTerminalLaunch(rows, target, requestedPermissionMode);
      let argv = terminal.argv;
      let nativeImport: ConvertedNativeSession | null = null;
      if (
        manifest.harness === target &&
        (target === "claude" || target === "codex" || target === "opencode") &&
        manifest.providerSessionId === null
      ) {
        return yield* new HarnessStateInvalidError({
          sessionId,
          path: path.join(stateDir, "manifest.json"),
          message: `Saved ${target} state has no native session id; refusing to start session ${sessionId} from scratch.`,
          cause: new Error("providerSessionId is null"),
        });
      }
      if (manifest.harness !== target) {
        const transcriptPath = path.join(stateDir, "transcript.native");
        const native = yield* Effect.tryPromise({
          try: () => fs.readFile(transcriptPath, "utf8"),
          catch: (cause) =>
            new HarnessStateIOError({
              sessionId,
              operation: "read-transcript",
              path: transcriptPath,
              message: `Could not read the saved ${manifest.harness} transcript for session ${sessionId}.`,
              cause,
            }),
        });
        if (native === "") {
          return yield* new HarnessStateInvalidError({
            sessionId,
            path: transcriptPath,
            message: `The saved ${manifest.harness} transcript for session ${sessionId} is empty.`,
            cause: new Error("transcript.native is empty"),
          });
        }
        // TRUE cross-harness open: convert the saved native session into
        // the TARGET harness's own format and resume it natively — full
        // history, as if the target had run it.
        nativeImport = convertNativeSession(manifest.harness, target, native, {
          cwd: "/workspace/repo",
          now: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
        });
        if (nativeImport === null) {
          const turns = extractTranscript(manifest.harness, native);
          if (turns.length === 0) {
            return yield* new HarnessStateInvalidError({
              sessionId,
              path: transcriptPath,
              message: `The saved ${manifest.harness} transcript cannot be opened with ${target}; refusing to start session ${sessionId} from scratch.`,
              cause: new Error("no convertible transcript turns"),
            });
          }
          const openingArgv = promptArgv(terminal, distillOpeningPrompt(manifest.harness, turns), {
            model: null,
            effort: null,
          });
          if (openingArgv === null) {
            return yield* new HarnessStateInvalidError({
              sessionId,
              path: transcriptPath,
              message: `${target} cannot import the saved ${manifest.harness} conversation; refusing to start session ${sessionId} from scratch.`,
              cause: new Error("target harness has no opening-prompt adapter"),
            });
          }
          argv = openingArgv;
        } else {
          argv = nativeResumeArgv(target, nativeImport.providerSessionId, terminal.argv);
          yield* sessionLaunchRecords.setProviderSessionId(
            sessionId,
            nativeImport.providerSessionId,
          );
        }
      }
      if (retainCurrentWorkspace) argv = savedConversationArgv(target, manifest, null, argv);
      if (target !== session.harness) {
        yield* sessionLaunchRecords.setHarness(sessionId, target);
        // The converted launch names no model: the new harness picks its own, and the row
        // says so rather than keeping the old harness's (docs/models-audit.md).
        yield* sessionLaunchRecords.setLaunchOptions(sessionId, { model: null, effort: null });
      }
      yield* sessionLifecycle.reopen(sessionId, "running");
      return yield* retainCurrentWorkspace
        ? launchInRetainedWorkspace(
            sessionId,
            agentLaunch(argv, {
              nativeImport,
              resumeId: manifest.harness === target ? manifest.providerSessionId : null,
              protocolAuthor: callerUserId,
              deviceId,
            }),
          )
        : launchInternal(
            sessionId,
            agentLaunch(argv, {
              nativeImport,
              state: located,
              protocolAuthor: callerUserId,
              deviceId,
            }),
          );
    });

    return ProtocolLaunches.of({ launchProtocol, resumeSession });
  });
  static readonly layerNoDeps: Layer.Layer<
    ProtocolLaunches,
    never,
    | RetainedLaunches
    | FreshLaunches
    | SessionScopeRegistry
    | SessionPrincipals
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | ConversationStarts
    | SteeringRefusals
    | SessionLiveness
    | SessionReconciles
    | SessionHistoryRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ProtocolLaunches,
    never,
    | SealantPlatformServices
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
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | ProtocolTurns
    | SessionSocketHost
    | EventPublisher
    | PreviewUrls
    | ForwardAdapter
    | WorkspaceGitHooks
    | (
        | SessionScopeRegistry
        | SessionsRepo
        | SessionLaunchRecordsRepo
        | SessionLifecycleRepo
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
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
          ExecutorLayouts.layer,
          SteeringRefusals.layer,
          ConversationStarts.layer,
          SessionScopeRegistry.layer,
          CaptureHarvests.layer,
          FreshLaunches.layer,
          SessionLiveness.layer,
          RetainedLaunches.layer,
          SessionRunWrites.layer,
          SessionPrincipals.layer,
          SessionReconciles.layer,
        ),
      ),
    ),
  );
}
