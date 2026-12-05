import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";

import type { GatewayConfig } from "./config.ts";
import type { MendMcpApps } from "./mcp-app-client.ts";
import { MendAccounts, type MendAccountsShape } from "./mend-accounts.ts";
import { MendChanges, type MendChangesShape } from "./mend-changes.ts";
import { MendHttp } from "./mend-client.ts";
import { MendMcpAppsClient } from "./mend-mcp-apps.ts";
import { MendProjects, type MendProjectsShape } from "./mend-projects.ts";
import { MendSessions, type MendSessionsShape } from "./mend-sessions.ts";
import { MendTurns, type MendTurnsShape } from "./mend-turns.ts";
import { MendWorktrees, type MendWorktreesShape } from "./mend-worktrees.ts";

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
export const MendClientsLayer: Layer.Layer<
  MendClients,
  never,
  GatewayConfig | HttpClient.HttpClient
> = Layer.mergeAll(
  MendAccounts.layer,
  MendProjects.layer,
  MendSessions.layer,
  MendTurns.layer,
  MendWorktrees.layer,
  MendChanges.layer,
  MendMcpAppsClient.layer,
).pipe(Layer.provide(MendHttp.layer));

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
