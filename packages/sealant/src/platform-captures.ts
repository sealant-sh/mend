import type {
  WorkspaceCaptureReplanned,
  WorkspaceCaptureStatus,
  WorkspaceCaptureOwnerMap,
} from "@sealant/sdk";
import {
  flushWorkspaceCaptureOp,
  getWorkspaceCaptureStatusOp,
  replanWorkspaceCaptureOp,
} from "@sealant/sdk/effect";
import { Effect, Stream } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import { type PlatformCall } from "./platform-call.ts";
import {
  type CaptureFlushKind,
  captureStatusOf,
  type WorkspaceCaptureDrainReading,
  captureDrainOf,
} from "./platform-readings.ts";


/** A capture-sourced workspace's captures: what the executor holds, flushed, replanned, and what sealant observed of its drain. */
export interface SealantCapturesShape {
  /** What sealant last observed of the executor's drain (`captureDrainOf`), stopping nothing. */
  readonly captureDrain: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceCaptureDrainReading, SealantPlatformError>;
  /**
   * Capture-sourced workspaces (sealantd ADR-0015): ship and register what the executor holds.
   * `suspend` (a checkpoint, a mode switch) forces a small-class capture and ships the queue;
   * processes keep running. `final` is for an executor that is ending: sealantd stops admitting
   * processes, ends every managed one, snapshots the small and the bulk class, then ships until
   * nothing is pending, and says `complete: true` only when all of that happened.
   */
  readonly captureFlush: (
    workspaceId: string,
    kind: CaptureFlushKind,
  ) => Effect.Effect<WorkspaceCaptureStatus, SealantPlatformError>;
  /**
   * Capture-sourced workspaces: the daemon's capture queue as it stands, nothing flushed and
   * nothing snapped — `pending`, what registered, and (from a daemon that reports them) a snap
   * that is failing (`lastSnapError`, `snapFailingSinceUnixMs`, `snapsFailed`), unreadable paths,
   * a bulk build under way. Cheap: what Mend polls while a session runs. Null is kept for callers
   * that handle a platform that cannot say.
   */
  readonly captureStatus: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceCaptureStatus | null, SealantPlatformError>;
  /**
   * Capture-sourced workspaces (sealantd 0.15 `capture.replan`): the daemon asks the session
   * channel for its plan again with no worktree named, delta-materialises the answer over its disk
   * and captures under the answered worktree and epoch from then on. The claim hook for a standby
   * executor; idempotent (`unchanged: true`).
   */
  readonly captureReplan: (
    workspaceId: string,
    /**
     * The owner map the claim needs, or null for none (sealant#333): sealant refuses a standby
     * booted with another (`owner-map-mismatch`) before its daemon is reached. Absent: nothing is
     * compared.
     */
    options?: { readonly expectedOwnerMap: WorkspaceCaptureOwnerMap | null },
  ) => Effect.Effect<WorkspaceCaptureReplanned, SealantPlatformError>;
}

/**
 * A capture-sourced workspace's captures: what the executor holds, flushed, replanned, and what sealant observed of its drain. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`).
 */
export class SealantCaptures extends Context.Service<SealantCaptures, SealantCapturesShape>()(
  "@mend/sealant/SealantCaptures",
) {}

/**
 * `SealantCaptures` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantCaptures extends Context.Service<PrincipalSealantCaptures, SealantCapturesShape>()(
  "@mend/sealant/PrincipalSealantCaptures",
) {}

/** `SealantCaptures` as the owner `call` acts for. Building one is a handful of closures. */
export const makeCaptures = (call: PlatformCall): SealantCapturesShape => {
  const { asOwner, details, onFacade, requireProcessUserRoutes, ownerOf, env, sdk, reading } = call;

  const captureDrain = reading(captureDrainOf);
  const captureFlush = (workspaceId: string, kind: CaptureFlushKind) =>
    asOwner((ownerUserId) => flushWorkspaceCaptureOp(workspaceId, { ownerUserId, kind })).pipe(
      Effect.flatMap(captureStatusOf),
    );
  const captureStatus = Effect.fn("SealantCaptures.captureStatus")((workspaceId: string) =>
    asOwner((ownerUserId) => getWorkspaceCaptureStatusOp(workspaceId, { ownerUserId })).pipe(
      Effect.flatMap(captureStatusOf),
    ),
  );
  const captureReplan = (
    workspaceId: string,
    options?: { readonly expectedOwnerMap: WorkspaceCaptureOwnerMap | null },
  ) => {
    const expected = options?.expectedOwnerMap;
    return asOwner((ownerUserId) =>
      replanWorkspaceCaptureOp(workspaceId, {
        ownerUserId,
        ...(expected === undefined
          ? {}
          : {
              expectedOwnerMap:
                expected === null
                  ? null
                  : {
                      gid: expected.gid,
                      worktreeUid: expected.worktreeUid,
                      people: expected.people.map(({ id, uid }) => ({ id, uid })),
                    },
            }),
      }),
    ).pipe(
      Effect.map(
        (result): WorkspaceCaptureReplanned => ({
          worktreeId: result.worktreeId,
          epoch: result.epoch,
          ...(result.headN === undefined ? {} : { headN: result.headN }),
          ...(result.headCaptureId === undefined ? {} : { headCaptureId: result.headCaptureId }),
          filesWritten: result.filesWritten,
          bytesWritten: result.bytesWritten,
          filesSkipped: result.filesSkipped,
          bytesSkipped: result.bytesSkipped,
          removed: result.removed,
          unchanged: result.unchanged,
          ...(result.controlScope === undefined ? {} : { controlScope: result.controlScope }),
        }),
      ),
    );
  };

  return {
    captureDrain,
    captureFlush,
    captureStatus,
    captureReplan,
  };
};

/**
 * `SealantCaptures` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const capturesVia = (current: Effect.Effect<SealantCapturesShape, SealantPlatformError>): SealantCapturesShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantCapturesShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  const viaStream = <A>(
    call: (client: SealantCapturesShape) => Stream.Stream<A, SealantPlatformError>,
  ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));
  return {
        captureDrain: (workspaceId) => via((c) => c.captureDrain(workspaceId)),
        captureFlush: (workspaceId, kind) => via((c) => c.captureFlush(workspaceId, kind)),
        captureStatus: (workspaceId) => via((c) => c.captureStatus(workspaceId)),
        captureReplan: (workspaceId, options) => via((c) => c.captureReplan(workspaceId, options)),
  };
};
