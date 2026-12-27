import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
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
  OrganizationMembersRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
} from "@mend/db";
import {
  type RetirementStopRecord,
  SessionsRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  ConversationTurnsRepo,
  HarnessLayoutsRepo,
  ExecutorRetirementsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId, type WorktreeId } from "@mend/domain";
import {
  type Session,
  type SessionProcess,
  PreReleaseMemory,
  WorkspaceRetirement,
  WorkspaceRetirementStop,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantProcesses } from "@mend/sealant";
import { SealantRuns } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Option, Duration, Result, Stream, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  uncheckedStop,
  retirementStopsOf,
  retireCheckScript,
  parseRetireCheck,
  retireNotChecked,
  refusesManualReplacement,
  stopsForViewer,
  reasonForViewer,
  retirementFingerprintOf,
} from "../../pre-release.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What RetirementChecks offers the rest of the engine. */
export interface RetirementChecksShape {
  readonly retirementStopsFor: (
    holder: Session,
    workspaceId: SealantWorkspaceId,
    inside: boolean,
  ) => Effect.Effect<
    | { live: readonly SessionProcess[]; stops: RetirementStopRecord[]; checkedAt: null }
    | { live: readonly SessionProcess[]; stops: RetirementStopRecord[]; checkedAt: Date }
  >;
  readonly steersPerPerson: (session: Session) => Effect.Effect<boolean>;
  readonly preReleaseMemory: (worktreeId: WorktreeId) => Effect.Effect<PreReleaseMemory | null>;
  readonly workspaceRetirement: (
    sessionId: SessionId,
    viewer: string,
  ) => Effect.Effect<WorkspaceRetirement | null, SessionNotFoundError>;
}

/**
 * What a pre-release executor's retirement would stop (decision 14), and how a worktree's executors
 * run: per person, or shared.
 */
export class RetirementChecks extends Context.Service<RetirementChecks, RetirementChecksShape>()(
  "@mend/sessions/engine/recovery/RetirementChecks",
) {
  static readonly make: Effect.Effect<
    RetirementChecksShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | LaunchRegistry
    | WorktreesRepo
    | SessionGates
    | ServicesRepo
    | ProtocolHost
    | DotfilesBootstraps
    | HarnessLayoutConfig
    | ExecutorLayouts
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantRuns = yield* SealantRuns;
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationTurnsRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const worktreesRepo = yield* WorktreesRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const executorRetirements = yield* ExecutorRetirementsRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const { capture } = yield* SessionPrincipals;
    const { personBootstraps } = yield* DotfilesBootstraps;
    const { launchGate } = yield* SessionGates;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { turnsBeingQueued, layoutSteps } = yield* ExecutorLayouts;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;

    /**
     * The pids sealantd reported when it started the executor's live recorded processes
     * (`processStarted` in each one's record): what the retire check counts as Mend's. A process
     * whose start cannot be read is something Mend cannot check.
     */
    const recordedPidsOf = Effect.fnUntraced(function* (live: ReadonlyArray<SessionProcess>) {
      // An adopted Service and an observed agent run no process of Mend's.
      const read = yield* Effect.forEach(
        live.filter((row) => row.sealantRunId !== null),
        (row) =>
          (row.sealantRunId === null
            ? Effect.succeed(Option.none())
            : sealantRuns.recordTimeline(row.sealantRunId).pipe(
                Stream.filterMap((entry) =>
                  entry.kind === "processStarted"
                    ? Result.succeed(entry.data)
                    : Result.fail(undefined),
                ),
                Stream.runHead,
              )
          ).pipe(
            Effect.timeout(RECORD_READ_TIMEOUT),
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
            Effect.map((started) => ({ row, started })),
          ),
        { concurrency: 4 },
      );
      const known: Array<{ readonly pid: number; readonly startedAt: number | null }> = [];
      const unknown: Array<RetirementStopRecord> = [];
      for (const { row, started } of read) {
        if (started === null) {
          unknown.push(uncheckedStop(`the start of ${row.label ?? row.kind} is not in its record`));
          continue;
        }
        // Microseconds, as a decimal string: the second it started, for the pid-reuse guard.
        const micros = Number(started.startedAt);
        known.push({
          pid: started.pid,
          startedAt: Number.isFinite(micros) && micros > 0 ? Math.floor(micros / 1_000_000) : null,
        });
      }
      return { known, unknown };
    });

    /**
     * What would stop if the executor were replaced now (decision 14): what Mend recorded
     * (terminals, shells, hand-started Services, turns in flight), and, with `inside`, what runs
     * in it that Mend did not start and the sidecar's containers, checked by one root exec. A
     * check that cannot be made is an `unchecked` stop, never "nothing found".
     */
    const retirementStopsFor = Effect.fnUntraced(function* (
      holder: Session,
      workspaceId: SealantWorkspaceId,
      inside: boolean,
    ) {
      const live = yield* processes.listLiveForWorkspace(workspaceId);
      const serviceRows = new Map<
        string,
        { readonly name: string; readonly declarationSource: string }
      >();
      for (const serviceId of new Set(live.flatMap((row) => row.serviceId ?? []))) {
        const service = yield* services.byId(serviceId);
        if (service !== null) serviceRows.set(serviceId, service);
      }
      const labels = new Map<string, string>();
      for (const sessionId of new Set(live.map((row) => row.sessionId))) {
        const member = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        labels.set(sessionId, member?.label ?? member?.worktree ?? sessionId);
      }
      const quiet = new Map<string, boolean | null>();
      for (const row of live) {
        if (row.kind !== "agent-protocol") continue;
        const quiescence = yield* protocolHost.quiescence(row.id);
        quiet.set(row.id, quiescence?.quiescent ?? null);
      }
      // Starts and turns admitted before the executor was marked `retiring` and not yet a
      // process or a turn the agent reports: a launch under way for any session of the worktree,
      // a turn being queued, a queued turn not yet sent, an `install.sh` still running.
      const inFlight: Array<RetirementStopRecord> = [];
      for (const member of yield* sessionLists.listForWorktree(holder.worktreeId)) {
        const label = member.label ?? member.worktree;
        if (launchGate.underWay(member.id) || creatingExecutors.has(member.id)) {
          inFlight.push({ kind: "turn", label: `${label} · a start under way` });
        }
        if (member.sealantWorkspaceId === workspaceId) {
          const queued = (turnsBeingQueued.get(member.id) ?? 0) > 0;
          const open = live.some(
            (row) => row.sessionId === member.id && row.kind === "agent-protocol",
          )
            ? (yield* conversations.openTurns(member.id)).length > 0
            : false;
          if (queued || open) inFlight.push({ kind: "turn", label: `${label} · a turn queued` });
        }
      }
      for (const [key, bootstrap] of personBootstraps) {
        if (key.startsWith(`${workspaceId}\u0000`) && bootstrap !== undefined) {
          inFlight.push({ kind: "process", label: "install.sh (running)" });
        }
      }
      const recorded = [
        ...retirementStopsOf({
          processes: live,
          services: serviceRows,
          sessionLabel: (sessionId) => labels.get(sessionId) ?? sessionId,
          quiescent: (processId) => quiet.get(processId) ?? null,
        }),
        ...inFlight,
      ];
      if (!inside) return { live, stops: recorded, checkedAt: null };
      const { known, unknown } = yield* recordedPidsOf(live);
      const docker = holder.workspaceImage?.services.docker ?? true;
      const found = yield* sealantProcesses
        .exec(workspaceId, ["sh", "-c", retireCheckScript({ known, docker })])
        .pipe(
          Effect.map((result) => parseRetireCheck(result.stdout)),
          Effect.catch((error) => Effect.succeed(retireNotChecked(error.message))),
          Effect.timeoutOrElse({
            duration: RETIRE_CHECK_TIMEOUT,
            orElse: () =>
              Effect.succeed(
                retireNotChecked(`it did not answer in ${Duration.format(RETIRE_CHECK_TIMEOUT)}`),
              ),
          }),
        );
      const stops = [
        ...recorded,
        ...unknown,
        ...found.stops,
        ...(found.checked || found.stops.some((entry) => entry.kind === "unchecked")
          ? []
          : [uncheckedStop("what runs in it could not be checked: the check did not finish")]),
      ];
      return { live, stops, checkedAt: new Date(clock.currentTimeMillisUnsafe()) };
    });

    /** How long the start of a recorded process is looked for in its record. */
    const RECORD_READ_TIMEOUT = Duration.seconds(5);

    /** How long the retire check's exec may take before it counts as unchecked. */
    const RETIRE_CHECK_TIMEOUT = Duration.seconds(30);

    /**
     * Whether a steered turn in this session runs as its sender (decisions 6 and 13), as the
     * worktree's executors actually run: its live executor is a person one, or, with none live,
     * the worktree is recorded person (its next launch is). A shared executor, the flag on or not,
     * spends the owner's logins. Unknown reads as the owner's logins. With the flag off and
     * nothing recorded, false with no read.
     */
    const steersPerPerson = Effect.fnUntraced(function* (session: Session) {
      if (capture === null || !layoutSteps.personPossible()) return false;
      // The worktree's live executor is the lease holder's, whatever this session's row names.
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease !== null && lease.live && lease.executorId !== null) {
        const holder =
          lease.executorId === session.id
            ? session
            : yield* sessions
                .byId(SessionId.make(lease.executorId))
                .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (holder !== null && holder.sealantWorkspaceId !== null) {
          const launchId = yield* executorLaunchIdOf(holder, holder.sealantWorkspaceId);
          return launchId !== null && (yield* layoutSteps.layoutOfLaunch(launchId)) === "person";
        }
        return false;
      }
      return (yield* harnessLayouts.worktreeLayout(session.worktreeId)).layout === "person";
    });

    const preReleaseMemory = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
      // With the flag off and nothing recorded, there is no migration and nothing is read.
      if (capture === null || !layoutSteps.personPossible()) return null;
      const record = yield* harnessLayouts.preReleaseMigrationOf(worktreeId);
      return record === null
        ? null
        : new PreReleaseMemory({
            captureN: record.captureN,
            provisional: !record.final,
            creditedTo: record.creditedTo,
            decidedBy: record.decidedBy,
            notCredited: record.notCredited,
          });
    });

    const workspaceRetirement = Effect.fnUntraced(function* (sessionId: SessionId, viewer: string) {
      // With the flag off there is no retirement, and nothing is read.
      if (capture === null || harnessLayoutConfig.flag !== "person") return null;
      const session = yield* sessions.byId(sessionId);
      if (session.sealantWorkspaceId === null) return null;
      const retirement = yield* executorRetirements.retirementOf(session.sealantWorkspaceId);
      if (retirement === null) return null;
      const isOwner = viewer === (yield* worktreesRepo.changeOwnerOf(session.worktreeId));
      const stops = stopsForViewer(retirement.stops, isOwner);
      return new WorkspaceRetirement({
        state: retirement.state,
        preRelease: retirement.preRelease,
        launcher: retirement.launcher,
        stops: stops.map((entry) => new WorkspaceRetirementStop(entry)),
        reason: reasonForViewer(retirement.reason, retirement.stops, isOwner),
        checkedAt: retirement.checkedAt,
        fingerprint: retirementFingerprintOf(retirement),
        canReplace:
          isOwner && retirement.state === "marked" && !refusesManualReplacement(retirement.stops),
      });
    });

    return RetirementChecks.of({
      retirementStopsFor,
      steersPerPerson,
      preReleaseMemory,
      workspaceRetirement,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    RetirementChecks,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | LaunchRegistry
    | WorktreesRepo
    | SessionGates
    | ServicesRepo
    | ProtocolHost
    | DotfilesBootstraps
    | HarnessLayoutConfig
    | ExecutorLayouts
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RetirementChecks,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | WorktreesRepo
    | ServicesRepo
    | ProtocolHost
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | UserGitAuthorRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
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
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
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
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionListsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          LaunchRegistry.layer,
          SessionGates.layer,
          DotfilesBootstraps.layer,
          ExecutorLayouts.layer,
        ),
      ),
    ),
  );
}
