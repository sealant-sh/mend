import { dirname, join } from "node:path";

import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
  type ServerAuthDescriptor,
} from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { GatewayConfig } from "./config.ts";
import type { GatewayPaths } from "./server-config.ts";
import { GatewayAuthState } from "./state-auth.ts";
import { type GatewayStateServices } from "./state-layer.ts";
import { SERVER_VERSION } from "./version.ts";

/**
 * What the gateway tells a t3code client about itself before pairing: the environment descriptor
 * (`GET /.well-known/t3/environment`) and the auth posture inside `/api/auth/session`.
 */
export class GatewayEnvironment extends Context.Service<
  GatewayEnvironment,
  {
    readonly descriptor: ExecutionEnvironmentDescriptor;
    readonly auth: ServerAuthDescriptor;
    /** The gateway's own directory and the paths t3code's server config names inside it. */
    readonly paths: GatewayPaths;
  }
>()("@mend/t3-gateway/GatewayEnvironment") {
  static readonly layer: Layer.Layer<
    GatewayEnvironment,
    never,
    GatewayConfig | GatewayStateServices
  > = Layer.effect(
    GatewayEnvironment,
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      const stateAuth = yield* GatewayAuthState;
      return makeGatewayEnvironment({
        environmentId: stateAuth.environmentId,
        label: config.label,
        host: config.host,
        statePath: config.statePath,
      });
    }),
  );
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export const isLoopbackHost = (host: string): boolean =>
  LOOPBACK_HOSTS.has(
    host
      .trim()
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1"),
  );

const platformOs = (platform: NodeJS.Platform): ExecutionEnvironmentDescriptor["platform"]["os"] =>
  platform === "darwin"
    ? "darwin"
    : platform === "linux"
      ? "linux"
      : platform === "win32"
        ? "windows"
        : "unknown";

const platformArch = (
  arch: NodeJS.Architecture,
): ExecutionEnvironmentDescriptor["platform"]["arch"] =>
  arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : "other";

/**
 * The bearer session cookie name t3code's descriptor requires. The gateway never sets cookies:
 * `sessionMethods` offers bearer tokens only.
 */
export const SESSION_COOKIE_NAME = "t3_mend_gateway_session";

export const makeGatewayEnvironment = (input: {
  readonly environmentId: ExecutionEnvironmentDescriptor["environmentId"];
  readonly label: string;
  readonly host: string;
  readonly statePath: string;
}): GatewayEnvironment["Service"] => ({
  descriptor: {
    environmentId: input.environmentId,
    label: input.label,
    platform: { os: platformOs(process.platform), arch: platformArch(process.arch) },
    serverVersion: SERVER_VERSION,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    // An optional capability left absent is unsupported: a client never sends what it gates.
    // Phases 1–3 switch on what Mend can back. Settle, snooze, pins, order and read state are the
    // person's own, kept by the gateway (`lifecycle.ts`, `visits.ts`); without these t3code hides
    // them from its thread menus, lets no sidebar row be dragged, and keeps unread in each browser
    // alone. A reconnect checks the connection with `server.probe`, not a whole config read
    // against Mend.
    capabilities: {
      repositoryIdentity: true,
      serverResolvedCommandContext: true,
      inlineMessageContext: true,
      connectionProbe: true,
      attachmentUploads: true,
      requiredWorktreeBootstrap: true,
      environmentIcon: true,
      projectSettingsOverrides: true,
      commandOutputStreaming: true,
      threadPullRequestLinking: true,
      threadPullRequests: true,
      pullRequests: true,
      pullRequestChecks: true,
      threadSettlement: true,
      threadAutoSettlement: true,
      threadAutoSettlementScope: true,
      threadAutoSettleOptOut: true,
      threadSnooze: true,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadVisitedTracking: true,
    },
  },
  auth: {
    policy: isLoopbackHost(input.host) ? "loopback-browser" : "remote-reachable",
    // A pairing code from Mend (`POST /api/me/devices/pairings`, or `mend t3 pair`).
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: SESSION_COOKIE_NAME,
  },
  paths: gatewayPaths(input.statePath),
});

/** The state file's directory, or the working directory when the state lives in memory. */
export const gatewayPaths = (statePath: string): GatewayPaths => {
  const directory = statePath === ":memory:" ? process.cwd() : dirname(statePath);
  return {
    directory,
    keybindingsConfigPath: join(directory, "keybindings.json"),
    logsDirectoryPath: join(directory, "logs"),
  };
};
