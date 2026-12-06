import { logFailure, untraced } from "@mend/telemetry";
import type {
  WorkspaceBind,
  WorkspaceBindOptions,
  CreateOptions,
  WorkspaceProcessUserCapability,
  WorkspaceStatus,
} from "@sealant/sdk";
import { SealantBoatError, SealantError } from "@sealant/sdk";
import {
  cancelWorkspaceCreateOp,
  clearWorkspaceSshUserOp,
  createWorkspace as createSdkWorkspace,
  type CreateWorkspaceOptions,
  expireWorkspaceOp,
  getWorkspaceCreateOp,
  type SealantWaitTimeoutError,
  stopWorkspace as stopSdkWorkspace,
  stopWorkspaceOp,
  type WaitReadyOptions,
  Workspaces,
  type WorkspaceSettledError,
} from "@sealant/sdk/effect";
import { Duration, Effect, Fiber } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import {
  facadeFailureOf,
  type PlatformCall,
  toPlatformError,
  imageBuildFailure,
} from "./platform-call.ts";
import {
  type WorkspaceStopOptions,
  type WorkspaceStopAnswer,
  runtimeDeadlineOf,
  bootedImageOf,
  workspacePhaseOf,
  workspaceStopAnswerOf,
  runtimeResourceIdOf,
  type ExecutorScope,
  executorScopeOf,
  type LaunchedRuntime,
  launchedRuntimeOf,
  type WorkspaceByKey,
  workspaceByKeyOf,
  type WorkspaceCreateFence,
  workspaceCreateFenceOf,
  type WorkspaceCreateLaunch,
  type CreatedWorkspace,
  type LaunchProgress,
} from "./platform-readings.ts";
import { withSealantRequestPriority } from "./request-priority.ts";

/** A workspace's life on the platform: its create (keyed, fenced, found again), its status and launch, restart, stop and TTL, its binds, and what sealant reports of its runtime. */
export interface SealantWorkspacesShape {
  /**
   * `launch.idempotencyKey` makes the create idempotent for the owner: a repeated create returns
   * the workspace the first one made, and `findWorkspaceByKey` finds it when the answer was lost.
   */
  readonly createWorkspace: (
    options: CreateOptions,
    launch?: WorkspaceCreateLaunch,
    /**
     * Runs beside the wait for the workspace to be ready, given its id as soon as the control
     * plane accepted the create, and is interrupted once it is ready or the create fails: what
     * lets a launch say whether the platform is still building the image or booting the executor.
     */
    watch?: (workspaceId: string) => Effect.Effect<void>,
  ) => Effect.Effect<CreatedWorkspace, SealantPlatformError>;
  /** The workspace a keyed create made (`workspaceByKeyOf`). */
  readonly findWorkspaceByKey: (key: string) => Effect.Effect<WorkspaceByKey, SealantPlatformError>;
  /**
   * Fence a keyed create whose answer was lost (`workspaceCreateFenceOf`): after `cancelled`,
   * nothing is ever made under the key.
   */
  readonly fenceWorkspaceCreate: (
    key: string,
  ) => Effect.Effect<WorkspaceCreateFence, SealantPlatformError>;
  /**
   * The workspace's status as sealant reports it now. Fails with the platform's 404
   * (`WorkspaceNotFoundError`) for a workspace it does not know, or no longer knows.
   */
  readonly workspaceStatus: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceStatus, SealantPlatformError>;
  /**
   * Relaunch a workspace into a fresh runtime (`Workspaces.restart`) and wait until it is ready
   * again, woken by its events.
   */
  readonly restartWorkspace: (workspaceId: string) => Effect.Effect<void, SealantPlatformError>;
  /**
   * Whether the workspace's processes can start as a person (sealant#343): `supported` only when
   * the sealantd of the image it booted reports `exec.user`; `unknown` when sealant does not say.
   */
  readonly workspaceProcessUser: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceProcessUserCapability, SealantPlatformError>;
  /**
   * sealant's gateway runs the workspace's SSH sessions as root from the next session channel on
   * (`DELETE /v1/workspaces/:id/ssh-user`, sealant#348).
   */
  readonly sshAsRoot: (workspaceId: string) => Effect.Effect<void, SealantPlatformError>;
  /** Where a launch has got (`LaunchProgress`), in one read. */
  readonly launchProgress: (
    workspaceId: string,
  ) => Effect.Effect<LaunchProgress, SealantPlatformError>;
  /**
   * Ask the platform to stop the workspace, and say what it observed (`WorkspaceStopState`). Only
   * `stopped` is a termination; anything else is watched until the platform reports one.
   */
  readonly stopWorkspace: (
    workspaceId: string,
    options?: WorkspaceStopOptions,
  ) => Effect.Effect<WorkspaceStopAnswer, SealantPlatformError>;
  /**
   * The executor's runtime identity (`runtimeResourceIdOf`): what a completion attestation names.
   * Null while no runtime is launched.
   */
  readonly runtimeResourceId: (
    workspaceId: string,
    /** Only the runtime of this launch: another launch's reads null. */
    launchId?: string,
  ) => Effect.Effect<string | null, SealantPlatformError>;
  /** Whether an executor ever ran for the workspace's current launch (`launchedRuntimeOf`). */
  readonly launchedRuntime: (
    workspaceId: string,
  ) => Effect.Effect<LaunchedRuntime, SealantPlatformError>;
  /** The control scope the workspace's executor mounts (`executorScopeOf`). */
  readonly executorScope: (
    workspaceId: string,
  ) => Effect.Effect<ExecutorScope | null, SealantPlatformError>;
  /**
   * When the runtime itself ends this workspace's executor, whatever anyone asks: what a planned
   * drain ahead of the platform's cap counts back from. Null where the runtime imposes no lifetime
   * (Docker, Kubernetes) or no runtime is launched yet.
   */
  readonly runtimeDeadline: (
    workspaceId: string,
  ) => Effect.Effect<Date | null, SealantPlatformError>;
  /** The image the workspace's latest launch booted (`bootedImageOf`). */
  readonly bootedImage: (workspaceId: string) => Effect.Effect<string | null, SealantPlatformError>;
  /** Re-arm the workspace TTL and return the platform's exact resulting expiry. */
  readonly expireWorkspace: (
    workspaceId: string,
    ttlSeconds: number,
  ) => Effect.Effect<Date | null, SealantPlatformError>;
  /**
   * Point a standby workspace's working directory (or a bindable extra mount) at one
   * subdirectory of its root (Mend ADR-0001, sealantd ADR-0014). Waits for the workspace to be
   * ready first: the daemon applies the bind over its control connection.
   */
  readonly bindWorkspace: (
    workspaceId: string,
    options: WorkspaceBindOptions,
  ) => Effect.Effect<ReadonlyArray<WorkspaceBind>, SealantPlatformError>;
}

/**
 * A workspace's life on the platform: its create (keyed, fenced, found again), its status and launch, restart, stop and TTL, its binds, and what sealant reports of its runtime. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreatorLayer`, in `@mend/sessions`).
 */
export class SealantWorkspaces extends Context.Service<SealantWorkspaces, SealantWorkspacesShape>()(
  "@mend/sealant/SealantWorkspaces",
) {}

/**
 * `SealantWorkspaces` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreatorLayer`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantWorkspaces extends Context.Service<
  PrincipalSealantWorkspaces,
  SealantWorkspacesShape
>()("@mend/sealant/PrincipalSealantWorkspaces") {}

/** The create a launch asks for, without the wait the SDK's create no longer makes. */
const createOptionsOf = (options: CreateOptions): CreateWorkspaceOptions => {
  const {
    wait: _wait,
    onEvent: _onEvent,
    readyTimeoutMs: _readyTimeoutMs,
    imageBuildTimeoutMs: _imageBuildTimeoutMs,
    ...create
  } = options;
  return create;
};

/** The create's own bounds on its readiness, as `Workspaces.waitReady` takes them. */
const readyBoundsOf = (options: CreateOptions): WaitReadyOptions => ({
  ...(options.readyTimeoutMs === undefined
    ? {}
    : { readyTimeout: Duration.millis(options.readyTimeoutMs) }),
  ...(options.imageBuildTimeoutMs === undefined
    ? {}
    : { imageBuildTimeout: Duration.millis(options.imageBuildTimeoutMs) }),
});

/**
 * The code a launch that settled where it will never be ready fails with, as the SDK's facade
 * (`workspace.ready()`) gave it: the image build's stall or time limit, the owner-map and resource
 * gateway refusals as sealant said them, else `workspace_not_ready`.
 */
const settledCode = (code: string | undefined): string => {
  if (code === "image-build-stalled") return "workspace_image_build_stalled";
  if (code === "image-build-timeout") return "workspace_image_build_timeout";
  if (
    code === "owner-map-unsupported" ||
    code === "owner-map-unverified" ||
    code === "gateway-unavailable"
  ) {
    return code;
  }
  return "workspace_not_ready";
};

/** A launch that settled where it will never be ready, with Boat's account when Boat refused it. */
const settledFailure = (settled: WorkspaceSettledError): SealantError => {
  const code = settledCode(settled.error?.code);
  const boat = settled.error?.boat;
  return boat === undefined
    ? new SealantError(settled.message, { code })
    : new SealantBoatError(settled.message, boat, { code });
};

/**
 * A readiness bound that ran out. A launch this create started (not a replay of an earlier one) is
 * asked to stop, so its runtime does not run to the platform's cap; the bound is what the caller
 * sees, whatever the stop request answers.
 */
const readinessGaveUp = (
  timedOut: SealantWaitTimeoutError,
  workspaceId: string,
  ownerUserId: string,
  started: boolean,
) =>
  (started
    ? stopWorkspaceOp(workspaceId, { ownerUserId }).pipe(
        Effect.as(" A stop was requested; the workspace has not been observed stopped."),
        Effect.orElseSucceed(() => " Requesting a stop failed; stop it yourself."),
      )
    : Effect.succeed("")
  ).pipe(
    Effect.flatMap((stop) =>
      Effect.fail(new SealantError(`${timedOut.message}${stop}`, { code: timedOut.code })),
    ),
  );

/** `SealantWorkspaces` as the owner `call` acts for. Building one is a handful of closures. */
export const makeWorkspaces = (call: PlatformCall): SealantWorkspacesShape => {
  const { asOwner, details, reading } = call;

  const createWorkspace = Effect.fn("SealantWorkspaces.createWorkspace")((
    options: CreateOptions,
    launch?: WorkspaceCreateLaunch,
    watch?: (workspaceId: string) => Effect.Effect<void>,
  ) => {
    // `credentialsHome` (sealant 0.39): the launcher's logins written into their own home, owned
    // by the uid their user will have, instead of `$HOME` and the environment.
    const keyed: CreateOptions =
      launch === undefined
        ? options
        : {
            ...options,
            idempotencyKey: launch.idempotencyKey,
            ...(launch.launchId === undefined ? {} : { launchId: launch.launchId }),
            ...(launch.credentialsHome === undefined
              ? {}
              : { credentialsHome: launch.credentialsHome }),
            ...(launch.sshAsOwner === true ? { sshAsOwner: true } : {}),
          };
    // `POST /v1/workspaces` carries the launch trace into sealant's build and boot, while the wait
    // for readiness and the `watch` progress poller stay untraced (SLNT-1438).
    return asOwner((ownerUserId) =>
      Effect.gen(function* () {
        const accepted = yield* createSdkWorkspace(createOptionsOf(keyed));
        const created: CreatedWorkspace = { id: accepted.workspaceId, name: accepted.name };
        const waitReady = Effect.flatMap(Workspaces, (workspaces) =>
          workspaces.waitReady(created.id, readyBoundsOf(keyed)),
        ).pipe(
          untraced,
          Effect.catchTags({
            SealantWaitTimeoutError: (timedOut) =>
              readinessGaveUp(timedOut, created.id, ownerUserId, accepted.replayed !== true),
            WorkspaceSettledError: (settled) => Effect.fail(settledFailure(settled)),
          }),
        );
        if (watch === undefined) return yield* Effect.as(waitReady, created);
        const watcher = yield* Effect.forkChild(
          watch(created.id).pipe(
            withSealantRequestPriority("normal"),
            untraced,
            logFailure("sealant: a workspace's provisioning watch failed", {
              workspaceId: created.id,
            }),
          ),
        );
        yield* waitReady.pipe(Effect.ensuring(Fiber.interrupt(watcher)));
        return created;
      }).pipe(Effect.mapError(facadeFailureOf)),
    ).pipe(Effect.mapError(imageBuildFailure));
  });
  const findWorkspaceByKey = Effect.fn("SealantWorkspaces.findWorkspaceByKey")((key: string) =>
    asOwner((ownerUserId) => getWorkspaceCreateOp(key, ownerUserId)).pipe(
      Effect.map(workspaceByKeyOf),
    ),
  );
  const fenceWorkspaceCreate = (key: string) =>
    asOwner((ownerUserId) => cancelWorkspaceCreateOp(key, { ownerUserId })).pipe(
      Effect.map(workspaceCreateFenceOf),
    );
  const workspaceStatus = Effect.fn("SealantWorkspaces.workspaceStatus")((workspaceId: string) =>
    details(workspaceId).pipe(Effect.map((read): WorkspaceStatus => read.status)),
  );
  const restartWorkspace = Effect.fn("SealantWorkspaces.restartWorkspace")((workspaceId: string) =>
    asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        workspaces
          .restart(workspaceId)
          .pipe(Effect.andThen(workspaces.waitReady(workspaceId).pipe(untraced))),
      ),
    ).pipe(Effect.asVoid),
  );
  const workspaceProcessUser = (workspaceId: string) =>
    details(workspaceId).pipe(
      Effect.map((read): WorkspaceProcessUserCapability => read.processUser ?? "unknown"),
    );
  const sshAsRoot = (workspaceId: string) =>
    asOwner((ownerUserId) => clearWorkspaceSshUserOp(workspaceId, { ownerUserId })).pipe(
      Effect.asVoid,
    );
  const launchProgress = (workspaceId: string) =>
    details(workspaceId).pipe(
      Effect.map(
        (read): LaunchProgress => ({
          phase: workspacePhaseOf(read),
          runtimeReported: read.runtime !== undefined,
        }),
      ),
    );
  // The SDK's stop waits for the runtime to go and reads what became of the drain. The options go
  // as given: the completion attestation whole, `sealedAt` included.
  const stopWorkspace = Effect.fn("SealantWorkspaces.stopWorkspace")(
    (workspaceId: string, options?: WorkspaceStopOptions) =>
      asOwner(() =>
        stopSdkWorkspace(workspaceId, options).pipe(Effect.mapError(facadeFailureOf)),
      ).pipe(Effect.map(workspaceStopAnswerOf)),
  );
  const runtimeResourceId = (workspaceId: string, launchId?: string) =>
    details(workspaceId).pipe(Effect.map((read) => runtimeResourceIdOf(read, launchId)));
  const launchedRuntime = reading(launchedRuntimeOf);
  const executorScope = reading(executorScopeOf);
  const runtimeDeadline = reading(runtimeDeadlineOf);
  const bootedImage = reading(bootedImageOf);
  const expireWorkspace = Effect.fn("SealantWorkspaces.expireWorkspace")(
    (workspaceId: string, ttlSeconds: number) =>
      asOwner((ownerUserId) => expireWorkspaceOp(workspaceId, { ownerUserId, ttlSeconds })).pipe(
        Effect.flatMap(({ expiresAt }) => {
          if (expiresAt === null) return Effect.succeed(null);
          return Effect.try({
            try: () => {
              const parsed = new Date(expiresAt);
              if (Number.isNaN(parsed.getTime())) {
                throw new Error(`Sealant returned an invalid workspace expiry: ${expiresAt}`);
              }
              return parsed;
            },
            catch: toPlatformError,
          });
        }),
      ),
  );
  const bindWorkspace = (workspaceId: string, options: WorkspaceBindOptions) =>
    asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.waitReady(workspaceId).pipe(
          untraced,
          Effect.andThen(
            workspaces.bind(workspaceId, {
              ...(options.mountPath === undefined ? {} : { mountPath: options.mountPath }),
              subpath: options.subpath,
            }),
          ),
        ),
      ),
    ).pipe(
      Effect.map(
        (result): ReadonlyArray<WorkspaceBind> =>
          result.binds.map((bind) => ({ mountPath: bind.mountPath, subpath: bind.subpath })),
      ),
    );

  return {
    createWorkspace,
    findWorkspaceByKey,
    fenceWorkspaceCreate,
    workspaceStatus,
    restartWorkspace,
    workspaceProcessUser,
    sshAsRoot,
    launchProgress,
    stopWorkspace,
    runtimeResourceId,
    launchedRuntime,
    executorScope,
    runtimeDeadline,
    bootedImage,
    expireWorkspace,
    bindWorkspace,
  };
};

/**
 * `SealantWorkspaces` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const workspacesVia = (
  current: Effect.Effect<SealantWorkspacesShape, SealantPlatformError>,
): SealantWorkspacesShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantWorkspacesShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  return {
    createWorkspace: (options, launch, watch) =>
      via((c) => c.createWorkspace(options, launch, watch)),
    findWorkspaceByKey: (key) => via((c) => c.findWorkspaceByKey(key)),
    fenceWorkspaceCreate: (key) => via((c) => c.fenceWorkspaceCreate(key)),
    workspaceStatus: (workspaceId) => via((c) => c.workspaceStatus(workspaceId)),
    restartWorkspace: (workspaceId) => via((c) => c.restartWorkspace(workspaceId)),
    workspaceProcessUser: (workspaceId) => via((c) => c.workspaceProcessUser(workspaceId)),
    sshAsRoot: (workspaceId) => via((c) => c.sshAsRoot(workspaceId)),
    launchProgress: (workspaceId) => via((c) => c.launchProgress(workspaceId)),
    stopWorkspace: (workspaceId, options) => via((c) => c.stopWorkspace(workspaceId, options)),
    runtimeResourceId: (workspaceId, launchId) =>
      via((c) => c.runtimeResourceId(workspaceId, launchId)),
    launchedRuntime: (workspaceId) => via((c) => c.launchedRuntime(workspaceId)),
    executorScope: (workspaceId) => via((c) => c.executorScope(workspaceId)),
    runtimeDeadline: (workspaceId) => via((c) => c.runtimeDeadline(workspaceId)),
    bootedImage: (workspaceId) => via((c) => c.bootedImage(workspaceId)),
    expireWorkspace: (workspaceId, ttlSeconds) =>
      via((c) => c.expireWorkspace(workspaceId, ttlSeconds)),
    bindWorkspace: (workspaceId, options) => via((c) => c.bindWorkspace(workspaceId, options)),
  };
};
