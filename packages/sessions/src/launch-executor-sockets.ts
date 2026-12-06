import type { SessionChannelTokensRepo } from "@mend/db";
import type { BlobStoreConfig } from "@mend/store";
import { Config, Effect, Layer, Option } from "effect";

import { LaunchExecutorSockets, makeExecutorSockets } from "./executor-sockets.ts";
import type { SessionChannelRegistry } from "./session-channel.ts";

/**
 * The executor sockets launches bind, where Mend serves the control root: the bundle names it
 * (`MEND_EXECUTOR_CONTROL_ROOT`, the `mend-control` volume Mend shares with sealant's worker).
 * Unset, launches bind none (`LaunchExecutorSockets` reads null) and reach Mend over the network.
 */
export const LaunchExecutorSocketsLayer: Layer.Layer<
  never,
  never,
  SessionChannelRegistry | SessionChannelTokensRepo | BlobStoreConfig
> = Layer.unwrap(
  Config.option(Config.String("MEND_EXECUTOR_CONTROL_ROOT")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map((root) =>
      Option.isNone(root) || root.value.trim() === ""
        ? Layer.empty
        : Layer.effect(LaunchExecutorSockets, makeExecutorSockets(root.value.trim())),
    ),
  ),
);
