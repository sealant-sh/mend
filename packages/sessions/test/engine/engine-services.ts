import { Effect } from "effect";

import type { SessionEngineServices } from "../../src/engine.ts";
import { ChangeActions, type ChangeActionsShape } from "../../src/engine/actions/change-actions.ts";
import {
  ConversationActions,
  type ConversationActionsShape,
} from "../../src/engine/actions/conversation-actions.ts";
import { LaunchActions, type LaunchActionsShape } from "../../src/engine/actions/launch-actions.ts";
import {
  MaintenanceActions,
  type MaintenanceActionsShape,
} from "../../src/engine/actions/maintenance-actions.ts";
import {
  ServiceActions,
  type ServiceActionsShape,
} from "../../src/engine/actions/service-actions.ts";
import {
  SessionCreateActions,
  type SessionCreateActionsShape,
} from "../../src/engine/actions/session-create-actions.ts";
import {
  TerminalActions,
  type TerminalActionsShape,
} from "../../src/engine/actions/terminal-actions.ts";

/**
 * The engine's action services by name, for a scenario helper that hands them to the scenario it
 * runs: each call still names the service it goes to (`engine.launches.launch`).
 */
export interface EngineServices {
  readonly sessionCreate: SessionCreateActionsShape;
  readonly launches: LaunchActionsShape;
  readonly conversation: ConversationActionsShape;
  readonly changes: ChangeActionsShape;
  readonly terminals: TerminalActionsShape;
  readonly services: ServiceActionsShape;
  readonly maintenance: MaintenanceActionsShape;
}

/** Every action service a scenario may call, yielded from the engine's graph. */
export const engineServices: Effect.Effect<EngineServices, never, SessionEngineServices> =
  Effect.gen(function* () {
    return {
      sessionCreate: yield* SessionCreateActions,
      launches: yield* LaunchActions,
      conversation: yield* ConversationActions,
      changes: yield* ChangeActions,
      terminals: yield* TerminalActions,
      services: yield* ServiceActions,
      maintenance: yield* MaintenanceActions,
    };
  });
