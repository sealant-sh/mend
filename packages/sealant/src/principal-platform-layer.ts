import type { Config } from "effect";
import { Effect, Layer } from "effect";

import { type PrincipalSealantPlatformServices, SealantClients } from "./client.ts";
import { SealantEnv } from "./config.ts";
import type { SealantIdentityStore } from "./identity.ts";
import { capturesVia, PrincipalSealantCaptures } from "./platform-captures.ts";
import { controlPlaneVia, PrincipalSealantControlPlane } from "./platform-control-plane.ts";
import { SealantNodes } from "./platform-nodes.ts";
import { PrincipalSealantProcesses, processesVia } from "./platform-processes.ts";
import { PrincipalSealantRuns, runsVia } from "./platform-runs.ts";
import {
  PrincipalSealantWorkspaceAccess,
  workspaceAccessVia,
} from "./platform-workspace-access.ts";
import { PrincipalSealantWorkspaces, workspacesVia } from "./platform-workspaces.ts";
import { SealantSdkLayer } from "./sdk.ts";

/**
 * Every `PrincipalSealant*` service for whichever principal is in context, over one
 * `SealantClients`: its `forPrincipal` client reads the principal at each call, so one layer serves
 * every request and every session fiber. A call made for nobody fails with `NO_PRINCIPAL` before
 * anything is sent.
 */
export const PrincipalSealantPlatformLayer: Layer.Layer<
  PrincipalSealantPlatformServices,
  never,
  SealantClients
> = Layer.mergeAll(
  Layer.effect(
    PrincipalSealantWorkspaces,
    Effect.map(SealantClients, (clients) => workspacesVia(clients.forPrincipal())),
  ),
  Layer.effect(
    PrincipalSealantWorkspaceAccess,
    Effect.map(SealantClients, (clients) => workspaceAccessVia(clients.forPrincipal())),
  ),
  Layer.effect(
    PrincipalSealantCaptures,
    Effect.map(SealantClients, (clients) => capturesVia(clients.forPrincipal())),
  ),
  Layer.effect(
    PrincipalSealantRuns,
    Effect.map(SealantClients, (clients) => runsVia(clients.forPrincipal())),
  ),
  Layer.effect(
    PrincipalSealantProcesses,
    Effect.map(SealantClients, (clients) => processesVia(clients.forPrincipal())),
  ),
  Layer.effect(
    PrincipalSealantControlPlane,
    Effect.map(SealantClients, (clients) => controlPlaneVia(clients.forPrincipal())),
  ),
);

/**
 * The principal's platform and the per-user clients over the process environment, for the
 * application composition root: callers yield either. The principal's services are given the same
 * `SealantClients.layer` const, so all of them share one instance.
 */
export const SealantFromEnvLayer: Layer.Layer<
  PrincipalSealantPlatformServices | SealantClients | SealantNodes,
  Config.ConfigError,
  SealantIdentityStore
> = Layer.mergeAll(
  SealantClients.layer,
  PrincipalSealantPlatformLayer.pipe(Layer.provide(SealantClients.layer)),
  SealantNodes.layer.pipe(Layer.provide(SealantClients.layer)),
).pipe(Layer.provide(SealantSdkLayer), Layer.provide(SealantEnv.layer));
