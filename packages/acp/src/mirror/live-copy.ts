import { Cause, type Config, Effect, type FileSystem, Layer, type Path, Stream } from "effect";
import type { HttpClient } from "effect/http";
import type { Stdio } from "effect/Stdio";

import type { BridgeSignal } from "../bridge.ts";
import { Bridges } from "../bridges.ts";
import type { CheckoutCapture } from "../capture.ts";
import type { AcpLogin, AcpSettings } from "../settings.ts";
import { Mirror, type MirrorSignal } from "./mirror.ts";
import { MirrorReports } from "./report.ts";
import * as HttpSource from "./source-http.ts";

/** A bridge's signal as the copy takes it: the handoff's left-out files as paths. */
export const mirrorSignalOf = (signal: BridgeSignal): MirrorSignal => {
  switch (signal._tag) {
    case "Attached":
      return {
        _tag: "Attached",
        localId: signal.localId,
        cwd: signal.cwd,
        sessionId: signal.sessionId,
        worktreeId: signal.worktreeId,
        how: signal.how,
        leftBehind: signal.leftOut.map((left) => left.path),
      };
    case "TurnStarted":
    case "TurnEnded":
    case "Resynced":
      return { _tag: signal._tag, localId: signal.localId };
  }
};

/** Follows every bridge's signals for as long as `mend acp` runs; its services left open for tests. */
export const LiveCopyLayerNoDeps: Layer.Layer<never, never, Bridges | Mirror> = Layer.effectDiscard(
  Effect.gen(function* () {
    const bridges = yield* Bridges;
    const mirror = yield* Mirror;
    yield* bridges.signals.pipe(
      Stream.runForEach((signal) => mirror.handle(mirrorSignalOf(signal))),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("mirror: following the sessions stopped", cause),
      ),
      Effect.forkScoped,
    );
  }),
);

/**
 * The live copy of `mend acp` (ADR 0029, "The live copy"), wired to its session bridges: each
 * session a thread drives is copied into the thread's folder when that folder may take it. The
 * CLI merges it beside `AcpAgent.layer`; both provide the same `Bridges.layer`, so they share one
 * set of bridges.
 */
export const LiveCopyLayer: Layer.Layer<
  never,
  Config.ConfigError,
  | AcpLogin
  | AcpSettings
  | Stdio
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | CheckoutCapture
> = LiveCopyLayerNoDeps.pipe(
  Layer.provide(Mirror.layer),
  Layer.provide(Layer.mergeAll(HttpSource.layer, MirrorReports.layer)),
  Layer.provide(Bridges.layer),
);
