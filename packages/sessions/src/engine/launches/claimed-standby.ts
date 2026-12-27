import { SessionsRepo, HotWorkspacesRepo } from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import { captureStatusLine, sessionRootOf } from "@mend/domain/workbench";
import type { HotWorkspace } from "@mend/domain/workbench";
import { withSealantRequestPriority, PersonLayoutPlatform } from "@mend/sealant";
import { Effect, Fiber, Clock, Context, Layer } from "effect";

import { LAUNCH_CLAIM_TTL_SECONDS } from "../../capture-channel.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { standbyLaunchIdOf, launchCancelled } from "../capture.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { CLAIMED_STANDBY_NEVER_RAN } from "../drains.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { SessionPrincipals } from "../principals.ts";
import { ExecutorPrep } from "../provisioning/executor-prep.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import {
  platformShape,
  standbyOwnerMapOf,
  withDotfilesNotApplied,
} from "../provisioning/workspace-inputs.ts";
import { SessionBusyError, CapturesNotSavedError } from "../refusals.ts";
import { Standbys } from "../standbys.ts";
import { ColdExecutors } from "./cold-executors.ts";
import { FreshExecutorClaims } from "./fresh-executor-claim.ts";
import {
  type ClaimedPerson,
  type FreshLaunchContext,
  type FreshLaunchError,
  type ProvisionedExecutor,
  executorCreateKeyFor,
  launchEndWords,
  launchSettles,
} from "./fresh-launch-state.ts";
import { LaunchHooksLink } from "./hooks-link.ts";

/** A claimed standby made the session's executor, or ended for a cold one when it cannot be. */
export interface ClaimedStandbyStartsShape {
  /**
   * Capture mode: the standby is the session's executor before it is asked anything, then asked to
   * fetch the session's plan again (`replanClaimedStandby`). Replanned, it is prepared as a cold
   * executor is after its create; not, it ends as a relaunch ends it, and only once its end is
   * observed does a cold executor start, under a fresh epoch and its own launch.
   */
  readonly startClaimedStandby: (
    ctx: FreshLaunchContext,
    claimedEntry: HotWorkspace,
    adopted: ProvisionedExecutor,
  ) => Effect.Effect<
    { readonly provisioned: ProvisionedExecutor; readonly claimedPerson: ClaimedPerson | null },
    FreshLaunchError
  >;
}

export class ClaimedStandbyStarts extends Context.Service<
  ClaimedStandbyStarts,
  ClaimedStandbyStartsShape
>()("@mend/sessions/engine/launches/ClaimedStandbyStarts") {
  static readonly make: Effect.Effect<
    ClaimedStandbyStartsShape,
    never,
    | LaunchHooksLink
    | SessionsRepo
    | HotWorkspacesRepo
    | SessionSocketHost
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | LaunchRegistry
    | SessionGates
    | PersonDotfiles
    | ExecutorPrep
    | Standbys
    | ProcessWatch
    | SessionReconciles
    | ColdExecutors
    | FreshExecutorClaims
  > = Effect.gen(function* () {
    const { socketApiFor } = yield* LaunchHooksLink;
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessions = yield* SessionsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const socketHost = yield* SessionSocketHost;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { workspaceState } = yield* WorkspaceLookups;
    const { standbyLogins } = yield* LaunchRegistry;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { dotfilesNotPerPerson, resolveDotfiles } = yield* PersonDotfiles;
    const { prepareExecutor } = yield* ExecutorPrep;
    const { replanClaimedStandby } = yield* Standbys;
    const { settleSession } = yield* ProcessWatch;
    const { stopWorkspaceQuietly } = yield* SessionReconciles;
    const { acceptExecutor, abandonExecutor, provisionCold } = yield* ColdExecutors;
    const { decideLayout } = yield* FreshExecutorClaims;

    const startClaimedStandby = Effect.fn("ClaimedStandbyStarts.startClaimedStandby")(function* (
      ctx: FreshLaunchContext,
      claimedEntry: HotWorkspace,
      adopted: ProvisionedExecutor,
    ) {
      const { sessionId, admitted, hold } = ctx;
      const { waking, session, project, ownerUserId } = admitted;
      const { settleOnFailure } = launchSettles(settleSession, stoppedDuringLaunch, sessionId);
      // Reached only in capture mode (`launchBody`): a co-located standby is adopted as it is.
      if (capture === null)
        return yield* Effect.die(new Error("a claimed standby replans only in capture mode"));
      let provisioned = adopted;
      let claimedPerson: ClaimedPerson | null = null;
      const standbyLaunch = standbyLaunchIdOf(claimedEntry.id);
      hold.launchId = standbyLaunch;
      yield* acceptExecutor(ctx, provisioned.workspace, standbyLaunch);
      yield* hotWorkspaces.remove(claimedEntry.id);
      // A person standby applied no dotfiles at boot: its owner's are resolved beside the
      // replan, off its critical path, and applied as them once prepare has made them.
      const standbyDotfiles =
        hold.launchLayout.layout === "person"
          ? yield* Effect.forkChild(
              personPlatform.dotfilesUser
                ? resolveDotfiles(sessionId, project, provisioned.workspaceImage, ownerUserId)
                : dotfilesNotPerPerson(project, provisioned.workspaceImage, ownerUserId),
            )
          : null;
      // Its dotfiles serve only this standby's prepare: a replan that fails, or answers nothing
      // and leaves the standby, ends them, rather than leave them resolving beside a cold launch.
      const endStandbyDotfiles =
        standbyDotfiles === null ? Effect.void : Fiber.interrupt(standbyDotfiles);
      const replanned = yield* replanClaimedStandby(
        session,
        provisioned.workspace,
        hold.launchLayout.layout === "person"
          ? standbyOwnerMapOf(hold.launchLayout.launcher)
          : null,
      ).pipe(Effect.onError(() => endStandbyDotfiles));
      if (replanned === null) yield* endStandbyDotfiles;
      // Stopped while it was asked: the Stop ends the standby with its own drain, and the
      // launch starts nothing (SLNT-1053).
      if (replanned === null && stoppedDuringLaunch(sessionId)) {
        return yield* launchCancelled();
      }
      if (replanned === null) {
        const outcome = yield* stopWorkspaceQuietly(sessionId, {
          force: true,
          reason: "relaunch",
        });
        if (outcome === "kept" || outcome === "discarded") {
          const drained = yield* sessions.byId(sessionId);
          // True whatever the drain found (SLNT-1053): the launch ran nothing in the standby,
          // and Mend could not confirm it took this session's worktree.
          const error = new CapturesNotSavedError({
            message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · ${CLAIMED_STANDBY_NEVER_RAN} · start again once it has ended, or discard unsaved and stop`,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle session failed; skipped",
            }),
          );
          return yield* error;
        }
        // Only an end the platform confirmed lets another executor start: then its lease is
        // released and the next executor takes a fresh epoch.
        const standbyState = yield* workspaceState(
          SealantWorkspaceId.make(provisioned.workspace.id),
        );
        if (standbyState !== "dead") {
          const error = new CapturesNotSavedError({
            message: `the claimed standby's end is not observed yet · ${CLAIMED_STANDBY_NEVER_RAN} · nothing else started · start again once it has ended`,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle session failed; skipped",
            }),
          );
          return yield* error;
        }
        // Stopped while the standby ended: no cold executor for a session its owner stopped.
        if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
        hold.executorCreated = false;
        // The standby's observed end took the session's channel with it (`terminateWorkspace`
        // stops the socket host: the network channel stops serving the session and its
        // socket directory goes). Bound again before the cold executor exists, as at the
        // launch's start: unbound, its boot's `plan.get` was answered "this session is not
        // live on this Mend instance", a bare 409 sealantd reads as `wrong parent` (box
        // check of mend#1741, SLNT-1053: 5 of 5 cold launches refused).
        hold.socketDir = yield* socketHost
          .start(sessionId, socketApiFor(sessionId))
          .pipe(withSealantRequestPriority("normal"));
        const fallbackKey = executorCreateKeyFor(
          sessionId,
          new Date(clock.currentTimeMillisUnsafe()),
        );
        // A cold launch of its own: its layout is decided for its own executor, as any cold
        // launch's is, never carried over from the standby's.
        hold.launchLayout = yield* decideLayout(sessionId, admitted, fallbackKey, null);
        hold.launchClaim = yield* capture.chains
          .claim(sessionRootOf(session), sessionId, LAUNCH_CLAIM_TTL_SECONDS, fallbackKey)
          .pipe(
            Effect.mapError(
              () =>
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: "worktree leased · another executor claimed it first",
                }),
            ),
            settleOnFailure,
          );
        hold.executorStartedAt = new Date(clock.currentTimeMillisUnsafe());
        provisioned = yield* provisionCold(ctx, fallbackKey);
      } else {
        // Stopped while it was asked, and it answered after: nothing runs in it now, setup
        // included; the Stop's own drain ends it (SLNT-1053).
        if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
        // Claimed: what a cold launch runs right after its create runs now, and not before
        // (e2e9 F-B: an exec on an unclaimed standby clears sealantd's unclaimed marker). A
        // replan onto a saved head runs no setup command (review 2026-09-28 (15) #1).
        // A shared standby's prepare checks the image when the decision asked, as a cold
        // shared launch's does, so launches served by standbys learn it too (review 2 of
        // mend#582, N7). A person standby's is a cold person launch's: it makes the launcher's
        // user, checks the restore gave the worktree to the group, and on a wrong prediction
        // falls back to shared with the launcher's logins in `/root` (docs/adr/0016).
        const dotfiles = standbyDotfiles === null ? null : yield* Fiber.join(standbyDotfiles);
        const prepared = yield* prepareExecutor({
          sessionId,
          purpose: session.purpose,
          workspace: provisioned.workspace,
          workspaceImage: provisioned.workspaceImage,
          captured: true,
          restoredFrom: replanned.restoredFrom,
          onFailure: (message, failure) =>
            settleSession(
              sessionId,
              "failed",
              launchEndWords(failure === undefined ? message : failure),
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            ),
          abandon: (workspace, message) => abandonExecutor(ctx, workspace, message),
          ...(waking ? {} : { warmHarness: session.harness }),
          ...(hold.launchLayout.layout === "person" ||
          (hold.launchLayout.layout === "shared" && hold.launchLayout.recorded)
            ? {
                layout: {
                  launch: hold.launchLayout,
                  launchId: standbyLaunch,
                  worktreeId: session.worktreeId,
                  fallback: {
                    // What the standby's create wrote, and asked for (`platformShape("shell")`).
                    credentials:
                      hold.launchLayout.layout === "person"
                        ? standbyLogins.get(claimedEntry.id)
                        : undefined,
                    asked:
                      hold.launchLayout.layout === "person" && standbyLogins.has(claimedEntry.id)
                        ? platformShape("shell").credentialAttempts[0]
                        : undefined,
                    harness: session.harness,
                    dotfiles: (dotfiles?.archives ?? []).map((archive) => ({
                      data: archive.data,
                      manager: archive.manager,
                      bootstrap: archive.bootstrap,
                    })),
                  },
                },
              }
            : {}),
        });
        standbyLogins.delete(claimedEntry.id);
        hold.setupSkippedFrom = prepared.setupSkippedFrom;
        if (dotfiles !== null) {
          claimedPerson = {
            executorLayout: prepared.layout,
            layoutFallback: prepared.fallback,
            opencodeRestored: prepared.opencode,
            personDotfiles: prepared.layout === "person" ? dotfiles.archives : [],
            dotfiles: {
              repository:
                dotfiles.repository === null
                  ? null
                  : { url: dotfiles.repository.url, ref: dotfiles.repository.ref },
              snapshotSha: dotfiles.snapshotSha,
              notApplied: withDotfilesNotApplied(
                dotfiles.notApplied,
                { repository: dotfiles.repository, snapshotSha: dotfiles.snapshotSha },
                prepared.dotfilesNotApplied,
              ),
            },
          };
        }
      }
      return { provisioned, claimedPerson };
    });

    return ClaimedStandbyStarts.of({ startClaimedStandby });
  });

  static readonly layerNoDeps: Layer.Layer<
    ClaimedStandbyStarts,
    never,
    | LaunchHooksLink
    | SessionsRepo
    | HotWorkspacesRepo
    | SessionSocketHost
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | LaunchRegistry
    | SessionGates
    | PersonDotfiles
    | ExecutorPrep
    | Standbys
    | ProcessWatch
    | SessionReconciles
    | ColdExecutors
    | FreshExecutorClaims
  > = Layer.effect(this, this.make);
}
