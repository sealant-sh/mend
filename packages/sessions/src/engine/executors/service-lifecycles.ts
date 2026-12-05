import {
  SessionsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
} from "@mend/db";
import { SealantWorkspaceId, type ServiceId } from "@mend/domain";
import {
  type ServiceStopCause,
  previewControlDecider,
  ServiceView,
  resolveServiceEndpoints,
  type SessionProcess,
} from "@mend/domain/workbench";
import { Effect, Clock, Context, Layer } from "effect";
import * as Semaphore from "effect/Semaphore";

import { ServiceHost } from "../../service-host.ts";
import { type AcceptedStart } from "../executors.ts";

/** What ServiceLifecycles offers the rest of the engine. */
export interface ServiceLifecyclesShape {
  readonly withServiceLifecycle: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly recordStop: (serviceId: ServiceId, cause: ServiceStopCause) => Effect.Effect<void>;
  readonly clearStop: (serviceId: ServiceId, cause: AcceptedStart) => Effect.Effect<void>;
  readonly readServiceView: (serviceId: ServiceId) => Effect.Effect<ServiceView>;
  readonly closeWorkspaceServiceForwards: (workspaceId: SealantWorkspaceId) => Effect.Effect<void>;
  readonly endServiceAttempt: (
    process: SessionProcess,
    how: "exited" | "stopped",
    exitCode: number | null,
  ) => Effect.Effect<void>;
}

/**
 * Service lifecycle transitions under one engine-local permit: stops, their previews, a Service's
 * view, and the end of an attempt with its forward.
 */
export class ServiceLifecycles extends Context.Service<ServiceLifecycles, ServiceLifecyclesShape>()(
  "@mend/sessions/engine/executors/ServiceLifecycles",
) {
  static readonly make: Effect.Effect<
    ServiceLifecyclesShape,
    never,
    | ServiceForwardsRepo
    | ServicesRepo
    | ServiceHost
    | ServiceObservationsRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const serviceObservations = yield* ServiceObservationsRepo;
    const previews = yield* PreviewsRepo;
    const previewControls = yield* PreviewControlsRepo;
    const serviceHost = yield* ServiceHost;

    // Service lifecycle calls are rare and may span platform I/O. One engine-local permit keeps
    // Stop, Restart, Run, and watcher cleanup ordered without holding a database transaction
    // across that I/O; compare-and-set persistence below protects stale cleanup after crashes.
    const serviceLifecycle = Semaphore.makeUnsafe(1);

    const withServiceLifecycle = Semaphore.withPermit(serviceLifecycle);

    const previewOfServiceAllocatingFirst = Effect.fnUntraced(function* (serviceId: ServiceId) {
      const service = yield* services.byId(serviceId);
      const session =
        service === null
          ? null
          : yield* sessions
              .byId(service.sessionId)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session !== null) {
        yield* previews
          .ensureForWorktree(session.worktreeId)
          .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.void));
      }
      return yield* previews.previewsOfService(serviceId);
    });

    const recordStop = Effect.fn("SessionEngine.recordStop")(function* (
      serviceId: ServiceId,
      cause: ServiceStopCause,
    ) {
      const person = previewControlDecider(cause);
      if (person === null) return;
      const ids = yield* previewOfServiceAllocatingFirst(serviceId);
      yield* Effect.forEach(
        ids,
        (previewId) =>
          previewControls.changeControl(previewId, {
            _tag: "Stop",
            by: person,
            at: new Date(clock.currentTimeMillisUnsafe()),
          }),
        { discard: true },
      );
    });

    const clearStop = Effect.fnUntraced(function* (serviceId: ServiceId, cause: AcceptedStart) {
      if (cause.kind !== "person") return;
      const ids = yield* previews.previewsOfService(serviceId);
      yield* Effect.forEach(
        ids,
        (previewId) => previewControls.changeControl(previewId, { _tag: "Start", seq: cause.seq }),
        { discard: true },
      );
    });

    const readServiceView = Effect.fnUntraced(function* (serviceId: ServiceId) {
      const service = yield* services.byId(serviceId);
      if (service === null) return yield* Effect.die(new Error(`Service ${serviceId} disappeared`));
      const attempts = yield* processes.listForService(service.id);
      const currentForward =
        service.currentForwardId === null
          ? null
          : yield* serviceForwards.byId(service.currentForwardId);
      const previousForward =
        currentForward === null || currentForward.supersedesForwardId === null
          ? null
          : yield* serviceForwards.byId(currentForward.supersedesForwardId);
      const latestObservation = yield* serviceObservations.latestForService(service.id);
      const session = yield* sessions.byId(service.sessionId).pipe(Effect.orDie);
      return new ServiceView({
        service,
        attempts,
        currentForward,
        previousForward,
        latestObservation,
        workspaceExpiresAt: session.workspaceExpiresAt,
        workspaceTtlRenewedAt: session.workspaceTtlRenewedAt,
        workspaceTtlRenewalFailedAt: session.workspaceTtlRenewalFailedAt,
        workspaceTtlRenewalError: session.workspaceTtlRenewalError,
        endpoints: resolveServiceEndpoints(service, currentForward),
        previousEndpoints: resolveServiceEndpoints(service, previousForward),
      });
    });

    const closeWorkspaceServiceForwards = Effect.fnUntraced(function* (
      workspaceId: SealantWorkspaceId,
    ) {
      yield* withServiceLifecycle(
        Effect.gen(function* () {
          const openForwards = (yield* serviceForwards.listOpen()).filter(
            (forward) => forward.sealantWorkspaceId === workspaceId,
          );
          for (const forward of openForwards) {
            yield* serviceHost.stop(forward.serviceId);
            yield* serviceForwards.markClosed(forward.id);
            yield* services.compareAndSetCurrentForward(forward.serviceId, forward.id, null);
          }
        }),
      );
    });

    /**
     * A Service attempt's end and its forward's close, in one lifecycle transition: a start
     * finishing meanwhile reads the attempt ended and binds nothing for it.
     */
    const endServiceAttempt = (
      process: SessionProcess,
      how: "exited" | "stopped",
      exitCode: number | null,
    ) =>
      withServiceLifecycle(
        Effect.gen(function* () {
          yield* processes.markExited(process.id, how, exitCode);
          if (process.serviceId === null) return;
          const service = yield* services.byId(process.serviceId);
          if (service === null || service.currentAttemptId !== process.id) return;
          yield* serviceHost.stop(service.id);
          if (service.currentForwardId !== null) {
            yield* serviceForwards.markClosed(service.currentForwardId);
            yield* services.compareAndSetCurrentForward(service.id, service.currentForwardId, null);
          }
        }),
      );

    return ServiceLifecycles.of({
      withServiceLifecycle,
      recordStop,
      clearStop,
      readServiceView,
      closeWorkspaceServiceForwards,
      endServiceAttempt,
    });
  });
  static readonly layer: Layer.Layer<
    ServiceLifecycles,
    never,
    | ServiceForwardsRepo
    | ServicesRepo
    | ServiceHost
    | ServiceObservationsRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
}
