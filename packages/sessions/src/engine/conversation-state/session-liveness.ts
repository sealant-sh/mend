import type { WorktreesRepo } from "@mend/db";
import {
  type ProjectNotFoundError,
  SessionListsRepo,
  ConversationTurnsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  ServiceForwardsRepo,
  ServicesRepo,
  SharedConversationsRepo,
  type UserGitAuthorRepo,
  type AgentMemoryRepo,
  type SessionHistoryRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type OrganizationSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionCaptureDrainsRepo,
  type SessionLifecycleRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionsRepo,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  type SessionProcess,
  type Session,
  holdsWorkspace,
  isAgentProcessKind,
  isLiveAgentProcess,
  type Service,
  isWakeShell,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import { BlobStore, harnessHomePathOf, readCaptureFile, type DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_STATE, readLiveTranscript, HarnessStateIOError } from "../../harness-state.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { workspaceIsLive } from "../capture.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import {
  nothingToContinue,
  savedStateUnreadable,
  isWorkbenchShell,
} from "../conversation-state.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { Harvests } from "../executors/harvests.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { ModeSwitchFailedError } from "../refusals.ts";
import { type StopSessionReach } from "../service.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What is live in a session: its agent, its Services, a retained workspace, its conversation's state, and what a Stop would reach. */
export interface SessionLivenessShape {
  /** A Service holds its workspace while its attempt runs or its forward is open. */
  readonly serviceIsLive: (service: Service) => Effect.Effect<boolean>;
  /**
   * The hand-over of decision 6: the conversation's process stops and its next one starts in
   * the same workspace as `sender`, on their own login, resuming the same conversation (its
   * own file, never a fork). The seed is staged while the old process stops; the new process
   * takes the conversation's queued turns.
   */
  /** A hand-over that failed after its stop, per session and sender (review 2, P3-3). */
  readonly failedHandOvers: Map<string, { readonly at: number; readonly words: string }>;
  /**
   * Whether a launch may join the session's current workspace rather than replace it: a shell,
   * a Service or a forward still holds it, or (`handedOver`) a mode switch just ended the
   * agent that held it and is starting its successor there. Either way the workspace must be
   * live and not final-flushed.
   */
  readonly retainedWorkspaceAvailable: (
    session: Session,
    handedOver?: boolean,
  ) => Effect.Effect<boolean>;
  /**
   * Whether the session's AGENT is live — the fold, not the row: a live agent process; a
   * launch in flight (no process row yet); or a run supervised without a process of its own.
   * Shells and Services holding the workspace (`idle`) do not count — a new agent may join
   * them. `workbench` says whether the open workbench shell counts: a launch may replace it
   * (SLNT-167), a resume may not.
   */
  readonly agentIsLive: (
    session: Session,
    workbench?: "counts" | "replaceable",
  ) => Effect.Effect<boolean>;
  /**
   * What a Stop session of `session` would do to its workspace now (`StopSessionReach`).
   * Running, for another session: a live agent process in the workspace, a launch under way
   * for any session of the worktree (a capture-mode launch joins the executor that holds the
   * worktree, this one), or a turn being queued for a session the workspace holds (a stopped
   * conversation's next message relaunches it there). A launch waiting for the worktree's
   * executor to end is not: keeping the workspace up for it would keep it waiting.
   */
  readonly stopSessionReachOf: (
    session: Session,
  ) => Effect.Effect<
    | { workspace: "none"; runningSessions: never[]; services: never[] }
    | { workspace: "keeps-running"; runningSessions: SessionId[]; services: Service[] }
    | { workspace: "stops"; runningSessions: never[]; services: Service[] }
  >;
  readonly probeConversation: (
    session: Session,
    conversation: SessionProcess,
  ) => Effect.Effect<{ providerSessionId: string }, ProjectNotFoundError | ModeSwitchFailedError>;
  readonly sharedConversationIn: (
    sessionId: SessionId,
    agents: ReadonlyArray<SessionProcess>,
  ) => Effect.Effect<boolean>;
}

/** What is live in a session: its agent, its Services, a retained workspace, its conversation's state, and what a Stop would reach. */
export class SessionLiveness extends Context.Service<SessionLiveness, SessionLivenessShape>()(
  "@mend/sessions/engine/conversation-state/SessionLiveness",
) {
  static readonly make: Effect.Effect<
    SessionLivenessShape,
    never,
    | SessionScopeRegistry
    | SealantPlatformServices
    | SessionRunsRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | ExecutorIdentity
    | SessionGates
    | LaunchRegistry
    | ExecutorLayouts
    | CapturedHomes
    | Harvests
    | SharedConversationsRepo
    | SessionListsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const conversations = yield* ConversationTurnsRepo;
    const sessions = yield* SessionListsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const projectRepositories = yield* ProjectRepositories;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { capture } = yield* SessionPrincipals;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { launchGate } = yield* SessionGates;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { layoutSteps, turnsBeingQueued } = yield* ExecutorLayouts;
    const { capturedHomeOf, inOneReadPass, capturedTranscriptIn } = yield* CapturedHomes;
    const { flushBeforeHarvest } = yield* Harvests;

    /**
     * The hand-over of decision 6: the conversation's process stops and its next one starts in
     * the same workspace as `sender`, on their own login, resuming the same conversation (its
     * own file, never a fork). The seed is staged while the old process stops; the new process
     * takes the conversation's queued turns.
     */
    /** A hand-over that failed after its stop, per session and sender (review 2, P3-3). */
    const failedHandOvers = new Map<string, { readonly at: number; readonly words: string }>();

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
        const status = yield* sealantWorkspaces.workspaceStatus(session.sealantWorkspaceId ?? "");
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
      const turns = yield* conversations.listTurns(session.id).pipe(Effect.orDie);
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
          !(yield* flushBeforeHarvest(
            session,
            conversation.sealantWorkspaceId,
            "mode switch check",
          ))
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
              harnessHomePathOf(
                (yield* projectRepositories.firstOf(session.projectId)).storePath,
                session.id,
              ),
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

    return SessionLiveness.of({
      serviceIsLive,
      failedHandOvers,
      retainedWorkspaceAvailable,
      agentIsLive,
      stopSessionReachOf,
      probeConversation,
      sharedConversationIn,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionLiveness,
    never,
    | SessionScopeRegistry
    | SealantPlatformServices
    | SessionRunsRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | ExecutorIdentity
    | SessionGates
    | LaunchRegistry
    | ExecutorLayouts
    | CapturedHomes
    | Harvests
    | SharedConversationsRepo
    | SessionListsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionLiveness,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | CaptureDrainPolicy
    | UserGitAuthorRepo
    | ServicesRepo
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | ServiceForwardsRepo
    | SessionRepository
    | SessionRunsRepo
    | (
        | SessionListsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationMembersRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorIdentity.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          ExecutorLayouts.layer,
          SessionPrincipals.layer,
          Harvests.layer,
          CapturedHomes.layer,
        ),
      ),
    ),
  );
}
