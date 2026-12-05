import type { SessionId } from "@mend/domain";
import type { SessionProcess } from "@mend/domain/workbench";
import { Context, Effect, Layer } from "effect";

import type { ProtocolHostHooks } from "../../protocol-host/shared.ts";
import type { SessionSocketApi } from "../../session-socket.ts";

/** The protocol hooks a launch hands its agent (`HandOvers.protocolHooksFor`). */
export type ProtocolHooksFor = (agentProcess: SessionProcess, fresh?: boolean) => ProtocolHostHooks;

/** The socket a launch hands its workspace (`SocketApis.socketApiFor`). */
export type SocketApiFor = (sessionId: SessionId) => SessionSocketApi;

/** What LaunchHooksLink offers the rest of the engine. */
export interface LaunchHooksLinkShape {
  /** `HandOvers.protocolHooksFor`, once it is bound. */
  readonly protocolHooksFor: ProtocolHooksFor;
  /** `SocketApis.socketApiFor`, once it is bound. */
  readonly socketApiFor: SocketApiFor;
  /** Called once, by `HandOvers` as it is built. */
  readonly bindProtocolHooks: (hooks: ProtocolHooksFor) => Effect.Effect<void>;
  /** Called once, by `SocketApis` as it is built. */
  readonly bindSocketApi: (socketApi: SocketApiFor) => Effect.Effect<void>;
}

const unbound = (name: string) =>
  new Error(`session engine: ${name} was called before the engine bound it`);

/**
 * A launch hands its agent the session's socket and protocol hooks, and both reach back into the
 * launch verbs: a hook may relaunch the conversation, and the socket stops the session or switches
 * its mode. Layers cannot be cyclic, so the launches (`RetainedLaunches`, `FreshLaunches`) reach
 * them through this link, and `HandOvers` and `SocketApis`, which yield those launches, bind them
 * when they are built. Both are called only once a launch runs, and every graph that launches
 * builds `HandOvers` and `SocketApis` too (the engine's does), so a call never finds them unbound.
 */
export class LaunchHooksLink extends Context.Service<LaunchHooksLink, LaunchHooksLinkShape>()(
  "@mend/sessions/engine/launches/LaunchHooksLink",
) {
  static readonly make: Effect.Effect<LaunchHooksLinkShape> = Effect.sync(() => {
    let hooks: ProtocolHooksFor | null = null;
    let socketApi: SocketApiFor | null = null;
    return LaunchHooksLink.of({
      protocolHooksFor: (agentProcess, fresh) => {
        if (hooks === null) throw unbound("protocolHooksFor");
        return hooks(agentProcess, fresh);
      },
      socketApiFor: (sessionId) => {
        if (socketApi === null) throw unbound("socketApiFor");
        return socketApi(sessionId);
      },
      bindProtocolHooks: (bound) =>
        Effect.sync(() => {
          hooks = bound;
        }),
      bindSocketApi: (bound) =>
        Effect.sync(() => {
          socketApi = bound;
        }),
    });
  });
  static readonly layer: Layer.Layer<LaunchHooksLink> = Layer.effect(this, this.make);
}
