import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { WorktreesRepo } from "@mend/db";
import {
  SessionListsRepo,
  AgentMemoryRepo,
  AgentMemoryHomesRepo,
  type OrganizationSettingsRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type SessionChannelTokensRepo,
  type SessionProcessesRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type HarnessLayoutsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionsRepo,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Project,
  type Session,
  type HistoryAdmissionRefusedError,
  sessionRootOf,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  type WorkspaceRef,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import { harnessHomePathOf, type DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Clock, Context, Layer, type Scope } from "effect";

import {
  planAgentMemory,
  AGENT_MEMORY_DELIVERED,
  materializeAgentMemory,
  deliverAgentMemoryExec,
  parseAgentMemoryOutcomes,
  mapAgentMemoryPlan,
  agentMemoryHandoverKeptDir,
  handOverAgentMemoryExec,
  type AgentMemoryDeliveryError,
} from "../../agent-memory.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { personSavedPathOf, personMemoryInPlace } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { WorkspaceFileError } from "../../workspace-files.ts";
import { CHECKPOINT_FLUSH_TIMEOUT } from "../capture.ts";
import { AgentMemoryMarks } from "../capture/agent-memory-marks.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { AgentMemoryReads } from "../executors/agent-memory-reads.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { type PersonDelivery } from "./person-in-executor.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/** What one memory delivery did, counted; a file it could not place is said by name. */
const logAgentMemoryDelivered = (
  sessionId: SessionId,
  outcomes: ReadonlyArray<{ readonly outcome: string; readonly path: string }>,
) => {
  const count = (outcome: string) => outcomes.filter((item) => item.outcome === outcome).length;
  return outcomes.length === 0
    ? Effect.void
    : Effect.logInfo("session engine: agent memory · delivered").pipe(
        Effect.annotateLogs({
          sessionId,
          written: count("written"),
          unchanged: count("unchanged"),
          leftAsTheSessionHasIt: count("left"),
          keptAside: count("kept"),
          errors: outcomes
            .filter((item) => item.outcome === "error")
            .map((item) => item.path)
            .join(", "),
        }),
      );
};

/** A hand-over that could not finish: the launch fails rather than start on another's memory. */
const notHandedOver = (message: string, cause: unknown) =>
  new LaunchStepFailedError({
    reason: "agent-memory-not-handed-over",
    message: message,
    cause: cause,
  });

/** Agent memory: delivered into a workspace for its agents, and handed over from an executor before it ends. */
export interface AgentMemoryDeliveryShape {
  /**
   * Capture mode: the worktree's home is handed to the person launching this executor before
   * any of their memory goes in (docs/adr/0009). The home holds whatever the worktree's last
   * executor left: the memory of the person the server recorded for it (`agent_memory_homes`,
   * which outlives the session rows). The launcher's own home costs a few database reads and
   * one write, and nothing in the executor. When it was someone else's, or nobody's the server
   * can name:
   * - the home is first read back into the previous person's memory, so what they learned and
   *   had not saved yet reaches them. Nobody the server cannot name is credited;
   * - then every memory path moves to `.mend/agent-memory-kept/<stamp>-handover-…`, never
   *   deleted, and the owner record names the new person, written even when the home held
   *   nothing;
   * - then the server records the home as the launcher's, pending, before any delivery step
   *   that can fail, and forces a capture of the moved home off the launch path. The record
   *   counts once this executor's first caught-up flush after the move has placed it and a
   *   capture of its epoch at that position is on the chain (`recordedHomeOf`). An executor
   *   lost before that leaves the previous home recorded, as the restored head holds it.
   *
   * Load-bearing, as pi's profile is: a hand-over that cannot finish fails the launch rather
   * than start an agent on another person's memory. A join waits while it runs
   * (`awaitWorktreeHolder`). A worktree the server recorded nothing for (executors launched
   * before the record): its latest executor that ran a process, else its other sessions, all
   * the launcher's or all one other person's.
   */
  readonly handOverAgentMemory: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<void, SealantPlatformError | LaunchStepFailedError>;
  /**
   * The owner's agent memory for the project (`agent-memory.ts`, docs/adr/0009), into the
   * session's harness home after the relocation: host-side in the co-located store, through
   * exec in capture mode. Best-effort: an agent without it still starts.
   *
   * In capture mode another person's memory never reaches it: `handOverAgentMemory` has
   * already moved it aside. An image without node cannot run the program; that is said once
   * per image, and its later launches stage nothing.
   */
  readonly deliverAgentMemory: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonDelivery,
  ) => Effect.Effect<
    void,
    | SealantPlatformError
    | WorkspaceFileError
    | AgentMemoryDeliveryError
    | HistoryAdmissionRefusedError
  >;
}

/** Agent memory: delivered into a workspace for its agents, and handed over from an executor before it ends. */
export class AgentMemoryDelivery extends Context.Service<
  AgentMemoryDelivery,
  AgentMemoryDeliveryShape
>()("@mend/sessions/engine/provisioning/AgentMemoryDelivery") {
  static readonly make: Effect.Effect<
    AgentMemoryDeliveryShape,
    never,
    | WorkspaceFiles
    | Scope.Scope
    | SealantPlatformServices
    | SessionPrincipals
    | AgentMemoryMarks
    | ExecutorIdentity
    | CaptureObservations
    | ExecutorPickups
    | AgentMemoryReads
    | CapturedHomes
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionListsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionListsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const agentMemory = yield* AgentMemoryRepo;
    const agentMemoryHomes = yield* AgentMemoryHomesRepo;
    const { capture } = yield* SessionPrincipals;
    const { nodelessImages, memoryHandovers } = yield* AgentMemoryMarks;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { observeCaptureFlush } = yield* CaptureObservations;
    const { execAsPerson } = yield* ExecutorPickups;
    const { recordedHomeOf, latestExecutorOf, agentMemoryFromCapture, creditAgentMemory } =
      yield* AgentMemoryReads;
    const { inOneReadPass } = yield* CapturedHomes;

    /**
     * The owner's agent memory for the project (`agent-memory.ts`, docs/adr/0009), into the
     * session's harness home after the relocation: host-side in the co-located store, through
     * exec in capture mode. Best-effort: an agent without it still starts.
     *
     * In capture mode another person's memory never reaches it: `handOverAgentMemory` has
     * already moved it aside. An image without node cannot run the program; that is said once
     * per image, and its later launches stage nothing.
     */
    const deliverAgentMemory = Effect.fn("SessionEngine.deliverAgentMemory")(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      /**
       * A person's own memory, into their own saved directory `P` (where `R`'s memory links lead,
       * and where Codex keeps its summary database), as them (docs/adr/0016, decision 9).
       */
      as?: PersonDelivery,
    ) {
      if (as !== undefined) return yield* deliverPersonMemory(session, project, workspace, as);
      if (session.ownerUserId === null) return;
      const stored = yield* agentMemory.forLaunch(session.ownerUserId, project.id);
      const plan = planAgentMemory(stored, new Date(clock.currentTimeMillisUnsafe()));
      if (capture === null) {
        const repository = yield* projectRepositories.ofProject(project);
        const home = harnessHomePathOf(repository.storePath, session.id);
        // Nothing stored and nothing delivered before: nothing to write, not even a record.
        const deliveredBefore = yield* Effect.promise(() =>
          fs.access(path.join(home, AGENT_MEMORY_DELIVERED)).then(
            () => true,
            () => false,
          ),
        );
        if (stored.length === 0 && !deliveredBefore) return;
        yield* logAgentMemoryDelivered(
          session.id,
          yield* materializeAgentMemory(home, plan, session.ownerUserId),
        );
        return;
      }
      const home = HARNESS_HOME_MOUNT_PATH;
      const image =
        session.workspaceImage === null
          ? "the default image"
          : JSON.stringify(session.workspaceImage);
      // Nothing staged where the program cannot run: staged files would stay in the shared home.
      if (nodelessImages.has(image)) return;
      if (stored.length === 0) {
        const before = yield* sealantProcesses.exec(workspace.id, [
          "cat",
          path.posix.join(home, AGENT_MEMORY_DELIVERED),
        ]);
        if (before.exitCode !== 0) return;
      }
      yield* writeWorkspaceFiles(
        session,
        workspace,
        plan.staged.map((file) => ({
          path: path.posix.join(home, file.path),
          bytes: file.bytes,
        })),
      );
      const delivered = yield* sealantProcesses.exec(
        workspace.id,
        deliverAgentMemoryExec(home, plan, session.ownerUserId),
      );
      // `sh` says 127 for a command it cannot find: an image without node. What was staged for
      // the program goes, so this person's memory does not stay in the worktree's home.
      if (delivered.exitCode === 127) {
        yield* sealantProcesses
          .exec(workspace.id, ["rm", "-rf", path.posix.join(home, ".mend/agent-memory-incoming")])
          .pipe(Effect.ignore({ log: "Warn", message: "session engine: exec failed; skipped" }));
        if (!nodelessImages.has(image)) {
          nodelessImages.add(image);
          yield* Effect.logInfo(
            "session engine: agent memory not delivered · the image has no node · said once per image",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, image }));
        }
        return;
      }
      yield* logAgentMemoryDelivered(session.id, parseAgentMemoryOutcomes(delivered.stdout));
      if (delivered.exitCode !== 0) {
        return yield* new WorkspaceFileError({
          path: home,
          message: `exit ${delivered.exitCode}: ${delivered.stderr.trim()}`,
        });
      }
    });

    /**
     * A person's memory for the project into their saved directory `P` (docs/adr/0016, decision
     * 9): Claude's and Codex's memory folders where `R` links to them, Codex's summary database
     * in `P/codex-db` (`CODEX_SQLITE_HOME`), Mend's record and kept files in `P/.mend-saved`
     * (`personSavedPathOf`), as the person. No hand-over and no owner record: `P` is theirs.
     */
    const deliverPersonMemory = Effect.fn("SessionEngine.deliverPersonMemory")(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      as: PersonDelivery,
    ) {
      const stored = yield* agentMemory.forLaunch(as.person.accountId, project.id);
      // Nothing stored and nothing delivered before: nothing to write, not even a record.
      if (stored.length === 0 && (as.records.get("memory-delivered") ?? null) === null) return;
      const plan = mapAgentMemoryPlan(
        planAgentMemory(stored, new Date(clock.currentTimeMillisUnsafe())),
        personSavedPathOf,
      );
      // Already in `P` as stored, from their earlier start in this executor: nothing to stage or
      // run (a same-person join of a live executor).
      if (personMemoryInPlace(plan.list, as.records)) {
        return yield* Effect.logInfo("session engine: agent memory · already in place").pipe(
          Effect.annotateLogs({ sessionId: session.id, files: stored.length }),
        );
      }
      const home = as.places.saved;
      yield* writeWorkspaceFiles(
        session,
        workspace,
        plan.staged.map((file) => ({
          path: path.posix.join(home, file.path),
          bytes: file.bytes,
        })),
        "workspace-files",
        as,
      );
      const delivered = yield* execAsPerson(
        workspace,
        as,
        deliverAgentMemoryExec(home, plan, "", {
          incoming: plan.incoming,
          record: personSavedPathOf(AGENT_MEMORY_DELIVERED),
        }),
      );
      // `sh` says 127 for a command it cannot find: an image without node. What was staged goes.
      if (delivered.exitCode === 127) {
        yield* execAsPerson(workspace, as, [
          "rm",
          "-rf",
          path.posix.join(home, plan.incoming),
        ]).pipe(
          Effect.ignore({ log: "Warn", message: "session engine: exec as person failed; skipped" }),
        );
        yield* Effect.logInfo(
          "session engine: agent memory not delivered · the image has no node",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, person: as.person.name }));
        return;
      }
      yield* logAgentMemoryDelivered(session.id, parseAgentMemoryOutcomes(delivered.stdout));
      if (delivered.exitCode !== 0) {
        return yield* new WorkspaceFileError({
          path: home,
          message: `exit ${delivered.exitCode}: ${delivered.stderr.trim()}`,
        });
      }
    });

    /**
     * Capture mode: the worktree's home is handed to the person launching this executor before
     * any of their memory goes in (docs/adr/0009). The home holds whatever the worktree's last
     * executor left: the memory of the person the server recorded for it (`agent_memory_homes`,
     * which outlives the session rows). The launcher's own home costs a few database reads and
     * one write, and nothing in the executor. When it was someone else's, or nobody's the server
     * can name:
     * - the home is first read back into the previous person's memory, so what they learned and
     *   had not saved yet reaches them. Nobody the server cannot name is credited;
     * - then every memory path moves to `.mend/agent-memory-kept/<stamp>-handover-…`, never
     *   deleted, and the owner record names the new person, written even when the home held
     *   nothing;
     * - then the server records the home as the launcher's, pending, before any delivery step
     *   that can fail, and forces a capture of the moved home off the launch path. The record
     *   counts once this executor's first caught-up flush after the move has placed it and a
     *   capture of its epoch at that position is on the chain (`recordedHomeOf`). An executor
     *   lost before that leaves the previous home recorded, as the restored head holds it.
     *
     * Load-bearing, as pi's profile is: a hand-over that cannot finish fails the launch rather
     * than start an agent on another person's memory. A join waits while it runs
     * (`awaitWorktreeHolder`). A worktree the server recorded nothing for (executors launched
     * before the record): its latest executor that ran a process, else its other sessions, all
     * the launcher's or all one other person's.
     */
    const handOverAgentMemory = Effect.fn("SessionEngine.handOverAgentMemory")(
      function* (session: Session, workspace: WorkspaceRef) {
        if (capture === null) return;
        const owner = session.ownerUserId;
        // Pending until a caught-up flush of this executor places it and its capture is saved.
        const epoch = (yield* capture.chains.leaseOf(sessionRootOf(session)))?.epoch ?? null;
        const recordHome =
          epoch === null
            ? Effect.logWarning(
                "session engine: agent memory · the hand-over was not recorded · no lease",
              ).pipe(Effect.annotateLogs({ sessionId: session.id }))
            : agentMemoryHomes.recordPendingHome(
                session.worktreeId,
                { userId: owner, sessionId: session.id, workspaceId: workspace.id },
                epoch,
              );
        const recorded = yield* recordedHomeOf(session.worktreeId);
        let from: { readonly userId: string | null; readonly sessionId: string | null } | null =
          recorded?.settled ??
          (yield* latestExecutorOf(session.worktreeId, recorded?.pendingWorkspaceId ?? null));
        if (from === null) {
          const others = (yield* sessions.listForWorktree(session.worktreeId)).filter(
            (member) => member.id !== session.id,
          );
          const owners = new Set(others.map((member) => member.ownerUserId));
          const [only] = others;
          from =
            owners.size === 0
              ? { userId: owner, sessionId: session.id }
              : owners.size === 1 && only !== undefined
                ? { userId: only.ownerUserId, sessionId: only.id }
                : null;
        }
        if (owner !== null && from?.userId === owner) return yield* recordHome;
        let credited: string | null = null;
        if (from !== null && from.userId !== null) {
          const read = yield* inOneReadPass(agentMemoryFromCapture(session)).pipe(
            Effect.mapError((error) =>
              notHandedOver(
                `the previous person's memory in this worktree could not be read: ${error.message}`,
                error,
              ),
            ),
          );
          if (read !== null) {
            yield* creditAgentMemory(
              from.userId,
              from.sessionId ?? `handover:${session.id}`,
              session.projectId,
              read,
            ).pipe(
              Effect.mapError((error) =>
                notHandedOver(
                  `the previous person's memory in this worktree could not be saved for them: ${String(error)}`,
                  error,
                ),
              ),
            );
            credited = from.userId;
          }
        }
        const kept = agentMemoryHandoverKeptDir(new Date(clock.currentTimeMillisUnsafe()));
        const result = yield* sealantProcesses.exec(
          workspace.id,
          handOverAgentMemoryExec(HARNESS_HOME_MOUNT_PATH, kept, owner ?? ""),
        );
        if (result.exitCode !== 0) {
          return yield* notHandedOver(
            `another person's memory in this worktree could not be moved aside: exit ${result.exitCode}: ${result.stderr.trim()}`,
            null,
          );
        }
        yield* recordHome;
        // A capture of the moved home, forced off the launch path: its caught-up answer places
        // the record (`observeCaptureFlushFenced`), and so does any later one of this executor.
        // Never a capture staged before the move.
        yield* forkSealantBackground(
          workspaceFinalFlushed(session.worktreeId, SealantWorkspaceId.make(workspace.id)).pipe(
            Effect.flatMap((ending) =>
              // An executor sent its final flush admits no other; that final places the record.
              ending
                ? Effect.void
                : observeCaptureFlush(
                    session,
                    workspace,
                    "agent memory hand-over",
                    CHECKPOINT_FLUSH_TIMEOUT,
                    "suspend",
                  ),
            ),
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: agent memory · forced capture failed").pipe(
                Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
              ),
            ),
          ),
          scope,
        );
        yield* Effect.logInfo("session engine: agent memory · handed over").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            credited: credited === null ? "nobody" : "the previous person",
            kept,
            moved: result.stdout.split("\n").filter((line) => line.startsWith("memory moved"))
              .length,
          }),
        );
      },
      (effect, session) =>
        Effect.suspend(() => {
          memoryHandovers.add(session.worktreeId);
          return effect;
        }).pipe(Effect.ensuring(Effect.sync(() => memoryHandovers.delete(session.worktreeId)))),
    );

    return AgentMemoryDelivery.of({ handOverAgentMemory, deliverAgentMemory });
  });
  static readonly layerNoDeps: Layer.Layer<
    AgentMemoryDelivery,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | SessionPrincipals
    | AgentMemoryMarks
    | ExecutorIdentity
    | CaptureObservations
    | ExecutorPickups
    | AgentMemoryReads
    | CapturedHomes
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionListsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    AgentMemoryDelivery,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | (
        | SessionListsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | SessionRepository
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | UserAgentLoginsRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          AgentMemoryMarks.layer,
          WorkspaceFiles.layer,
          ExecutorPickups.layer,
          AgentMemoryReads.layer,
          CapturedHomes.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
        ),
      ),
    ),
  );
}
