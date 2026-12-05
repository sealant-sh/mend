import * as fs from "node:fs/promises";
import * as path from "node:path";

import { NativeHistoryError, readNativeHistorySeed } from "@mend/agent-protocol";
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
  InstanceRolesRepo,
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
  SessionNotFoundError,
  ProjectNotFoundError,
  AgentTurnNotFoundError,
} from "@mend/db";
import {
  EventPublisher,
  SessionsRepo,
  AgentConversationRepo,
  ProjectsRepo,
  OrganizationsRepo,
  SessionHistoryRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  ServiceForwardsRepo,
  ServicesRepo,
  HarnessLayoutsRepo,
} from "@mend/db";
import { type SessionId, type SealantRunId } from "@mend/domain";
import {
  type SessionProcess,
  type AgentTurn,
  ConversationWait,
  conversationWaitLine,
  type Session,
  type NativeHistoryObservation,
  TurnBoundaryId,
  turnSelectionOf,
  OPENCODE_NOT_STEERABLE,
  ANTIGRAVITY_NOT_STEERABLE,
  unchosenLoginSummary,
  type TurnSelection,
  holdsWorkspace,
  isAgentProcessKind,
  isLiveAgentProcess,
  type Service,
  isWakeShell,
  type LaunchStart,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantClient, PersonLayoutPlatform, type WorkspaceRef } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import {
  readCaptureFileBytes,
  BlobStore,
  harnessHomePathOf,
  processStatePathOf,
  readCaptureFile,
} from "@mend/store";
import { Effect, Cause, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import { isConversationHarness, foreignReasoningLine } from "../conversation-home.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { type Continuation } from "../end-ownership.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { connectWay } from "../harness-layout-steps.ts";
import { HARNESS_STATE, readLiveTranscript, HarnessStateIOError } from "../harness-state.ts";
import { backfillFromNative } from "../native-backfill.ts";
import { relativeTo, underPlace } from "../person-readers.ts";
import { type ConversationWait as HostedConversationWait, ProtocolHost } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import { SessionRepository } from "../session-repository.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { workspaceIsLive } from "./capture.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { LaunchRegistry } from "./capture/launch-registry.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { SteererLogin } from "./errors.ts";
import { type TurnEnd } from "./executors.ts";
import { CapturedHomes } from "./executors/captured-homes.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { Harvests } from "./executors/harvests.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { type TakenAhead } from "./provisioning/conversation-start.ts";
import { SessionBusyError, LaunchRefusedError, ModeSwitchFailedError } from "./refusals.ts";
import { type StopSessionReach } from "./service.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";

const nothingToContinue = () =>
  new ModeSwitchFailedError({
    reason: "nothing-saved",
    message: "Nothing to continue in a terminal yet · wait for the first reply, then try again",
  });

const savedStateUnreadable = (error: HarnessStateIOError) =>
  new ModeSwitchFailedError({
    reason: "state-unreadable",
    message: `Mend could not read the conversation's saved state (${error.message.replace(/\.+$/, "")}) · nothing was stopped · try again`,
    cause: error,
  });

export interface SwitchStep {
  readonly session: Session;
  readonly start: LaunchStart;
  readonly ahead: TakenAhead;
  readonly continuation: Continuation;
}

/** The open workbench: a shell Mend launched as the session's agent (`resumeSession(…, "shell")`). */
const isWorkbenchShell = (row: SessionProcess): boolean =>
  row.kind === "agent-pty" && row.harness === "shell";

/** What the service yields itself, its sibling services included. */
type ConversationStateRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | EventPublisher
  | AgentConversationRepo
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ProjectsRepo
  | WorktreesRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionPrincipals
  | ExecutorIdentity
  | SessionGates
  | LaunchRegistry
  | ExecutorLayouts
  | Checkpoints
  | CapturedHomes
  | Harvests
  | WorkspaceProvisioning;
/** The infrastructure the composition root provides. */
type ConversationStateRequirements =
  | SessionScopeRegistry
  | SealantClient
  | EventPublisher
  | AgentConversationRepo
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ProjectsRepo
  | WorktreesRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | ResourceRuntime
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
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
  | ProjectServiceRecipesRepo;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  const conversations = yield* AgentConversationRepo;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const history = yield* SessionHistoryRepo;

  const organizations = yield* OrganizationsRepo;

  const sessionRepo = yield* SessionRepository;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const personPlatform = yield* PersonLayoutPlatform;
  const { owned, capture } = yield* SessionPrincipals;
  const { executorLaunchIdOf, workspaceFinalFlushed } = yield* ExecutorIdentity;
  const { launchGate } = yield* SessionGates;
  const { creatingExecutors } = yield* LaunchRegistry;
  const { layoutSteps, turnsBeingQueued } = yield* ExecutorLayouts;
  const { tryCheckpoint, takeWorktreeSnapshot } = yield* Checkpoints;
  const { capturedHomeOf, inOneReadPass, capturedTranscriptIn } = yield* CapturedHomes;
  const { flushBeforeHarvest } = yield* Harvests;
  const { peopleLiveIn, takeConversation } = yield* WorkspaceProvisioning;

  /** One re-POST of the logins of the person an agent process runs as (`relogin`). */
  const reloginAfterFailure = (agentProcess: SessionProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(agentProcess.sessionId);
      // The person the process runs as: a steered turn's sender, not the session's owner
      // (review of mend#684, round 1). Their own logins, into their own home.
      const person = agentProcess.runsAs ?? session.ownerUserId;
      if (person === null) return;
      const launchId = yield* executorLaunchIdOf(session, agentProcess.sealantWorkspaceId);
      if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return;
      const workspace = yield* owned(agentProcess.sessionId)(
        sealant
          .workspaceStatus(agentProcess.sealantWorkspaceId)
          .pipe(Effect.as<WorkspaceRef>({ id: agentProcess.sealantWorkspaceId })),
      );
      yield* layoutSteps.relogin({
        workspace,
        launchId,
        accountId: person,
        harness: agentProcess.harness ?? session.harness,
        live: peopleLiveIn(agentProcess.sealantWorkspaceId),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: a person's logins were not written again").pipe(
          Effect.annotateLogs({ processId: agentProcess.id, cause: Cause.pretty(cause) }),
        ),
      ),
    );

  /**
   * A turn a provider failed because the conversation carries opaque reasoning made on another
   * account (docs/adr/0016, decision 6): its words become the sender's, the provider's and the
   * person who can continue, from the turns' payers. Only where the process ran as a person
   * and an earlier turn of the conversation ran on someone else's account.
   */
  const sayForeignReasoning = Effect.fnUntraced(function* (
    turn: AgentTurn,
    agentProcess: SessionProcess,
  ) {
    const sender = agentProcess.runsAs;
    const harness = agentProcess.harness;
    if (sender === null || !isConversationHarness(harness)) return;
    const previous = (yield* conversations.listTurns(turn.sessionId))
      .filter(
        (earlier) =>
          earlier.ordinal < turn.ordinal &&
          earlier.billedUserId !== null &&
          earlier.billedUserId !== sender,
      )
      .at(-1);
    if (previous === undefined || previous.billedUserId === null) return;
    const session = yield* sessions.byId(turn.sessionId);
    const project = yield* projects.byId(session.projectId);
    const members = yield* organizations.members(project.organizationId);
    const nameOf = (userId: string) =>
      members.find((member) => member.userId === userId)?.name ?? "another person";
    yield* conversations.failTurn(
      turn.id,
      foreignReasoningLine({
        harness,
        sender: nameOf(sender),
        previous: nameOf(previous.billedUserId),
      }),
    );
  });

  /**
   * The waiting line of each conversation whose next sender's turn waits (docs/adr/0016,
   * decision 6), as both people see it. Memory only: after a restart, dispatch decides again
   * and the line comes back with its first look.
   */
  const conversationWaits = new Map<SessionId, ConversationWait>();
  const publisher = yield* EventPublisher;

  /** Both people's pages read the line again: it changed, or the turn stopped waiting. */
  const announceWait = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    yield* publisher.publish({
      type: "conversation-wait",
      sessionId,
      projectId: session.projectId,
    });
  });

  /** People's names in a session's organization, for the lines both of them read. */
  const namesFor = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    const project = yield* projects.byId(session.projectId);
    const members = yield* organizations.members(project.organizationId);
    return (userId: string | null) =>
      userId === null
        ? "the agent"
        : (members.find((member) => member.userId === userId)?.name ?? "another person");
  });

  /**
   * The waiting line changed (decision 6): what holds the next sender's turn, said once per
   * change, or gone once the turn starts.
   */
  const recordConversationWait = (wait: HostedConversationWait | null, sessionId: SessionId) =>
    Effect.gen(function* () {
      if (wait === null) {
        if (conversationWaits.delete(sessionId)) yield* announceWait(sessionId);
        return;
      }
      const before = conversationWaits.get(sessionId);
      const same =
        before !== undefined &&
        before.turnId === wait.turnId &&
        before.openTurn === wait.openTurn &&
        JSON.stringify(before.work) === JSON.stringify(wait.work);
      if (same) return;
      const nameOf = yield* namesFor(sessionId);
      conversationWaits.set(
        sessionId,
        new ConversationWait({
          sessionId,
          turnId: wait.turnId,
          runsAs: wait.runsAs,
          sender: wait.sender,
          openTurn: wait.openTurn,
          work: wait.work.map((work) => ({
            kind: work.kind,
            id: work.id,
            description: work.description,
            endable: work.endable,
          })),
          line: conversationWaitLine({
            runsAs: nameOf(wait.runsAs),
            sender: nameOf(wait.sender),
            openTurn: wait.openTurn,
            work: wait.work,
          }),
          since:
            before?.turnId === wait.turnId
              ? before.since
              : new Date(clock.currentTimeMillisUnsafe()),
        }),
      );
      yield* announceWait(sessionId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: the waiting line was not said").pipe(
          Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
        ),
      ),
    );

  /** Why another person's turn is not sent to a process whose person is not recorded. */
  const OWNERS_PROCESS_ONLY =
    "This conversation's agent started before each turn ran on its sender's login, so only its owner sends turns to it. Its next start takes everyone's turns.";

  /** Why a turn queued before shared control was turned off is not sent (decision 6). */
  const STEERED_AFTER_SHARING_OFF = "Shared control was turned off, so this turn was not sent.";

  /**
   * The hand-over of decision 6: the conversation's process stops and its next one starts in
   * the same workspace as `sender`, on their own login, resuming the same conversation (its
   * own file, never a fork). The seed is staged while the old process stops; the new process
   * takes the conversation's queued turns.
   */
  /** A hand-over that failed after its stop, per session and sender (review 2, P3-3). */
  const failedHandOvers = new Map<string, { readonly at: number; readonly words: string }>();

  const sealTurnBoundary = Effect.fnUntraced(function* (
    session: Session,
    agent: SessionProcess,
    turn: AgentTurn,
    native: NativeHistoryObservation | undefined,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
  ) {
    const unavailable = (reason: import("@mend/domain/workbench").BoundaryUnavailableReason) =>
      history.observe({ kind: "unavailable", sessionId: session.id, turnId: turn.id, reason });
    // The turn's own checkpoint, named for it, and taken whatever the capture says: one Mend
    // can't confirm holds exactly this turn's files says why (SLNT-1263).
    const turnEnd = (barrier: boolean): TurnEnd => ({
      turnId: turn.id,
      barrier,
      nextSent: conversations.turnSentAfter(session.id, turn.ordinal),
    });
    if (native === undefined || cursor.sealantRunId === null) {
      yield* tryCheckpoint(session, "turn-boundary", cursor, undefined, turnEnd(false));
      return yield* unavailable("native_boundary_unknown");
    }
    const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    const taken = yield* takeWorktreeSnapshot(
      worktree,
      "turn-boundary",
      session.id,
      cursor,
      false,
      undefined,
      turnEnd(true),
    ).pipe(
      Effect.catch((error) =>
        unavailable(
          error._tag === "CapturesBehindError" ? "capture_not_caught_up" : "checkpoint_failed",
        ).pipe(Effect.as(null)),
      ),
    );
    if (taken === null) return;
    // Going back in the conversation to this turn needs its files exactly: a checkpoint Mend
    // can't confirm stays for review and going back to it, and is no rewind point.
    if (taken.checkpoint.unconfirmed !== undefined)
      return yield* unavailable(
        taken.checkpoint.unconfirmed === "capture-behind"
          ? "capture_not_caught_up"
          : "next_turn_started",
      );
    if (taken.gitHead === null) return yield* unavailable("checkpoint_failed");
    const seed = yield* Effect.gen(function* () {
      if (capture !== null) {
        const home = yield* capturedHomeOf(session, agent, taken.captureId);
        if (home === null)
          return yield* new NativeHistoryError({
            message: "The authorized native conversation home is unavailable.",
          });
        const paths = home.files.flatMap((file) => {
          const relative = relativeTo(home.place, file.path);
          return relative === null || file.entry.kind !== "file"
            ? []
            : [home.place.homePathOf(relative)];
        });
        return yield* readNativeHistorySeed({
          observation: native,
          paths,
          read: (relative) =>
            readCaptureFileBytes(
              home.manifest,
              "workspace",
              underPlace(home.place, home.place.savedPathOf(relative)),
            ).pipe(
              Effect.provideService(BlobStore, capture.blobs),
              Effect.flatMap((bytes) =>
                Effect.try({
                  try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
                  catch: () =>
                    new NativeHistoryError({
                      message: "Native history is not complete UTF-8.",
                    }),
                }),
              ),
              Effect.mapError(
                () =>
                  new NativeHistoryError({
                    message: "Native history is missing or incomplete in the selected capture.",
                  }),
              ),
            ),
        });
      }
      const project = yield* projects.byId(session.projectId);
      const root = harnessHomePathOf(project.storePath, session.id);
      const entries = yield* Effect.tryPromise({
        try: () => fs.readdir(root, { recursive: true, withFileTypes: true }),
        catch: () =>
          new NativeHistoryError({ message: "The retained native home is unavailable." }),
      });
      const paths = entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
      return yield* readNativeHistorySeed({
        observation: native,
        paths,
        read: (relative) =>
          Effect.tryPromise({
            try: async () => {
              const resolved = path.join(root, relative);
              const actual = await fs.realpath(resolved);
              if (actual !== resolved) throw new Error("Native history path crosses a link.");
              return new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(actual));
            },
            catch: () =>
              new NativeHistoryError({
                message: "Native history could not be read from the authorized home.",
              }),
          }),
      });
    }).pipe(Effect.catch(() => unavailable("native_history_missing").pipe(Effect.as(null))));
    if (seed === null) return;
    yield* history.saveSeed(seed.manifest, seed.files);
    const id = TurnBoundaryId.make(`boundary-${turn.id}`);
    const reviewBase = { sha: worktree.baseSha, ref: worktree.baseRef ?? worktree.baseSha };
    const repositorySeed = yield* sessionRepo
      .retainHistory({
        id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        captureId: taken.captureId,
        checkpointSha: taken.checkpoint.sha,
        gitHead: taken.gitHead,
        reviewBase,
      })
      .pipe(
        Effect.map((retained) => ({ retained })),
        Effect.catch(() => unavailable("checkpoint_failed").pipe(Effect.as(null))),
      );
    if (repositorySeed === null) return;
    const now = new Date(clock.currentTimeMillisUnsafe());
    const selection =
      turn.selection ?? turnSelectionOf(session.harness, session.model, session.effort);
    if (selection === null) return yield* unavailable("unsupported_native_format");
    yield* history.observe({
      kind: "ready",
      boundary: {
        id,
        sessionId: session.id,
        revision: (yield* history.historyPosition(session.id))?.historyRevision ?? 0,
        anchor: { kind: "turn", turnId: turn.id },
        checkpointId: taken.checkpoint.id,
        checkpointSha: taken.checkpoint.sha,
        nativeSeedId: seed.manifest.id,
        selection,
        gitHead: taken.gitHead,
        reviewBase,
        repositorySeed: repositorySeed.retained,
        observedAt: now,
        nativeObservedAt: now,
        record: { runId: cursor.sealantRunId, seq: cursor.sequence },
      },
    });
  });

  /** A session's own pre-prompt file boundary, including a fork's inherited native prefix. */
  const sealSessionOrigin = Effect.fnUntraced(function* (agent: SessionProcess, fresh: boolean) {
    const session = yield* sessions.byId(agent.sessionId).pipe(Effect.orDie);
    const observations = yield* history.observations(session.id);
    if (observations.some((item) => item.kind === "ready" && item.boundary.anchor.kind !== "turn"))
      return;
    const unavailable = () =>
      history.observe({
        kind: "unavailable",
        sessionId: session.id,
        turnId: null,
        reason: "native_boundary_unknown",
      });
    const local = yield* conversations.listTurns(session.id);
    if (local.some((turn) => turn.providerTurnId !== null || turn.startedAt !== null))
      return yield* unavailable();
    const fork = yield* history.fork(session.id);
    if ((!fresh && fork === null) || agent.sealantRunId === null) return yield* unavailable();
    const selection = turnSelectionOf(session.harness, session.model, session.effort);
    if (selection === null) return yield* unavailable();
    const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    const runId = agent.sealantRunId;
    const run = yield* sessionRuns.bySealantRunId(runId);
    const cursor = { sealantRunId: agent.sealantRunId, sequence: run?.lastSeenSequence ?? 0n };
    yield* Effect.gen(function* () {
      const taken = yield* takeWorktreeSnapshot(
        worktree,
        "turn-boundary",
        session.id,
        cursor,
        true,
      );
      if (taken.gitHead === null) return yield* unavailable();
      const id = TurnBoundaryId.make(`origin-${session.id}`);
      const reviewBase = { sha: worktree.baseSha, ref: worktree.baseRef ?? worktree.baseSha };
      const repositorySeed = yield* sessionRepo.retainHistory({
        id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        captureId: taken.captureId,
        checkpointSha: taken.checkpoint.sha,
        gitHead: taken.gitHead,
        reviewBase,
      });
      const now = new Date(clock.currentTimeMillisUnsafe());
      yield* history.observe({
        kind: "ready",
        boundary: {
          id,
          sessionId: session.id,
          revision: session.historyRevision,
          anchor:
            fork === null
              ? { kind: "threadStart" }
              : { kind: "forkBase", sourceBoundaryId: fork.provenance.sourceBoundaryId },
          checkpointId: taken.checkpoint.id,
          checkpointSha: taken.checkpoint.sha,
          nativeSeedId: fork?.provenance.sourceNativeSeedId ?? null,
          ...(fork === null
            ? {
                originProof: {
                  processId: agent.id,
                  beforeFirstDispatch: true,
                  contextSnapshotId: session.contextSnapshotId,
                },
              }
            : {}),
          selection,
          gitHead: taken.gitHead,
          reviewBase,
          repositorySeed,
          observedAt: now,
          nativeObservedAt: now,
          record: { runId, seq: cursor.sequence },
        },
      });
    }).pipe(Effect.catchCause(() => unavailable()));
  });

  /** A person's own login, as sealant said it stood within the last minute: active only. */
  const activeLogins = new Map<string, number>();

  const ACTIVE_LOGIN_TTL_MS = 60_000;

  /**
   * Why `sender` may not send a turn to `session`'s conversation now (docs/adr/0016, decision
   * 6; ADR 0013), or null. opencode is one person's: shared control is not available for it.
   * In a worktree that runs per person, another person's turn runs on their own login, so one
   * who has not connected the harness's provider, or whose login needs reconnecting, is
   * refused before anything is queued; Mend never falls back to the owner's. The owner's own
   * turns ask nothing more, and with the flag off and nothing recorded nothing is read.
   */
  const steeringRefusalOf = Effect.fnUntraced(function* (
    session: Session,
    sender: string,
  ): Effect.fn.Return<{ readonly words: string; readonly login?: SteererLogin } | null> {
    if (session.ownerUserId === null || sender === session.ownerUserId) return null;
    if (session.harness === "opencode") return { words: OPENCODE_NOT_STEERABLE };
    if (capture === null || !layoutSteps.personPossible()) return null;
    // No hand-over to a process on the sender's own login exists for Antigravity yet: their
    // turn would run on the owner's.
    if (session.harness === "antigravity" && (yield* layoutSteps.mayRunPerson(session.worktreeId)))
      return { words: ANTIGRAVITY_NOT_STEERABLE };
    if (!isConversationHarness(session.harness)) return null;
    if (!(yield* layoutSteps.mayRunPerson(session.worktreeId))) return null;
    const provider = session.harness === "claude" ? "claude" : "codex";
    const key = `${sender}\u0000${provider}`;
    const now = yield* Clock.currentTimeMillis;
    if ((activeLogins.get(key) ?? 0) > now) return null;
    const login = yield* personPlatform.loginOf(sender, provider);
    const name = provider === "claude" ? "Claude" : "Codex";
    switch (login._tag) {
      case "active":
        activeLogins.set(key, now + ACTIVE_LOGIN_TTL_MS);
        return null;
      case "unchosen": {
        const summary = unchosenLoginSummary(provider, login.count);
        return {
          words: `${summary.wordsAndSessionUse} ${summary.remedy}`,
          login: { provider, state: "unchosen" },
        };
      }
      case "missing":
        return {
          words: `Connect ${name} to steer this session. ${connectWay(provider)}`,
          login: { provider, state: "missing" },
        };
      case "invalid":
        return {
          words: `Your ${name} login needs reconnecting. Reconnect ${name} to steer this session. ${connectWay(provider)}`,
          login: { provider, state: "invalid" },
        };
      case "unreachable":
        // The hand-over's own write refuses a login that is not there.
        return null;
    }
  });

  const steeringRefusal = (session: Session, sender: string) =>
    steeringRefusalOf(session, sender).pipe(Effect.map((refused) => refused?.words ?? null));

  /** `steeringRefusal` on a path that fails with the platform's error (a launch, a follow-up). */
  const refuseSteeringAt = (session: Session, author: string | null) =>
    author === null || author === session.ownerUserId
      ? Effect.void
      : steeringRefusal(session, author).pipe(
          Effect.flatMap((refused) =>
            refused === null
              ? Effect.void
              : Effect.fail(new LaunchRefusedError({ reason: "person-login", message: refused })),
          ),
        );

  const forkSelectionFor = Effect.fnUntraced(function* (
    sessionId: SessionId,
    selected: TurnSelection | undefined,
  ) {
    if (selected !== undefined) return selected;
    const fork = yield* history.fork(sessionId);
    if (fork === null || (yield* conversations.listTurns(sessionId)).length > 0) return undefined;
    return (yield* history.boundary(fork.provenance.sourceBoundaryId))?.selection;
  });

  /**
   * Whether a launch may join the session's current workspace rather than replace it: a shell,
   * a Service or a forward still holds it, or (`handedOver`) a mode switch just ended the
   * agent that held it and is starting its successor there. Either way the workspace must be
   * live and not final-flushed.
   */
  const retainedWorkspaceAvailable = Effect.fnUntraced(function* (
    session: Session,
    handedOver = false,
  ) {
    if (session.sealantWorkspaceId === null) return false;
    const supportingLeases = (yield* processes.listLiveForWorkspace(
      session.sealantWorkspaceId,
    )).filter((process) => holdsWorkspace(process.kind) && !isAgentProcessKind(process.kind));
    const forwardLeases = (yield* serviceForwards.listOpen()).filter(
      (forward) => forward.sealantWorkspaceId === session.sealantWorkspaceId,
    );
    if (!handedOver && supportingLeases.length === 0 && forwardLeases.length === 0) {
      return false;
    }
    if (yield* workspaceFinalFlushed(session.worktreeId, session.sealantWorkspaceId)) {
      return false;
    }
    return yield* Effect.gen(function* () {
      const status = yield* sealant.workspaceStatus(session.sealantWorkspaceId ?? "");
      return workspaceIsLive(status);
    }).pipe(Effect.catch(() => Effect.succeed(false)));
  });

  /**
   * Whether the session's AGENT is live — the fold, not the row: a live agent process; a
   * launch in flight (no process row yet); or a run supervised without a process of its own.
   * Shells and Services holding the workspace (`idle`) do not count — a new agent may join
   * them. `workbench` says whether the open workbench shell counts: a launch may replace it
   * (SLNT-167), a resume may not.
   */
  const agentIsLive = Effect.fnUntraced(function* (
    session: Session,
    workbench: "counts" | "replaceable" = "counts",
  ) {
    if (session.settledAt !== null) return false;
    const rows = yield* processes.listForSession(session.id);
    if (
      rows.some(
        (row) => isLiveAgentProcess(row) && (workbench === "counts" || !isWorkbenchShell(row)),
      )
    ) {
      return true;
    }
    // "starting" is a launch in flight only when something was actually launched. A
    // provisioned-but-never-launched session carries the same status (the schema default)
    // with nothing behind it — refusing that would dead-end every provision-then-resume
    // flow (the editor's workbench: create → shell resume → open).
    if (session.status === "starting") {
      return session.sealantWorkspaceId !== null || session.sealantRunId !== null;
    }
    if (session.status === "running" || session.status === "waiting") {
      const activeRun = yield* sessionRuns.activeForSession(session.id);
      return (
        activeRun !== null &&
        !rows.some((process) => process.sealantRunId === activeRun.sealantRunId)
      );
    }
    return false;
  });

  /**
   * What a Stop session of `session` would do to its workspace now (`StopSessionReach`).
   * Running, for another session: a live agent process in the workspace, a launch under way
   * for any session of the worktree (a capture-mode launch joins the executor that holds the
   * worktree, this one), or a turn being queued for a session the workspace holds (a stopped
   * conversation's next message relaunches it there). A launch waiting for the worktree's
   * executor to end is not: keeping the workspace up for it would keep it waiting.
   */
  const stopSessionReachOf = Effect.fnUntraced(function* (session: Session) {
    const workspaceId = session.sealantWorkspaceId;
    if (workspaceId === null) {
      return {
        workspace: "none",
        runningSessions: [],
        services: [],
      } satisfies StopSessionReach;
    }
    const live = yield* processes.listLiveForWorkspace(workspaceId);
    const running = new Set<SessionId>();
    for (const process of live) {
      if (process.sessionId !== session.id && isLiveAgentProcess(process)) {
        running.add(process.sessionId);
      }
    }
    const members = yield* sessions.listForWorktree(session.worktreeId);
    for (const member of members) {
      if (member.id === session.id || sessionScopes.peek(member.id).worktreeWait !== "none")
        continue;
      if (
        launchGate.underWay(member.id) ||
        creatingExecutors.has(member.id) ||
        (member.sealantWorkspaceId === workspaceId && (turnsBeingQueued.get(member.id) ?? 0) > 0)
      ) {
        running.add(member.id);
      }
    }
    // Every Service in the workspace, whichever session declared it: each session the
    // workspace holds, by its row or a live process, live by its attempt or its forward
    // (`serviceIsLive`). An adopted Service has no process, only its forward.
    const liveServices: Array<Service> = [];
    const inWorkspace = new Set([
      session.id,
      ...members
        .filter((member) => member.sealantWorkspaceId === workspaceId)
        .map((member) => member.id),
      ...live.map((row) => row.sessionId),
    ]);
    for (const memberId of inWorkspace) {
      for (const service of yield* services.listForSession(memberId)) {
        if (yield* serviceIsLive(service)) liveServices.push(service);
      }
    }
    const forwards = (yield* serviceForwards.listOpen()).filter(
      (forward) => forward.sealantWorkspaceId === workspaceId,
    );
    const holds = live.some((process) => holdsWorkspace(process.kind) && !isWakeShell(process));
    const runningSessions = live
      .map((process) => process.sessionId)
      .filter((id, index, ids) => running.has(id) && ids.indexOf(id) === index);
    // Launches under way have no row in the workspace yet: after the ones that do.
    for (const id of running) if (!runningSessions.includes(id)) runningSessions.push(id);
    if (runningSessions.length > 0) {
      return {
        workspace: "keeps-running",
        runningSessions,
        services: liveServices,
      } satisfies StopSessionReach;
    }
    if (!holds && forwards.length === 0 && liveServices.length === 0) {
      return {
        workspace: "none",
        runningSessions: [],
        services: [],
      } satisfies StopSessionReach;
    }
    return {
      workspace: "stops",
      runningSessions: [],
      services: liveServices,
    } satisfies StopSessionReach;
  });

  /**
   * Mode switch, the history half: land the newest same-harness agent's
   * native transcript (harvested to `transcript.native`) as durable
   * conversation turns past the ingest cursor. Never blocks the switch —
   * live turns still work with missing history, and the transcript view
   * keeps the full record either way.
   */
  const backfillNativeHistory = Effect.fn("SessionEngine.backfillNativeHistory")(function* (
    session: Session,
    sourceAgent: SessionProcess | null,
  ) {
    if (sourceAgent === null || sourceAgent.harness === null) return;
    const refreshed = yield* processes.byId(sourceAgent.id);
    const providerSessionId =
      refreshed?.providerSessionId ?? sourceAgent.providerSessionId ?? session.providerSessionId;
    if (providerSessionId === null) return;
    const project = yield* projects.byId(session.projectId);
    const transcriptPath = path.join(
      processStatePathOf(project.storePath, session.id, sourceAgent.id),
      "transcript.native",
    );
    const native = yield* Effect.promise(() =>
      fs.readFile(transcriptPath, "utf8").catch(() => null),
    );
    if (native === null || native === "") return;
    const cursor = yield* sessions.nativeIngestCursor(session.id);
    const parsed = backfillFromNative(sourceAgent.harness, providerSessionId, native, cursor);
    if (parsed === null) return;
    const landed = yield* conversations.backfillConversation(
      session.id,
      sourceAgent.id,
      parsed.turns,
    );
    yield* sessions.setNativeIngestCursor(session.id, parsed.cursor);
    yield* Effect.logInfo("session engine: native history backfilled").pipe(
      Effect.annotateLogs({
        sessionId: session.id,
        processId: sourceAgent.id,
        turns: landed,
      }),
    );
  });

  const probeConversation = Effect.fnUntraced(function* (
    session: Session,
    conversation: SessionProcess,
  ) {
    const lineage = new Set([
      conversation.id,
      ...(conversation.providerSessionId === null
        ? []
        : (yield* processes.listForSession(session.id))
            .filter((row) => row.providerSessionId === conversation.providerSessionId)
            .map((row) => row.id)),
    ]);
    const turns = yield* conversations.listTurns(session.id);
    if (!turns.some((turn) => turn.status === "completed" && lineage.has(turn.processId))) {
      return yield* nothingToContinue();
    }
    const harness = conversation.harness ?? session.harness;
    const pattern = HARNESS_STATE[harness]?.liveTranscript ?? null;
    if (pattern === null) return yield* nothingToContinue();
    if (capture !== null) {
      if (yield* workspaceFinalFlushed(session.worktreeId, conversation.sealantWorkspaceId)) {
        return yield* new ModeSwitchFailedError({
          reason: "capture-unavailable",
          message:
            "The executor is saving its last state and starts nothing more · nothing was stopped",
        });
      }
      if (
        !(yield* flushBeforeHarvest(session, conversation.sealantWorkspaceId, "mode switch check"))
      ) {
        return yield* new ModeSwitchFailedError({
          reason: "capture-incomplete",
          message:
            "The conversation's latest state was not captured · nothing was stopped · try again",
        });
      }
    }
    const saved =
      capture === null
        ? yield* readLiveTranscript(
            harnessHomePathOf((yield* projects.byId(session.projectId)).storePath, session.id),
            harness,
            session.id,
            conversation.providerSessionId,
          ).pipe(
            Effect.map((found) =>
              found === null
                ? null
                : {
                    providerSessionId: found.providerSessionId,
                    byKnownId: found.byKnownId,
                    size: found.text.length,
                  },
            ),
            Effect.mapError(savedStateUnreadable),
          )
        : yield* inOneReadPass(capturedTranscriptRead(session, conversation, pattern)).pipe(
            Effect.mapError(savedStateUnreadable),
          );
    if (
      saved === null ||
      saved.size === 0 ||
      saved.providerSessionId === null ||
      (conversation.providerSessionId !== null && !saved.byKnownId)
    ) {
      return yield* nothingToContinue();
    }
    return { providerSessionId: saved.providerSessionId };
  });

  const capturedTranscriptRead = Effect.fnUntraced(function* (
    session: Session,
    conversation: SessionProcess,
    pattern: RegExp,
  ) {
    if (capture === null) return null;
    const blobs = capture.blobs;
    const home = yield* capturedHomeOf(session, conversation);
    if (home === null) return null;
    const selected = yield* capturedTranscriptIn(
      session,
      conversation.providerSessionId,
      home,
      pattern,
      blobs,
    );
    if (selected === null) return null;
    const unreadable = (cause: unknown) =>
      new HarnessStateIOError({
        sessionId: session.id,
        operation: "read-transcript",
        path: selected.file.path,
        message: `Could not read the captured ${home.harness} transcript for session ${session.id}.`,
        cause,
      });
    const stream = yield* readCaptureFile(home.manifest, "workspace", selected.file.path).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.mapError(unreadable),
    );
    const size = yield* Effect.tryPromise({
      try: async () => {
        let read = 0;
        for await (const chunk of stream) read += Buffer.byteLength(chunk);
        return read;
      },
      catch: unreadable,
    });
    return {
      providerSessionId: home.shape.providerSessionId(selected.file.path),
      byKnownId: selected.byKnownId,
      size,
    };
  });

  const sharedConversationIn = (sessionId: SessionId, agents: ReadonlyArray<SessionProcess>) =>
    layoutSteps.personPossible() &&
    agents.some((agent) => agent.kind === "agent-protocol" && agent.runsAs !== null)
      ? harnessLayouts.sharedConversationOf(sessionId).pipe(Effect.map((held) => held !== null))
      : Effect.succeed(false);

  const letGoForSwitch = Effect.fnUntraced(function* (
    { session, ahead }: SwitchStep,
    agent: SessionProcess,
    to: "protocol" | "pty",
    shared: boolean,
  ) {
    if (agent.kind === "agent-protocol" && agent.runsAs !== null) {
      // A person's conversation follows the waiting rule (docs/adr/0016, decision 6): its
      // process finishes its own work first, nothing is killed, and its open turns are not
      // cancelled; queued ones wait for the conversation's next process.
      yield* protocolHost.awaitQuiescent(agent.id);
      // A once-shared conversation is taken from the agent this ends once that agent has
      // finished its work and before it is detached: the next process, in either mode, starts
      // in the conversation home on this take, and no other start lands in the gap (review of
      // mend#572, P2-3).
      if (shared && ahead.fence === null) {
        const launchId = yield* executorLaunchIdOf(session, agent.sealantWorkspaceId);
        if (launchId !== null) {
          ahead.fence = yield* takeConversation(session.id, launchId, agent.id).pipe(
            // A waiting turn's hand-over took it first: said, in words (review 2, P3-1).
            Effect.catch((error) =>
              Effect.gen(function* () {
                const waiting = conversationWaits.get(session.id) ?? null;
                if (
                  !(error instanceof SessionBusyError && error.reason === "conversation-held") ||
                  waiting === null
                ) {
                  return yield* Effect.fail(error);
                }
                const nameOf = yield* namesFor(session.id).pipe(
                  Effect.orElseSucceed(() => (id: string) => id),
                );
                return yield* new SessionBusyError({
                  reason: "conversation-held",
                  message: `${nameOf(waiting.sender)}'s waiting turn took the conversation first, so it was not taken over. Try again once that turn has run.`,
                  cause: error,
                });
              }),
            ),
          );
        }
      }
      yield* protocolHost.detachForHandOver(agent.id, to === "protocol");
    } else if (agent.kind === "agent-protocol") {
      yield* protocolHost.detach(agent.id);
      yield* conversations.cancelOpenForProcess(agent.id);
    }
  });

  /** A Service holds its workspace while its attempt runs or its forward is open. */
  const serviceIsLive = Effect.fnUntraced(function* (service: Service) {
    const attempt =
      service.currentAttemptId === null ? null : yield* processes.byId(service.currentAttemptId);
    if (attempt !== null && attempt.exitedAt === null) return true;
    const forward =
      service.currentForwardId === null
        ? null
        : yield* serviceForwards.byId(service.currentForwardId);
    return forward !== null && (forward.state === "binding" || forward.state === "bound");
  });
  return {
    serviceIsLive,
    OWNERS_PROCESS_ONLY,
    STEERED_AFTER_SHARING_OFF,
    recordConversationWait,
    failedHandOvers,
    activeLogins,
    steeringRefusal,
    namesFor,
    sealSessionOrigin,
    reloginAfterFailure,
    sayForeignReasoning,
    sealTurnBoundary,
    refuseSteeringAt,
    retainedWorkspaceAvailable,
    forkSelectionFor,
    agentIsLive,
    stopSessionReachOf,
    letGoForSwitch,
    probeConversation,
    sharedConversationIn,
    backfillNativeHistory,
    steeringRefusalOf,
    conversationWaits,
  };
});

/** What ConversationState offers the rest of the engine. */
export interface ConversationStateShape {
  readonly serviceIsLive: (service: Service) => Effect.Effect<boolean, never, never>;
  readonly OWNERS_PROCESS_ONLY: string;
  readonly STEERED_AFTER_SHARING_OFF: string;
  readonly recordConversationWait: (
    wait: HostedConversationWait | null,
    sessionId: SessionId,
  ) => Effect.Effect<void, never, never>;
  readonly failedHandOvers: Map<string, { readonly at: number; readonly words: string }>;
  readonly activeLogins: Map<string, number>;
  readonly steeringRefusal: (
    session: Session,
    sender: string,
  ) => Effect.Effect<string | null, never, never>;
  readonly namesFor: (
    sessionId: SessionId,
  ) => Effect.Effect<
    (userId: string | null) => string,
    SessionNotFoundError | ProjectNotFoundError,
    never
  >;
  readonly sealSessionOrigin: (
    agent: SessionProcess,
    fresh: boolean,
  ) => Effect.Effect<void, never, never>;
  readonly reloginAfterFailure: (agentProcess: SessionProcess) => Effect.Effect<void>;
  readonly sayForeignReasoning: (
    turn: AgentTurn,
    agentProcess: SessionProcess,
  ) => Effect.Effect<
    void,
    SessionNotFoundError | ProjectNotFoundError | AgentTurnNotFoundError,
    never
  >;
  readonly sealTurnBoundary: (
    session: Session,
    agent: SessionProcess,
    turn: AgentTurn,
    native:
      | {
          readonly cutoff:
            | {
                readonly provider: "codex";
                readonly threadId: string;
                readonly throughTurnId: string;
                readonly historyMode: "legacy" | "paginated";
              }
            | {
                readonly provider: "claude";
                readonly sessionId: string;
                readonly throughMessageId: string;
              };
          readonly providerVersion: string;
        }
      | undefined,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
  ) => Effect.Effect<void, never, never>;
  readonly refuseSteeringAt: (
    session: Session,
    author: string | null,
  ) => Effect.Effect<void, LaunchRefusedError, never>;
  readonly retainedWorkspaceAvailable: (
    session: Session,
    handedOver?: boolean,
  ) => Effect.Effect<boolean, never, never>;
  readonly forkSelectionFor: (
    sessionId: SessionId,
    selected:
      | {
          readonly harness: "codex" | "claude" | "antigravity";
          readonly model: string | null;
          readonly effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | null;
          readonly interactionMode: "default" | "plan";
          readonly permissionMode?: "bypass" | "ask";
          readonly speed?: "standard" | "fast";
        }
      | undefined,
  ) => Effect.Effect<
    | {
        readonly harness: "codex" | "claude" | "antigravity";
        readonly model: string | null;
        readonly effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | null;
        readonly interactionMode: "default" | "plan";
        readonly permissionMode?: "bypass" | "ask";
        readonly speed?: "standard" | "fast";
      }
    | undefined,
    never,
    never
  >;
  readonly agentIsLive: (
    session: Session,
    workbench?: "counts" | "replaceable" | undefined,
  ) => Effect.Effect<boolean, never, never>;
  readonly stopSessionReachOf: (
    session: Session,
  ) => Effect.Effect<
    | { workspace: "none"; runningSessions: never[]; services: never[] }
    | { workspace: "keeps-running"; runningSessions: SessionId[]; services: Service[] }
    | { workspace: "stops"; runningSessions: never[]; services: Service[] },
    never,
    never
  >;
  readonly letGoForSwitch: (
    args_0: SwitchStep,
    agent: SessionProcess,
    to: "protocol" | "pty",
    shared: boolean,
  ) => Effect.Effect<void, SessionBusyError, never>;
  readonly probeConversation: (
    session: Session,
    conversation: SessionProcess,
  ) => Effect.Effect<
    { providerSessionId: string },
    ProjectNotFoundError | ModeSwitchFailedError,
    never
  >;
  readonly sharedConversationIn: (
    sessionId: SessionId,
    agents: ReadonlyArray<SessionProcess>,
  ) => Effect.Effect<boolean, never, never>;
  readonly backfillNativeHistory: (
    session: Session,
    sourceAgent: SessionProcess | null,
  ) => Effect.Effect<void, ProjectNotFoundError, never>;
  readonly steeringRefusalOf: (
    session: Session,
    sender: string,
  ) => Effect.Effect<
    { readonly words: string; readonly login?: SteererLogin } | null,
    never,
    never
  >;
  readonly conversationWaits: Map<SessionId, ConversationWait>;
}

/**
 * The conversation's own bookkeeping: waits, foreign reasoning, steering refusals, mode-switch
 * probes and live readings of an agent.
 */
export class ConversationState extends Context.Service<ConversationState, ConversationStateShape>()(
  "@mend/sessions/engine/ConversationState",
) {
  static readonly make: Effect.Effect<
    ConversationStateShape,
    never,
    ConversationStateRequirementsNoDeps
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    ConversationState,
    never,
    ConversationStateRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<ConversationState, never, ConversationStateRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          ExecutorLayouts.layer,
          Checkpoints.layer,
          CapturedHomes.layer,
          Harvests.layer,
          WorkspaceProvisioning.layer,
        ),
      ),
    );
}
