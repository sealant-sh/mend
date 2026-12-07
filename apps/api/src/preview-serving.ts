import type {
  PreviewGrantsRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  PreviewTailnetPortsRepo,
  UpgradeTicketsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  EventBus,
} from "@mend/db";
import type {
  ForwardAdapter,
  ReadOnlyPreviews,
  ResourceRuntime,
  WorkspaceCaller,
  ServiceActions,
} from "@mend/sessions";
import { type Config, Layer } from "effect";

import type { ProjectAccess } from "./access.ts";
import type { Budgets } from "./budgets.ts";
import type { ConnectionRegistry } from "./connections.ts";
import type { PreviewSetup } from "./preview-config.ts";
import { PreviewGatewayOptions } from "./preview-gateway-settings.ts";
import { PreviewGatewayLayer, type PreviewListenFailed } from "./preview-gateway.ts";
import { PreviewConfig, type PreviewIdentity } from "./preview-identity.ts";
import { PreviewTargets } from "./preview-targets.ts";

type GatewayNeeds =
  | ResourceRuntime
  | ReadOnlyPreviews
  | SessionsRepo
  | SessionProcessesRepo
  | PreviewIdentity
  | PreviewConfig
  | PreviewsRepo
  | PreviewControlsRepo
  | ServiceActions
  | WorkspaceCaller
  | ForwardAdapter
  | EventBus
  | Budgets
  | ConnectionRegistry;

const gatewayOf = (
  setup: PreviewSetup,
  trustedProxies: ReadonlyArray<string>,
  frameAncestors: string,
): Layer.Layer<never, PreviewListenFailed, GatewayNeeds> =>
  setup._tag === "Off"
    ? Layer.empty
    : PreviewGatewayLayer.pipe(
        Layer.provide(PreviewTargets.layer),
        Layer.provide(
          Layer.succeed(PreviewGatewayOptions, {
            ...setup.gateway,
            trustedProxies,
            frameAncestors,
          }),
        ),
      );

export const previewConfigOf = (appUrl: string, setup: PreviewSetup): PreviewConfig["Service"] => ({
  appUrl,
  routing: setup._tag === "On" ? setup.routing : null,
});

/**
 * `router` and, when previews are on, the preview gateway beside it, on one `identity` built once
 * (ADR 0017, delivery 7): the router's `/api/preview-auth` mints the tickets the gateway exchanges.
 * Provide `EventBus` and `ConnectionRegistry` once beneath the result, so both halves share them
 * too: one registry, one sweep and one grant cleanup per process.
 */
export const servePreviews = <E, R>(
  router: Layer.Layer<never, E, R>,
  options: {
    readonly setup: PreviewSetup;
    readonly appUrl: string;
    readonly trustedProxies: ReadonlyArray<string>;
    /** Who may frame a preview: the preview itself and Mend's own origins. */
    readonly frameAncestors: string;
    readonly identity: Layer.Layer<
      PreviewIdentity,
      Config.ConfigError,
      | PreviewConfig
      | PreviewGrantsRepo
      | PreviewsRepo
      | PreviewTailnetPortsRepo
      | UpgradeTicketsRepo
      | ProjectAccess
      | EventBus
    >;
  },
): Layer.Layer<
  never,
  E | Config.ConfigError | PreviewListenFailed,
  | Budgets
  | ConnectionRegistry
  | EventBus
  | ForwardAdapter
  | PreviewControlsRepo
  | PreviewGrantsRepo
  | PreviewsRepo
  | PreviewTailnetPortsRepo
  | ProjectAccess
  | ReadOnlyPreviews
  | ResourceRuntime
  | ServiceActions
  | SessionProcessesRepo
  | SessionsRepo
  | UpgradeTicketsRepo
  | WorkspaceCaller
  | Exclude<Exclude<R, PreviewIdentity>, PreviewConfig>
> =>
  Layer.merge(
    router,
    gatewayOf(options.setup, options.trustedProxies, options.frameAncestors),
  ).pipe(
    // The identity serves both halves, and the preview config serves the identity and both halves.
    Layer.provide(options.identity),
    Layer.provide(Layer.succeed(PreviewConfig, previewConfigOf(options.appUrl, options.setup))),
  );
