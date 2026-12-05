import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { ConversationAdmissionsRepo } from "./conversation-admissions.ts";
import { ConversationDispatchRepo } from "./conversation-dispatch.ts";
import { ConversationItemsRepo } from "./conversation-items.ts";
import { ConversationProtocolStateRepo } from "./conversation-protocol-state.ts";
import { ConversationRequestsRepo } from "./conversation-requests.ts";
import { ConversationSteersRepo } from "./conversation-steers.ts";
import { ConversationTerminalTurnsRepo } from "./conversation-terminal-turns.ts";
import { ConversationTurnsRepo } from "./conversation-turns.ts";

export * from "./conversation-admissions.ts";
export * from "./conversation-dispatch.ts";
export * from "./conversation-steers.ts";
export * from "./conversation-turns.ts";
export * from "./conversation-items.ts";
export * from "./conversation-requests.ts";
export * from "./conversation-terminal-turns.ts";
export * from "./conversation-protocol-state.ts";

/** Every agent conversation repository over one database: admission, dispatch, steers, turns, items, requests, terminal turns and protocol state. */
export const AgentConversationReposLayer: Layer.Layer<
  | ConversationAdmissionsRepo
  | ConversationDispatchRepo
  | ConversationSteersRepo
  | ConversationTurnsRepo
  | ConversationItemsRepo
  | ConversationRequestsRepo
  | ConversationTerminalTurnsRepo
  | ConversationProtocolStateRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(
  ConversationAdmissionsRepo.layer,
  ConversationDispatchRepo.layer,
  ConversationSteersRepo.layer,
  ConversationTurnsRepo.layer,
  ConversationItemsRepo.layer,
  ConversationRequestsRepo.layer,
  ConversationTerminalTurnsRepo.layer,
  ConversationProtocolStateRepo.layer,
);
