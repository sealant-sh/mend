import { Layer } from "effect";

import { memoizedLayer } from "../engine/memoized-layer.ts";
import type { SessionScopeRegistry } from "../engine/session-scope-registry.ts";
import { ProtocolAttachmentStreams } from "./attachment-streams.ts";
import { ProtocolAttachments } from "./attachments.ts";
import { ProtocolEventProjection } from "./event-projection.ts";
import { HostedProcesses } from "./registry.ts";
import type { ProtocolHostRequirements } from "./shared.ts";
import { ProtocolTurnDispatch } from "./turn-dispatch.ts";
import { ProtocolTurnSettles } from "./turn-settles.ts";

const Settles = memoizedLayer(() =>
  ProtocolTurnSettles.layerNoDeps.pipe(Layer.provide(HostedProcesses.layerNoDeps)),
);

const Dispatch = memoizedLayer(() =>
  ProtocolTurnDispatch.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(HostedProcesses.layerNoDeps, Settles)),
  ),
);

const Projection = memoizedLayer(() =>
  ProtocolEventProjection.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(HostedProcesses.layerNoDeps, Settles, Dispatch)),
  ),
);

const Streams = memoizedLayer(() =>
  ProtocolAttachmentStreams.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(HostedProcesses.layerNoDeps, Projection)),
  ),
);

const Attachments = memoizedLayer(() =>
  ProtocolAttachments.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(HostedProcesses.layerNoDeps, Dispatch, Streams)),
  ),
);

/**
 * The protocol host's parts, built once per graph: `ProtocolHost` (the processes it hosts) and
 * `ProtocolTurns` (what is said into their conversations) both stand on the one map of hosted
 * processes, its dispatch and its attachments.
 */
export const ProtocolHostInternalsLayer: Layer.Layer<
  HostedProcesses | ProtocolTurnDispatch | ProtocolAttachments,
  never,
  ProtocolHostRequirements | SessionScopeRegistry
> = memoizedLayer(() => Layer.mergeAll(HostedProcesses.layerNoDeps, Dispatch, Attachments));
