import {
  SessionProcessesRepo,
  ServicesRepo,
  type OrganizationSettingsRepo,
  type SessionsRepo,
} from "@mend/db";
import { SessionProcessId, type ServiceId } from "@mend/domain";
import type { NetworkConfig } from "@mend/network";
import { asSealantUser } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";

/** A call about a process or a Service run as the owner of its session, as every call about a session is. */
export interface ProcessOwnershipShape {
  readonly ownedByProcess: (
    processId: SessionProcessId,
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly ownedByService: (
    serviceId: ServiceId,
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** A call about a process or a Service run as the owner of its session, as every call about a session is. */
export class ProcessOwnership extends Context.Service<ProcessOwnership, ProcessOwnershipShape>()(
  "@mend/sessions/engine/launches/ProcessOwnership",
) {
  static readonly make: Effect.Effect<
    ProcessOwnershipShape,
    never,
    ServicesRepo | SessionPrincipals | SessionProcessesRepo
  > = Effect.gen(function* () {
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const { owned } = yield* SessionPrincipals;

    const ownedByProcess =
      (processId: SessionProcessId) =>
      <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        processes
          .byId(processId)
          .pipe(
            Effect.flatMap((process) =>
              process === null ? self.pipe(asSealantUser(null)) : owned(process.sessionId)(self),
            ),
          );

    const ownedByService =
      (serviceId: ServiceId) =>
      <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        services
          .byId(serviceId)
          .pipe(
            Effect.flatMap((service) =>
              service === null ? self.pipe(asSealantUser(null)) : owned(service.sessionId)(self),
            ),
          );

    return ProcessOwnership.of({ ownedByProcess, ownedByService });
  });
  static readonly layerNoDeps: Layer.Layer<
    ProcessOwnership,
    never,
    ServicesRepo | SessionPrincipals | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ProcessOwnership,
    never,
    | ServicesRepo
    | (
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | SessionsRepo
        | NetworkConfig
      )
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(SessionPrincipals.layer))),
  );
}
