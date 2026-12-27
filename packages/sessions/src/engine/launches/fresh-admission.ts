import {
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionExecutorsRepo,
  SessionsRepo,
  SessionCaptureDrainsRepo,
  WorktreesRepo,
  ProjectRepositories,
  ProjectsRepo,
} from "@mend/db";
import { SessionId, workspaceOnThisServersDocker } from "@mend/domain";
import {
  isHardwarePlacementTarget,
  isWorkspaceWakeLaunch,
  hostUserNamespacesRefusal,
  captureStatusLine,
} from "@mend/domain/workbench";
import { withSealantRequestPriority } from "@mend/sealant";
import { worktreePathOf, sessionStatePathOf } from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import { layoutRefused } from "../../harness-layout-steps.ts";
import { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { encodeRelaunchPlan, planIdOf } from "../capture.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { LegacyBenchReadOnlyError } from "../errors.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { ComputePlacement, type ResolvedComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";
import {
  SessionBusyError,
  CapturesNotSavedError,
  LaunchCancelledError,
  LaunchRefusedError,
} from "../refusals.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { ExecutorCreates } from "./executor-create.ts";
import {
  type AdmittedLaunch,
  type FreshLaunchError,
  pickupTakenOver,
  relaunchPlanOf,
  launchSettles,
} from "./fresh-launch-state.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import { type LaunchPlan } from "./launch-plan.ts";

/** A fresh launch admitted: its session read, a relaunch's previous executor drained, its socket bound. */
export interface FreshLaunchAdmissionsShape {
  /**
   * What a fresh launch starts from: an executor create this session left unresolved settled
   * first, its owner able to run it, the host's user namespaces allowed, the saved harness state
   * located, a relaunch's previous workspace drained (capture mode: durably planned), and the
   * session's socket bound before any replacement exists.
   */
  readonly admit: (
    sessionId: SessionId,
    requested: LaunchPlan,
  ) => Effect.Effect<AdmittedLaunch, FreshLaunchError>;
}

export class FreshLaunchAdmissions extends Context.Service<
  FreshLaunchAdmissions,
  FreshLaunchAdmissionsShape
>()("@mend/sessions/engine/launches/FreshLaunchAdmissions") {
  static readonly make: Effect.Effect<
    FreshLaunchAdmissionsShape,
    never,
    | LaunchHooksLink
    | ExecutorCreates
    | WorkspaceHostUserNamespaces
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | ProjectRepositories
    | WorktreesRepo
    | SessionPrincipals
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | ProcessWatch
    | SessionReconciles
    | ComputePlacement
  > = Effect.gen(function* () {
    const { socketApiFor } = yield* LaunchHooksLink;
    const { resolveExecutorCreate } = yield* ExecutorCreates;
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    // Whether the host whose Docker runs the workspaces lets their Docker services start, read
    // at each launch (`launchInternal`).
    const hostUserNamespaces = yield* WorkspaceHostUserNamespaces;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessions = yield* SessionsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const processes = yield* SessionProcessesRepo;
    const socketHost = yield* SessionSocketHost;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const { capture } = yield* SessionPrincipals;
    const { creatingExecutors, relaunching } = yield* LaunchRegistry;
    const { selectedOnlyOf } = yield* CaptureLaunchSetup;
    const { stopUnderWay, stoppedDuringLaunch } = yield* SessionGates;
    const { requireReplacementSender } = yield* ExecutorLayouts;
    const { settleRunsOfSettled } = yield* SessionRunWrites;
    const { harnessStateFor } = yield* CaptureHarvests;
    const { settleSession } = yield* ProcessWatch;
    const { stopWorkspaceQuietly } = yield* SessionReconciles;
    const computePlacement = yield* ComputePlacement;

    const admit = Effect.fn("FreshLaunchAdmissions.admit")(function* (
      sessionId: SessionId,
      requested: LaunchPlan,
    ) {
      const { settleOnFailure } = launchSettles(settleSession, stoppedDuringLaunch, sessionId);
      const waking = isWorkspaceWakeLaunch(requested.launchCorrelationId);
      const plan: LaunchPlan = waking ? { ...requested, role: "hold", state: null } : requested;
      const {
        argv,
        nativeImport,
        state: stateOverride,
        launchCorrelationId,
        protocolStart,
        protocolAuthor,
        resumeId: protocolResumeId,
      } = plan;
      // Capture mode: a create of this session whose answer is not on its row holds the
      // session's ownership until it is reconciled (review 2026-09-28 (3) #5) — whoever
      // relaunches, the owning session included. Its key is asked first: an executor it made
      // goes on the row and the relaunch below drains it like any other; nothing on record
      // yet is not proof, so this launch asks the very same create again under that key (its
      // launch identity and its token with it); a platform that cannot say refuses the launch.
      let reusedCreateKey: string | null = null;
      if (capture !== null) {
        const pending = yield* sessionExecutors.executorCreateOf(sessionId);
        if (pending !== null) {
          const resolved = creatingExecutors.has(sessionId)
            ? ("in-flight" as const)
            : yield* resolveExecutorCreate(sessionId, pending, { drain: false });
          if (resolved === "reserved") reusedCreateKey = pending;
          else if (resolved !== "adopted" && resolved !== "cancelled" && resolved !== "gone") {
            const error = new SessionBusyError({
              reason: "executor-create-unresolved",
              message:
                resolved === "in-flight"
                  ? "executor create in flight · this session's create has not answered yet · nothing started"
                  : `executor create unresolved · the platform ${resolved === "unsupported" ? "cannot say" : "did not say"} whether this session's last create made an executor · nothing started · it may hold work not yet saved`,
            });
            yield* settleSession(sessionId, "failed", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
        }
      }
      if (plan.role === "agent")
        yield* requireReplacementSender(
          yield* sessions.byId(sessionId),
          protocolAuthor ?? (yield* sessions.byId(sessionId)).ownerUserId,
        ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const session = yield* sessions.byId(sessionId);
      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      // A launch over a settled row (a failed first attempt retried) records a new run: one
      // the settle left open takes the session's words first.
      yield* settleRunsOfSettled(sessionId);
      const project = yield* projects.byId(session.projectId);
      const repository = yield* projectRepositories.ofProject(project);
      const launcherUserId = plan.protocolAuthor ?? session.ownerUserId;
      const resolvedPlacement: ResolvedComputePlacement =
        launcherUserId === null
          ? isHardwarePlacementTarget(session.requestedPlacement)
            ? yield* settleOnFailure(
                Effect.fail(
                  new LaunchRefusedError({
                    reason: "compute-placement",
                    message:
                      "A paired node belongs to one person and requires an identified session owner.",
                  }),
                ),
              )
            : { kind: "server", fallbackNote: null }
          : yield* computePlacement
              .resolveForLaunch({
                session,
                organizationId: project.organizationId,
                launcherUserId,
                deviceId: plan.deviceId ?? null,
              })
              .pipe(settleOnFailure);
      // A host that refuses unprivileged user namespaces stops every workspace's rootless
      // Docker service, after minutes of image build and a workspace created for nothing: the
      // launch fails here instead, before anything is built or created or any earlier workspace
      // is replaced, in doctor's words and with the fix. Read now, so a host the operator just
      // fixed launches without a restart. Only a workspace on this server's Docker runs on this
      // host's kernel; one elsewhere (a Boat VM or a paired node) brings its own.
      const onThisHost =
        resolvedPlacement.kind === "server" &&
        workspaceOnThisServersDocker(
          (yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie)).sessionRuntime,
        );
      const userNamespaces = onThisHost ? yield* hostUserNamespaces.observe() : null;
      if (userNamespaces !== null && !userNamespaces.allowed) {
        const error = new LaunchRefusedError({
          reason: "host-user-namespaces",
          message: hostUserNamespacesRefusal(userNamespaces.setting),
        });
        yield* settleSession(sessionId, "failed", `launch failed: ${error.message}`).pipe(
          Effect.ignore({ log: "Warn", message: "session engine: settle session failed; skipped" }),
        );
        return yield* error;
      }
      const worktree = worktreePathOf(repository.storePath, session.worktree);
      // A bash launch (shell session, shell resume) is an open workbench:
      // shape by what actually launches, not the session's harness identity.
      const shapedAs = argv[0] === "bash" ? "shell" : session.harness;
      const selectedOnly = yield* selectedOnlyOf(
        waking ? (plan.protocolAuthor ?? session.ownerUserId) : session.ownerUserId,
        shapedAs,
      );
      const shape = platformShape(shapedAs, selectedOnly);
      // An explicit null skips both the read and the restore (a shell
      // resume tolerates a session that never harvested state).
      const located =
        stateOverride === undefined
          ? yield* harnessStateFor(session).pipe(
              Effect.catchTag("HarnessStateNotFoundError", (error) =>
                session.sealantRunId === null ? Effect.succeed(null) : Effect.fail(error),
              ),
            )
          : stateOverride;
      const manifest = located?.manifest ?? null;
      const stateDir = located?.stateDir ?? sessionStatePathOf(repository.storePath, session.id);
      // A relaunch is about to overwrite the row's workspace pointer; stop
      // the previous workspace first or it becomes unaddressable and leaks
      // until the platform TTL. Forced: leases cannot hold a workspace that
      // is being replaced. This must precede socket creation because teardown
      // removes the old socket directory.
      //
      // The id the process row and the opening turn carry; a relaunch planned below may mint one,
      // so a restart that finishes it launches and asks exactly once.
      let correlationId = launchCorrelationId;
      // Capture mode: the old executor drains first — the relaunch waits until nothing is
      // pending (the session reads `saving`), and a drain that does not save refuses the
      // relaunch and keeps the old workspace. A workspace another session's live process
      // runs in is not this session's to replace: it stays, and this launch goes cold.
      if (session.sealantWorkspaceId !== null) {
        const oldWorkspaceId = session.sealantWorkspaceId;
        const othersLive =
          capture !== null &&
          (yield* processes.listLiveForWorkspace(oldWorkspaceId)).some(
            (process) => process.sessionId !== sessionId,
          );
        if (!othersLive) {
          // Capture mode: the whole transition is durable — drain, terminate, then this launch —
          // so a restart in between finishes it (`resumeDrain`). Cleared when this launch has
          // run its course, whichever way (`launchInternal`).
          if (capture !== null) {
            const relaunch = relaunchPlanOf({
              harness: session.harness,
              argv,
              hasNativeImport: nativeImport !== null,
              launchCorrelationId,
              start: protocolStart,
              author: protocolAuthor,
              resumeId: protocolResumeId,
            });
            if (relaunch.kind === "launch") correlationId = relaunch.launchCorrelationId;
            // This launch's plan replaces what is planned (it was admitted in the gate), and
            // owes the pickup that plan owed.
            const carrying = relaunching.get(sessionId);
            const at = new Date(clock.currentTimeMillisUnsafe());
            while (true) {
              const stored = yield* sessionCaptureDrains.relaunchOf(sessionId);
              const next = encodeRelaunchPlan({
                ...relaunch,
                pickup: pickupTakenOver(stored, carrying),
              });
              const wrote = yield* sessionCaptureDrains.planRelaunch(sessionId, stored, next, at);
              if (wrote === "written") break;
              if (wrote === "gone") return yield* new SessionNotFoundError({ sessionId });
            }
            relaunching.set(sessionId, relaunch.id);
          }
          const outcome = yield* stopWorkspaceQuietly(sessionId, {
            force: true,
            reason: "relaunch",
          });
          if (outcome === "kept" || outcome === "discarded") {
            const drained = yield* sessions.byId(sessionId);
            const error = new CapturesNotSavedError({
              message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · the previous workspace holds captures not yet saved · resume again once it saves, or discard unsaved and stop`,
            });
            yield* settleSession(sessionId, "stopped", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
          // The owner stopped the session while its old executor saved: nothing relaunches.
          const planned =
            capture === null ? null : yield* sessionCaptureDrains.relaunchOf(sessionId);
          if (
            capture !== null &&
            (stopUnderWay(sessionId) ||
              planned === null ||
              planIdOf(planned) !== relaunching.get(sessionId))
          ) {
            return yield* new LaunchCancelledError({
              reason: "relaunch",
              message: "stopped while the previous workspace saved · nothing relaunched",
            });
          }
        }
      }
      // The in-workspace control surface: the session's socket + helper,
      // bound AFTER old-workspace teardown but before the replacement exists
      // so the newly created directory is the one provisioning mounts.
      const socketDir = yield* socketHost
        .start(sessionId, socketApiFor(sessionId))
        .pipe(withSealantRequestPriority("normal"));
      // A failed provision settles the session — fire-and-forget launchers
      // (the web) must never strand a row in "starting" with no error. A defect too (a call
      // that throws, as an SDK refusal of Mend's own options does): only an interruption (a
      // shutdown) leaves the row for the next start.
      const ownerUserId = waking
        ? (plan.protocolAuthor ?? session.ownerUserId)
        : session.ownerUserId;
      if (ownerUserId === null) {
        return yield* settleOnFailure(
          Effect.fail(
            new LaunchRefusedError({
              reason: "no-one-to-run-as",
              message: "this session has no owner to run as; start a new session",
            }),
          ),
        );
      }
      // A brand-new session may have claimed a hot workspace at provision — the
      // pre-provisioned skeleton whose id this session adopted. Adopt its live workspace and
      // skip the create entirely; a dead or half-stamped entry drains (keeping the worktree,
      // which the session owns) and the launch falls through to the cold path.
      // Per-person harness homes (docs/adr/0016, decision 14): the layout is decided before the
      // create, which commits to it. A refusal leaves nothing behind: no claim, no executor.
      // The co-located store runs as before.
      // The image the create will ask for, read only when the layout decision needs it.
      return {
        waking,
        plan,
        session,
        project,
        repository,
        worktree,
        selectedOnly,
        shape,
        manifest,
        stateDir,
        reusedCreateKey,
        correlationId,
        ownerUserId,
        launcherUserId,
        socketDir,
        resolvedPlacement,
      } satisfies AdmittedLaunch;
    });

    return FreshLaunchAdmissions.of({ admit });
  });

  static readonly layerNoDeps: Layer.Layer<
    FreshLaunchAdmissions,
    never,
    | LaunchHooksLink
    | ExecutorCreates
    | WorkspaceHostUserNamespaces
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionProcessesRepo
    | SessionSocketHost
    | ProjectsRepo
    | ProjectRepositories
    | WorktreesRepo
    | SessionPrincipals
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | ProcessWatch
    | SessionReconciles
    | ComputePlacement
  > = Layer.effect(this, this.make);
}
