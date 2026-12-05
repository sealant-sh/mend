import type * as HttpClient from "effect/http/HttpClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { MendMcpApps } from "./mcp-app-client.ts";
import type { GatewayConfig } from "./config.ts";
import { MendAccounts, MendAccountsLive, type MendAccountsShape } from "./mend-accounts.ts";
import { MendChanges, MendChangesLive, type MendChangesShape } from "./mend-changes.ts";
import { MendHttpLive } from "./mend-client.ts";
import { MendMcpAppsClient, MendMcpAppsClientLive } from "./mend-mcp-apps.ts";
import { MendProjects, MendProjectsLive, type MendProjectsShape } from "./mend-projects.ts";
import { MendSessions, MendSessionsLive, type MendSessionsShape } from "./mend-sessions.ts";
import { MendTurns, MendTurnsLive, type MendTurnsShape } from "./mend-turns.ts";
import { MendWorktrees, MendWorktreesLive, type MendWorktreesShape } from "./mend-worktrees.ts";

/** Every Mend client: what the gateway reaches Mend through. */
export type MendClients =
  | MendAccounts
  | MendProjects
  | MendSessions
  | MendTurns
  | MendWorktrees
  | MendChanges
  | MendMcpAppsClient;

/**
 * Every Mend verb as one object: the shape the device gate wraps for a person's hub
 * (`device-gate.ts`), which hands the hub one gated value and never a raw client.
 */
export type MendClientShape = MendAccountsShape &
  MendProjectsShape &
  MendSessionsShape &
  MendTurnsShape &
  MendWorktreesShape &
  MendChangesShape &
  MendMcpApps;

/** Every Mend client over one `HttpClient` to the configured Mend. */
export const MendClientsLive: Layer.Layer<MendClients, never, GatewayConfig | HttpClient.HttpClient> =
  Layer.mergeAll(
    MendAccountsLive,
    MendProjectsLive,
    MendSessionsLive,
    MendTurnsLive,
    MendWorktreesLive,
    MendChangesLive,
    MendMcpAppsClientLive,
  ).pipe(Layer.provide(MendHttpLive));

/** Every Mend client, each by its name: what the device gate wraps (`gateDeviceCalls`). */
export interface MendClientPieces {
  readonly accounts: MendAccountsShape;
  readonly projects: MendProjectsShape;
  readonly sessions: MendSessionsShape;
  readonly turns: MendTurnsShape;
  readonly worktrees: MendWorktreesShape;
  readonly changes: MendChangesShape;
  readonly mcpApps: MendMcpApps;
}

/** The Mend clients in context, each by its name. */
export const mendClientPieces: Effect.Effect<MendClientPieces, never, MendClients> = Effect.gen(
  function* () {
    return {
      accounts: yield* MendAccounts,
      projects: yield* MendProjects,
      sessions: yield* MendSessions,
      turns: yield* MendTurns,
      worktrees: yield* MendWorktrees,
      changes: yield* MendChanges,
      mcpApps: yield* MendMcpAppsClient,
    };
  },
);
