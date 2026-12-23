import { ComputePlacementRepo, OrganizationMembersRepo } from "@mend/db";
import { type OrganizationId } from "@mend/domain";
import {
  isCloudPlacementTarget,
  isHardwarePlacementTarget,
  SERVER_COMPUTE_PLACEMENT,
  type Session,
} from "@mend/domain/workbench";
import { asSealantUser, SealantNodes } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Clock, Context, Effect, Layer, Result } from "effect";

import { CaptureRuntime } from "../../capture-runtime.ts";
import { LaunchRefusedError } from "../refusals.ts";
import { resolvePlacementFromState, type ResolvedComputePlacement } from "./resolve.ts";
import { createPlacementReservationTracker } from "./scheduler.ts";

export interface ResolveLaunchPlacementInput {
  readonly session: Pick<Session, "ownerUserId" | "requestedPlacement"> & {
    readonly id?: Session["id"];
  };
  readonly organizationId: OrganizationId;
  readonly launcherUserId: string;
  readonly deviceId?: string | null;
}

/** Resolves where a session's cold executor should launch: the server or a paired compute node. */
export interface ComputePlacementShape {
  readonly resolveForLaunch: (
    input: ResolveLaunchPlacementInput,
  ) => Effect.Effect<ResolvedComputePlacement, LaunchRefusedError>;
  /** True when the user's account-wide default targets their own paired hardware (`local` or `node`). */
  readonly prefersHardware?: (userId: string) => Effect.Effect<boolean>;
}

/**
 * Compute placement resolution for launches (`docs/adr/0030-local-compute-mend-node.md`).
 * Strict single-owner v1: a paired node belongs to one person and never runs another member's
 * launch.
 */
export class ComputePlacement extends Context.Service<ComputePlacement, ComputePlacementShape>()(
  "@mend/sessions/engine/placement/ComputePlacement",
) {
  static readonly make: Effect.Effect<
    ComputePlacementShape,
    never,
    | ComputePlacementRepo
    | SealantNodes
    | OrganizationMembersRepo
    | DeploymentConfig
    | CaptureRuntime
  > = Effect.gen(function* () {
    const repo = yield* ComputePlacementRepo;
    const sealantNodes = yield* SealantNodes;
    const organizationMembers = yield* OrganizationMembersRepo;
    const deployment = yield* DeploymentConfig;
    const captureRuntime = yield* CaptureRuntime;
    const captureEnabled = captureRuntime.enabled;
    const clock = yield* Clock.Clock;
    const reservations = createPlacementReservationTracker();

    const resolveForLaunch = Effect.fn("ComputePlacement.resolveForLaunch")(function* (
      input: ResolveLaunchPlacementInput,
    ) {
      const { session, organizationId, launcherUserId, deviceId } = input;
      if (session.ownerUserId === null) {
        if (isHardwarePlacementTarget(session.requestedPlacement)) {
          return yield* new LaunchRefusedError({
            reason: "compute-placement",
            message:
              "A paired node belongs to one person and requires an identified session owner.",
          });
        }
        return { kind: "server", fallbackNote: null } satisfies ResolvedComputePlacement;
      }
      // Personal nodes belong to one person; another member's launch never lands on someone else's
      // personal computer (cloud sessions can still schedule onto org-scoped team machines).
      if (launcherUserId !== session.ownerUserId) {
        if (isHardwarePlacementTarget(session.requestedPlacement)) {
          return yield* new LaunchRefusedError({
            reason: "compute-placement",
            message:
              "A paired node belongs to one person and cannot run another member's launch. Move the session to the server instead.",
          });
        }
        return { kind: "server", fallbackNote: null } satisfies ResolvedComputePlacement;
      }

      const preferenceTarget =
        session.requestedPlacement !== null
          ? null
          : ((yield* repo.forUser(session.ownerUserId, deviceId ?? null)).effective?.target ??
            null);
      const effective = session.requestedPlacement ?? preferenceTarget ?? SERVER_COMPUTE_PLACEMENT;
      if (effective.kind === "server") {
        return { kind: "server", fallbackNote: null } satisfies ResolvedComputePlacement;
      }

      const role = yield* organizationMembers.roleOf(organizationId, session.ownerUserId);
      const ownerIsActiveMember = role !== null;
      const pairedNodesSupported = captureEnabled && deployment.sessionEndpoint !== undefined;
      const unsupportedReason = !captureEnabled
        ? "Paired nodes require capture mode, which is not enabled on this server."
        : "Paired nodes require a published session channel endpoint (MEND_SESSION_ENDPOINT) on this server.";

      // Fast refusal before touching Sealant if membership or server capability already disqualifies.
      if (!ownerIsActiveMember || !pairedNodesSupported) {
        const early = resolvePlacementFromState({
          sessionTarget: session.requestedPlacement,
          preferenceTarget,
          nodes: [],
          ownerIsActiveMember,
          pairedNodesSupported,
          unsupportedReason,
        });
        if (!early.ok) {
          return yield* new LaunchRefusedError({
            reason: "compute-placement",
            message: early.message,
          });
        }
        return early.placement;
      }

      const nodesResult = yield* sealantNodes
        .list(session.ownerUserId, { organizationId })
        .pipe(asSealantUser(session.ownerUserId), Effect.result);
      if (Result.isFailure(nodesResult)) {
        if (effective.kind === "cloud" || effective.fallbackToServer === true) {
          yield* Effect.logWarning(
            "compute placement: paired node list failed · falling back to server",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id ?? "pre-create",
              organizationId,
              nodeId:
                effective.kind === "node"
                  ? effective.nodeId
                  : effective.kind === "local"
                    ? (effective.preferredNodeId ?? "local")
                    : "cloud",
              error: nodesResult.failure.message,
            }),
          );
          return {
            kind: "server",
            fallbackNote:
              effective.kind === "cloud"
                ? null
                : "Paired node status could not be checked · running on server instead.",
          } satisfies ResolvedComputePlacement;
        }
        return yield* new LaunchRefusedError({
          reason: "compute-placement",
          message: `Paired node status could not be checked: ${nodesResult.failure.message}`,
          cause: nodesResult.failure,
        });
      }

      const orgScopedNodes = nodesResult.success.filter(
        (node) => node.organizationId === null || node.organizationId === organizationId,
      );
      const nowMs = yield* clock.currentTimeMillis;
      const outcome = resolvePlacementFromState({
        sessionTarget: session.requestedPlacement,
        preferenceTarget,
        nodes: orgScopedNodes,
        pendingReservationsByNodeId: reservations.snapshot(nowMs),
        ownerIsActiveMember,
        pairedNodesSupported,
        unsupportedReason,
      });
      if (!outcome.ok) {
        return yield* new LaunchRefusedError({
          reason: "compute-placement",
          message: outcome.message,
        });
      }
      // Hold a short-lived placement reservation on real cloud launches so concurrent starts
      // spread across machines before the next 20 s heartbeat reflects the new container.
      if (
        effective.kind === "cloud" &&
        session.id !== undefined &&
        outcome.placement.kind === "node"
      ) {
        reservations.reserve(outcome.placement.node.nodeId, nowMs);
      }
      return outcome.placement;
    });

    const prefersHardware = Effect.fnUntraced(function* (userId: string) {
      const snapshot = yield* repo.forUser(userId, null);
      return (
        isHardwarePlacementTarget(snapshot.account?.target) ||
        isCloudPlacementTarget(snapshot.account?.target)
      );
    });

    return ComputePlacement.of({ resolveForLaunch, prefersHardware });
  });

  static readonly layerNoDeps: Layer.Layer<
    ComputePlacement,
    never,
    | ComputePlacementRepo
    | SealantNodes
    | OrganizationMembersRepo
    | DeploymentConfig
    | CaptureRuntime
  > = Layer.effect(this, this.make);

  static readonly layer: Layer.Layer<
    ComputePlacement,
    never,
    | ComputePlacementRepo
    | SealantNodes
    | OrganizationMembersRepo
    | DeploymentConfig
    | CaptureRuntime
  > = this.layerNoDeps;

  /**
   * Server-only placement for tests and deployments without paired nodes: resolves to `server`
   * unless a session explicitly demanded a node without fallback.
   */
  static readonly layerServerOnly: Layer.Layer<ComputePlacement> = Layer.succeed(
    this,
    ComputePlacement.of({
      resolveForLaunch: ({ session }) => {
        if (
          isHardwarePlacementTarget(session.requestedPlacement) &&
          session.requestedPlacement.fallbackToServer !== true
        ) {
          return Effect.fail(
            new LaunchRefusedError({
              reason: "compute-placement",
              message: "Paired nodes are not enabled in this environment.",
            }),
          );
        }
        return Effect.succeed({
          kind: "server",
          fallbackNote: isHardwarePlacementTarget(session.requestedPlacement)
            ? "Paired nodes are not enabled here · running on server instead."
            : null,
        });
      },
      prefersHardware: () => Effect.succeed(false),
    }),
  );
}
