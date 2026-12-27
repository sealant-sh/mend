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
  SessionGitOpsRepo,
  MessageSettingsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorsRepo,
  SessionExecutorEvidenceRepo,
  SessionCaptureObservationsRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  type RetirementStopRecord,
  type ExecutorRetirementRecord,
  SessionsRepo,
  SessionListsRepo,
  type SessionProcessesRepo,
  ProjectsRepo,
  type OrganizationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  ExecutorRetirementsRepo,
  HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { type Session, sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { asSealantUser, forkSealantBackground } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted, survivePass } from "@mend/telemetry";
import {
  Effect,
  Option,
  Duration,
  Cause,
  Exit,
  Schema,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import {
  refusesManualReplacement,
  stopsWithin,
  notReplacedWords,
  REPLACE_TURN_RUNNING,
  REPLACE_STOPS_CHANGED,
  retirementFingerprintOf,
  REPLACE_NOT_MARKED,
  REPLACE_NOT_OWNER,
} from "../../pre-release.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ReplacementNotSavedError, WorkspaceReplaceRefusedError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { PreReleaseMigration } from "../executors/pre-release-migration.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";
import { PreviewPreparations } from "../services-and-previews/preview-preparations.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { PlannedRelaunches } from "./planned-relaunches.ts";
import { RetirementChecks } from "./retirement-checks.ts";

/** What Retirements offers the rest of the engine. */
export interface RetirementsShape {
  readonly sweepRetirements: (throttled?: boolean, atBoot?: boolean) => Effect.Effect<void>;
  readonly replaceWorkspaceNow: (
    sessionId: SessionId,
    actor: string,
    seen: string,
  ) => Effect.Effect<undefined, SessionNotFoundError | WorkspaceReplaceRefusedError>;
}

/**
 * Retiring pre-release executors (decision 14): marked, replaced once nothing anyone would miss
 * would stop, and recovered after a crash.
 */
export class Retirements extends Context.Service<Retirements, RetirementsShape>()(
  "@mend/sessions/engine/recovery/Retirements",
) {
  static readonly make: Effect.Effect<
    RetirementsShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | ExecutorIdentity
    | DrainRegistry
    | LaunchRegistry
    | WorktreesRepo
    | SessionWords
    | ServicesRepo
    | PersonDotfiles
    | HarnessLayoutConfig
    | PreReleaseMigration
    | ExecutorLayouts
    | SessionReconciles
    | PlannedRelaunches
    | PreviewPreparations
    | RetirementChecks
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const services = yield* ServicesRepo;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const executorRetirements = yield* ExecutorRetirementsRepo;
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const { capture } = yield* SessionPrincipals;
    const { ACTIVE_STATUSES } = yield* SessionWords;
    const { dotfilesNotPerPerson } = yield* PersonDotfiles;
    const { restartReplacedServices } = yield* PreviewPreparations;
    const { drainThenTerminate } = yield* SessionReconciles;
    const { stoppedReplacing, pickUpReplaced } = yield* PlannedRelaunches;
    const { replacing, stoppedDuringReplacement } = yield* LaunchRegistry;
    const { drains } = yield* DrainRegistry;
    const { retirementStopsFor } = yield* RetirementChecks;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { forkMigration } = yield* PreReleaseMigration;

    /**
     * The end of a replacement (decision 14): the final flush, and the executor goes only once it
     * is saved (`drainThenTerminate`); then its retirement is over and the holder's protocol agent
     * starts again, per person, with its `mend.toml` Services. Fails with why when it did not go.
     */
    const finishReplacement = Effect.fnUntraced(function* (
      holder: Session,
      workspaceId: SealantWorkspaceId,
      plan: {
        readonly relaunch: boolean;
        readonly restart: ReadonlyArray<string>;
        readonly manual: boolean;
      },
    ) {
      if (capture === null) return;
      const outcome = yield* drainThenTerminate(holder.id, workspaceId, "replacement", true);
      if (outcome !== "terminated" && outcome !== "stop-requested" && outcome !== "gone") {
        // Kept, never lost: the drain's own intent asks again, and nothing new starts in it.
        return yield* new ReplacementNotSavedError({
          workspaceId,
          outcome,
          message: `not replaced yet · the final flush was not saved (${outcome})`,
        });
      }
      yield* Effect.logInfo(
        "session engine: pre-release executor · saved · replaced · the next launch runs each person as themselves",
      ).pipe(Effect.annotateLogs({ sessionId: holder.id, workspaceId, manual: plan.manual }));
      const deadline = clock.currentTimeMillisUnsafe() + 60_000;
      while (clock.currentTimeMillisUnsafe() < deadline) {
        const lease = yield* capture.chains.leaseOf(sessionRootOf(holder));
        if (lease === null || !lease.live) break;
        yield* Effect.sleep(Duration.seconds(2));
      }
      yield* executorRetirements.clearRetirement(workspaceId);
      if (plan.relaunch && !stoppedReplacing(holder.id)) {
        yield* pickUpReplaced(holder, "session engine: the replacement's relaunch failed");
      }
      yield* restartReplacedServices(holder, plan.restart);
    });

    /**
     * Replace a retiring executor (decision 14). Marked `retiring` first (every new start
     * refused, the launcher's included), then everything that would stop is checked again,
     * what runs in it included. On its own it goes ahead only when nothing would; for the
     * change's owner ("Replace this workspace now") only when nothing more would stop than they
     * were shown, and never with a turn in flight. Every way it does not finish, a crash
     * aside (the sweep recovers that), takes the executor back to `marked`, with why.
     */
    const replaceRetiring = Effect.fn("SessionEngine.replaceRetiring")(function* (
      holder: Session,
      workspaceId: SealantWorkspaceId,
      manual: { readonly shown: ReadonlyArray<RetirementStopRecord> } | null,
    ): Effect.fn.Return<"under-way" | "held", WorkspaceReplaceRefusedError> {
      if (capture === null) return "held";
      // One replacement per holder: another one, or a cap replacement, is already under way.
      if (replacing.has(holder.id) || drains.has(workspaceId)) return "held";
      if (!(yield* executorRetirements.beginRetiring(workspaceId))) return "held";
      replacing.add(holder.id);
      const unmark = (
        stops: ReadonlyArray<RetirementStopRecord>,
        reason: string,
        checkedAt: Date | null,
      ) =>
        executorRetirements
          .unmarkRetiring(workspaceId, { stops, reason, checkedAt })
          .pipe(
            Effect.andThen(
              Effect.logInfo(`session engine: pre-release executor · ${reason}`).pipe(
                Effect.annotateLogs({ sessionId: holder.id, workspaceId }),
              ),
            ),
          );
      const refuse = (message: string) =>
        new WorkspaceReplaceRefusedError({ sessionId: holder.id, message });
      const checked = yield* retirementStopsFor(holder, workspaceId, true).pipe(
        catchUnlessInterrupted((cause) =>
          unmark(
            [],
            `not replaced · what would stop could not be read (${Cause.pretty(cause)})`,
            null,
          ).pipe(
            Effect.andThen(Effect.sync(() => replacing.delete(holder.id))),
            Effect.andThen(Effect.succeed(null)),
          ),
        ),
      );
      if (checked === null) {
        return manual === null
          ? "held"
          : yield* refuse("What would stop could not be read. Nothing was stopped; try again.");
      }
      const { live, stops } = checked;
      const holdsBack =
        manual === null
          ? stops.length > 0
          : refusesManualReplacement(stops) || !stopsWithin(stops, manual.shown);
      if (holdsBack) {
        yield* unmark(stops, notReplacedWords(stops), checked.checkedAt);
        replacing.delete(holder.id);
        if (manual === null) return "held";
        return yield* refuse(
          refusesManualReplacement(stops) ? REPLACE_TURN_RUNNING : REPLACE_STOPS_CHANGED,
        );
      }
      // The holder's own `mend.toml` Services start again with it; a joiner's session is not
      // relaunched, so its Services are not either (said in the log).
      const restart: Array<string> = [];
      for (const row of live) {
        if (row.kind !== "service" || row.serviceId === null) continue;
        const service = yield* services.byId(row.serviceId);
        if (
          service === null ||
          (service.declarationSource !== "recipe-file" &&
            service.declarationSource !== "recipe-project")
        ) {
          continue;
        }
        if (row.sessionId === holder.id) restart.push(service.name);
        else {
          yield* Effect.logInfo(
            "session engine: a joiner's .mend/mend.toml Service ends with the replaced workspace",
          ).pipe(Effect.annotateLogs({ sessionId: row.sessionId, service: service.name }));
        }
      }
      const relaunch = live.some(
        (row) => row.sessionId === holder.id && row.kind === "agent-protocol",
      );
      // Kept with the row, so a replacement taken up after a restart starts them too.
      yield* executorRetirements.noteRetiring(workspaceId, { restart });
      const finish = finishReplacement(holder, workspaceId, {
        relaunch,
        restart,
        manual: manual !== null,
      }).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            replacing.delete(holder.id);
            stoppedDuringReplacement.delete(holder.id);
            if (Exit.isSuccess(exit)) return Effect.void;
            // Its final flush was sent: the executor admits nothing new and its drain asks
            // again, so it stays `retiring`, with why, as it would after a restart.
            const notSaved = Cause.findErrorOption(exit.cause).pipe(
              Option.filter(Schema.is(ReplacementNotSavedError)),
            );
            if (Option.isSome(notSaved)) {
              return executorRetirements
                .noteRetiring(workspaceId, { reason: notSaved.value.message })
                .pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: note retiring failed; skipped",
                  }),
                );
            }
            return unmark(
              [],
              `not replaced · the replacement did not finish (${Cause.pretty(exit.cause)})`,
              null,
            ).pipe(
              Effect.ignore({ log: "Warn", message: "session engine: unmark failed; skipped" }),
            );
          }),
        ),
        // The row keeps why for the owner; the log keeps the whole cause for whoever debugs it.
        survivePass("session engine: a workspace replacement did not finish", { workspaceId }),
      );
      // The owner's answer comes once the replacement is under way; the drain runs on.
      if (manual !== null) {
        yield* finish.pipe(asSealantUser(holder.ownerUserId), forkSealantBackground(scope));
        return "under-way";
      }
      yield* finish;
      return "under-way";
    });

    /** Executors the sweep looked at, and when: a `shared` one is looked at once a minute. */
    const retirementLooks = new Map<string, number>();

    const RETIREMENT_LOOK_MS = 60_000;

    /** A `retiring` row nothing in this process moves is a crash's after this long. */
    const RETIRING_STALE_MS = 10 * 60_000;

    /**
     * One live `shared` executor (decision 14): when its worktree's next launch would be
     * `person`, it is marked to retire, the provisional migration of its home runs the first
     * time, what would stop is checked (what runs in it included, so the owner sees it all),
     * and it is replaced on its own once nothing would stop.
     */
    const considerRetirement = Effect.fnUntraced(function* (
      holder: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      const owner = holder.ownerUserId;
      if (owner === null) return;
      const launchId = yield* executorLaunchIdOf(holder, workspaceId);
      const launch = launchId === null ? null : yield* harnessLayouts.launchLayout(launchId);
      if (launch?.layout === "person") return;
      const project = yield* projects.byId(holder.projectId);
      const image = Effect.suspend(() => Effect.succeed(project.workspaceImage));
      const next = yield* layoutSteps
        .nextLaunchPerson({
          worktreeId: holder.worktreeId,
          ownerUserId: owner,
          image,
          harness: platformShape(holder.harness).harness,
          launcherHasDotfiles: image.pipe(
            Effect.flatMap((resolved) => dotfilesNotPerPerson(project, resolved, owner)),
            Effect.map((found) => found.notApplied.length > 0),
          ),
        })
        .pipe(Effect.orElseSucceed(() => false));
      const existing = yield* executorRetirements.retirementOf(workspaceId);
      if (!next) {
        if (existing !== null && existing.state === "marked") {
          yield* executorRetirements.clearRetirement(workspaceId);
        }
        return;
      }
      if (existing?.state === "retiring") return;
      const { stops, checkedAt } = yield* retirementStopsFor(holder, workspaceId, true);
      yield* executorRetirements.markRetirement({
        workspaceId,
        worktreeId: holder.worktreeId,
        sessionId: holder.id,
        launcher: owner,
        preRelease: launch === null,
        stops,
        reason: stops.length === 0 ? (existing?.reason ?? null) : notReplacedWords(stops),
        checkedAt,
      });
      if (existing === null) {
        yield* Effect.logInfo(
          "session engine: a shared executor · marked to retire · its worktree's next launch runs each person as themselves",
        ).pipe(Effect.annotateLogs({ sessionId: holder.id, workspaceId }));
        yield* forkMigration(holder.worktreeId);
      }
      if (stops.length > 0) return;
      yield* replaceRetiring(holder, workspaceId, null).pipe(
        Effect.ignore({ log: "Warn", message: "session engine: replace retiring failed; skipped" }),
      );
    });

    /**
     * A `retiring` row nothing moves any more (decision 14): a crash or a restart between its
     * start and its end. Under way means a replacement or a drain in this process, or a drain's
     * durable intent on the holder (the reaper takes that up). Otherwise it goes back to
     * `marked`, with why: at boot at once, on the sweep once it has not moved for
     * `RETIRING_STALE_MS`; an executor that ended loses its row.
     */
    const recoverRetiring = Effect.fn("SessionEngine.recoverRetiring")(function* (
      retirement: ExecutorRetirementRecord,
      live: boolean,
      atBoot: boolean,
    ) {
      if (replacing.has(SessionId.make(retirement.sessionId))) return;
      if (drains.has(SealantWorkspaceId.make(retirement.workspaceId))) return;
      const holder = yield* sessions
        .byId(SessionId.make(retirement.sessionId))
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (holder !== null && holder.captureDrain !== null) return;
      if (!live) {
        yield* executorRetirements.clearRetirement(retirement.workspaceId);
        return;
      }
      if (
        !atBoot &&
        clock.currentTimeMillisUnsafe() - retirement.updatedAt.getTime() < RETIRING_STALE_MS
      )
        return;
      yield* executorRetirements.unmarkRetiring(retirement.workspaceId, {
        stops: retirement.stops,
        reason: "not replaced · the replacement did not finish; looked at again",
        checkedAt: retirement.checkedAt,
      });
      yield* Effect.logWarning(
        "session engine: pre-release executor · a replacement that did not finish · marked again",
      ).pipe(Effect.annotateLogs({ workspaceId: retirement.workspaceId, atBoot }));
    });

    const sweepRetirements = Effect.fn("SessionEngine.sweepRetirements")(function* (
      /** The heartbeat looks at each executor once a minute; an asked-for pass looks at all. */
      throttled = false,
      atBoot = false,
    ) {
      if (capture === null || harnessLayoutConfig.flag !== "person") return;
      const live = new Set<string>();
      const now = clock.currentTimeMillisUnsafe();
      for (const session of yield* sessionLists.listUnsettled()) {
        const workspaceId = session.sealantWorkspaceId;
        if (workspaceId === null || !ACTIVE_STATUSES.has(session.status)) continue;
        const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
        if (lease === null || !lease.live || lease.executorId !== session.id) continue;
        live.add(workspaceId);
        if (atBoot) continue;
        if (drains.has(workspaceId) || session.captureDrain !== null) continue;
        if (
          throttled &&
          now - (retirementLooks.get(workspaceId) ?? Number.NEGATIVE_INFINITY) < RETIREMENT_LOOK_MS
        ) {
          continue;
        }
        retirementLooks.set(workspaceId, now);
        yield* considerRetirement(session, workspaceId).pipe(
          asSealantUser(session.ownerUserId),
          catchUnlessInterrupted((cause) =>
            Effect.logWarning(
              "session engine: a shared executor's retirement was not looked at",
            ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) })),
          ),
        );
      }
      for (const retirement of yield* executorRetirements.listRetirements()) {
        const isLive = live.has(retirement.workspaceId);
        if (retirement.state === "retiring") {
          yield* recoverRetiring(retirement, isLive, atBoot).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: a retiring executor was not recovered").pipe(
                Effect.annotateLogs({
                  workspaceId: retirement.workspaceId,
                  cause: Cause.pretty(cause),
                }),
              ),
            ),
          );
          continue;
        }
        // An executor that ended, by its replacement or otherwise, retires no more.
        if (!isLive) {
          yield* executorRetirements.clearRetirement(retirement.workspaceId);
          retirementLooks.delete(retirement.workspaceId);
        }
      }
    });

    const replaceWorkspaceNow = Effect.fn("SessionEngine.replaceWorkspaceNow")(function* (
      sessionId: SessionId,
      actor: string,
      /** The `fingerprint` of the retirement the owner was shown. */
      seen: string,
    ) {
      const refuse = (message: string) => new WorkspaceReplaceRefusedError({ sessionId, message });
      if (capture === null || harnessLayoutConfig.flag !== "person") {
        return yield* refuse(REPLACE_NOT_MARKED);
      }
      const session = yield* sessions.byId(sessionId);
      const workspaceId =
        session.sealantWorkspaceId === null
          ? null
          : SealantWorkspaceId.make(session.sealantWorkspaceId);
      if (workspaceId === null) return yield* refuse(REPLACE_NOT_MARKED);
      let retirement = yield* executorRetirements.retirementOf(workspaceId);
      if (retirement === null) return yield* refuse(REPLACE_NOT_MARKED);
      if (actor !== (yield* worktreesRepo.changeOwnerOf(session.worktreeId))) {
        return yield* refuse(REPLACE_NOT_OWNER);
      }
      if (retirement.state === "retiring") {
        // Under way only when something here moves it; a row a crash left is taken back first.
        if (replacing.has(SessionId.make(retirement.sessionId)) || drains.has(workspaceId)) {
          return;
        }
        yield* recoverRetiring(retirement, true, true);
        retirement = yield* executorRetirements.retirementOf(workspaceId);
        if (retirement === null || retirement.state !== "marked") {
          return yield* refuse(REPLACE_NOT_MARKED);
        }
      }
      if (seen !== retirementFingerprintOf(retirement)) {
        return yield* refuse(REPLACE_STOPS_CHANGED);
      }
      if (refusesManualReplacement(retirement.stops)) return yield* refuse(REPLACE_TURN_RUNNING);
      const holder = yield* sessions.byId(SessionId.make(retirement.sessionId));
      yield* Effect.logInfo(
        "session engine: pre-release executor · replace now, asked by the change's owner",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, stops: retirement.stops.length }));
      const started = yield* replaceRetiring(holder, workspaceId, {
        shown: retirement.stops,
      }).pipe(asSealantUser(holder.ownerUserId));
      if (started === "held") {
        return yield* refuse(
          "Another replacement of this workspace is under way, or it could not be started. Nothing more was stopped.",
        );
      }
    });

    return Retirements.of({ sweepRetirements, replaceWorkspaceNow });
  });
  static readonly layerNoDeps: Layer.Layer<
    Retirements,
    never,
    | SessionPrincipals
    | ExecutorIdentity
    | DrainRegistry
    | LaunchRegistry
    | WorktreesRepo
    | SessionWords
    | ServicesRepo
    | PersonDotfiles
    | HarnessLayoutConfig
    | PreReleaseMigration
    | ExecutorLayouts
    | SessionReconciles
    | PlannedRelaunches
    | PreviewPreparations
    | RetirementChecks
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    Retirements,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | WorktreesRepo
    | SealantPlatformServices
    | ResourceRuntime
    | ServicesRepo
    | ResourceStatusReads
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
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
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
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | MessageSettingsRepo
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
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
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
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          LaunchRegistry.layer,
          SessionWords.layer,
          PersonDotfiles.layer,
          PreReleaseMigration.layer,
          ExecutorLayouts.layer,
          SessionReconciles.layer,
          PlannedRelaunches.layer,
          PreviewPreparations.layer,
          RetirementChecks.layer,
        ),
      ),
    ),
  );
}
