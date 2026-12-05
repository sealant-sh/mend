import type { OrganizationSettingsRepo } from "@mend/db";
import { type SessionsRepo } from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type WorkspaceRef,
  SealantCaptures,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Option, Duration, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  type WorkspaceLookup,
  ENDED_DRAIN_STATES,
  workspaceIsLive,
  workspaceMissing,
} from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What WorkspaceLookups offers the rest of the engine. */
export interface WorkspaceLookupsShape {
  readonly lookupWorkspace: (workspaceId: SealantWorkspaceId) => Effect.Effect<WorkspaceLookup>;
  readonly workspaceState: (
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<"unknown" | "kept" | "dead" | "answering">;
  readonly awaitTerminated: (workspaceId: SealantWorkspaceId) => Effect.Effect<boolean>;
}

/**
 * What the platform says of one workspace, without running anything in it.
 */
export class WorkspaceLookups extends Context.Service<WorkspaceLookups, WorkspaceLookupsShape>()(
  "@mend/sessions/engine/capture/WorkspaceLookups",
) {
  static readonly make: Effect.Effect<
    WorkspaceLookupsShape,
    never,
    SessionPrincipals | SealantPlatformServices | CaptureDrainPolicy
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantCaptures = yield* SealantCaptures;
    const sealantProcesses = yield* SealantProcesses;
    const drainPolicy = yield* CaptureDrainPolicy;
    const { capture } = yield* SessionPrincipals;

    /**
     * What the platform says of one workspace, without running anything in it: `found` (live:
     * queued · running · ready, with its status), `gone` (stopped, or no such workspace),
     * `unknown` (no answer). Capture mode: any other terminal status (`retained`, `failed`,
     * `cancelled`) is `kept` — sealant retains a capture executor that ended without a completed
     * final flush (cross-repo decision 2), so its disk may hold work only it has, and sealant may
     * boot it again to save it; until sealant says otherwise its lease and its token stay (e2e run
     * 5). What sealant last observed of its drain says otherwise (e2e9 F-A: a `docker stop` outside
     * Mend that saved read `stopping` for good, sealant reporting it `failed` with its container
     * removed): a `failed` or `cancelled` executor whose drain ended (`stopped` — removed after
     * it — `saved`, `gone`, `discarded`) and that sealant does not retain is `gone`. So is a launch
     * that never ran an executor (no drain recorded, no runtime: its image build failed): no
     * disk holds anything of it, and sealant refused to stop it as "still launching" for good, so
     * its session read `stopping · saving` until the machine was wiped (RC 3, 2026-10-11).
     * Retained, still draining or kept, or a drain sealant cannot be asked about (SDK 0.37.2),
     * stays `kept`.
     */
    const lookupWorkspace = (workspaceId: SealantWorkspaceId): Effect.Effect<WorkspaceLookup> =>
      sealantWorkspaces.workspaceStatus(workspaceId).pipe(
        Effect.flatMap((status): Effect.Effect<WorkspaceLookup> => {
          const workspace: WorkspaceRef = { id: workspaceId };
          if (workspaceIsLive(status)) {
            return Effect.succeed({ kind: "found", workspace, status } as const);
          }
          if (capture === null || status === "stopped") {
            return Effect.succeed({ kind: "gone", status } as const);
          }
          const kept: WorkspaceLookup = { kind: "kept", workspace, status };
          if (status !== "failed" && status !== "cancelled") return Effect.succeed(kept);
          return sealantCaptures.captureDrain(workspaceId).pipe(
            Effect.flatMap(
              (drain): Effect.Effect<WorkspaceLookup, SealantPlatformError> =>
                drain.kind === "drain"
                  ? Effect.succeed(
                      !drain.retained && ENDED_DRAIN_STATES.has(drain.state)
                        ? { kind: "gone", status }
                        : kept,
                    )
                  : drain.kind === "none"
                    ? sealantWorkspaces
                        .launchedRuntime(workspace.id)
                        .pipe(
                          Effect.map(
                            (launched): WorkspaceLookup =>
                              launched === "never" ? { kind: "gone", status } : kept,
                          ),
                        )
                    : Effect.succeed(kept),
            ),
            Effect.orElseSucceed(() => kept),
          );
        }),
        Effect.catch((error) =>
          Effect.succeed(
            workspaceMissing(error)
              ? ({ kind: "gone", status: "missing" } as const)
              : ({ kind: "unknown", error: String(error) } as const),
          ),
        ),
      );

    /**
     * Does the executor still answer? `dead` only on what the platform positively says: a
     * terminal status (stopped · failed · cancelled) or no such workspace. A live status is
     * confirmed with a one-shot exec, because a killed container stays `ready` on the control
     * plane until something touches it (observed three minutes after `docker kill` in the local
     * proof). Anything else — a sealant error, a timeout, an exec that did not answer — is
     * `unknown`: no pickup, no fence, look again on the next tick (ADR-0002 "Replacement and
     * pickup": confirm termination through the platform first).
     */
    const workspaceState = (workspaceId: SealantWorkspaceId) =>
      lookupWorkspace(workspaceId).pipe(
        Effect.flatMap((lookup) => {
          if (lookup.kind === "gone") return Effect.succeed("dead" as const);
          if (lookup.kind === "unknown") return Effect.succeed("unknown" as const);
          // Ended on its runtime, kept by the platform for recovery: never dead to Mend.
          if (lookup.kind === "kept") return Effect.succeed("kept" as const);
          return sealantProcesses.exec(lookup.workspace.id, ["true"]).pipe(
            Effect.map((result) => (result.exitCode === 0 ? "answering" : "unknown")),
            Effect.timeoutOption(Duration.seconds(30)),
            Effect.map(Option.getOrElse(() => "unknown" as const)),
            Effect.catch(() => Effect.succeed("unknown" as const)),
          );
        }),
      );

    /**
     * Watch the platform until it reports the workspace terminated (a terminal status, or no
     * such workspace), bounded. True once observed.
     */
    const awaitTerminated = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      const deadline =
        clock.currentTimeMillisUnsafe() + Duration.toMillis(drainPolicy.terminationWait);
      while (true) {
        const lookup = yield* lookupWorkspace(workspaceId);
        if (lookup.kind === "gone") return true;
        if (clock.currentTimeMillisUnsafe() >= deadline) return false;
        yield* Effect.sleep(drainPolicy.pollInterval);
      }
    });

    return WorkspaceLookups.of({ lookupWorkspace, workspaceState, awaitTerminated });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceLookups,
    never,
    SessionPrincipals | SealantPlatformServices | CaptureDrainPolicy
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceLookups,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | CaptureDrainPolicy
    | SessionsRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer)));
}
