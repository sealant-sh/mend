import { Effect } from "effect";

import type { SessionEngineServices } from "../../src/engine.ts";
import { ChangeActions, type ChangeActionsShape } from "../../src/engine/actions/change-actions.ts";
import {
  ConversationActions,
  type ConversationActionsShape,
} from "../../src/engine/actions/conversation-actions.ts";
import { LaunchActions, type LaunchActionsShape } from "../../src/engine/actions/launch-actions.ts";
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
import {
  SteeringRefusals,
  type SteeringRefusalsShape,
} from "../../src/engine/conversation-state/steering-refusals.ts";
import { Conversations, type ConversationsShape } from "../../src/engine/conversations.ts";
import {
  WorktreeGitActions,
  type WorktreeGitActionsShape,
} from "../../src/engine/deliveries/worktree-git-actions.ts";
import {
  PreReleaseMigration,
  type PreReleaseMigrationShape,
} from "../../src/engine/executors/pre-release-migration.ts";
import { Transcripts, type TranscriptsShape } from "../../src/engine/executors/transcripts.ts";
import {
  HotPoolReconciles,
  type HotPoolReconcilesShape,
} from "../../src/engine/hot-pool/hot-pool-reconciles.ts";
import { SessionPrincipals, type SessionPrincipalsShape } from "../../src/engine/principals.ts";
import {
  AccessWindDown,
  type AccessWindDownShape,
} from "../../src/engine/recovery/access-wind-down.ts";
import {
  CaptureReaper,
  type CaptureReaperShape,
} from "../../src/engine/recovery/capture-reaper.ts";
import {
  CaptureStatusReads,
  type CaptureStatusReadsShape,
} from "../../src/engine/recovery/capture-status-reads.ts";
import {
  ExternalAgentObserver,
  type ExternalAgentObserverShape,
} from "../../src/engine/recovery/external-agents.ts";
import {
  RetirementChecks,
  type RetirementChecksShape,
} from "../../src/engine/recovery/retirement-checks.ts";
import {
  IdlePreviewStops,
  type IdlePreviewStopsShape,
} from "../../src/engine/services-and-previews/idle-preview-stops.ts";
import {
  SessionShells,
  type SessionShellsShape,
} from "../../src/engine/services-and-previews/session-shells.ts";
import {
  SessionProvisioning,
  type SessionProvisioningShape,
} from "../../src/engine/session-provisioning.ts";

/**
 * The engine's services by name, for a scenario helper that hands them to the scenario it runs:
 * each call still names the service it goes to (`engine.launches.launch`).
 */
export interface EngineServices {
  readonly sessionCreate: SessionCreateActionsShape;
  readonly launches: LaunchActionsShape;
  readonly conversation: ConversationActionsShape;
  readonly changes: ChangeActionsShape;
  readonly terminals: TerminalActionsShape;
  readonly services: ServiceActionsShape;
  readonly principals: SessionPrincipalsShape;
  readonly conversations: ConversationsShape;
  readonly steering: SteeringRefusalsShape;
  readonly hotPool: HotPoolReconcilesShape;
  readonly worktreeGit: WorktreeGitActionsShape;
  readonly provisioning: SessionProvisioningShape;
  readonly shells: SessionShellsShape;
  readonly idlePreviews: IdlePreviewStopsShape;
  readonly externalAgents: ExternalAgentObserverShape;
  readonly captureReaper: CaptureReaperShape;
  readonly preReleaseMigration: PreReleaseMigrationShape;
  readonly retirementChecks: RetirementChecksShape;
  readonly captureStatus: CaptureStatusReadsShape;
  readonly accessWindDown: AccessWindDownShape;
  readonly transcripts: TranscriptsShape;
}

/** Every engine service a scenario may call, yielded from the engine's graph. */
export const engineServices: Effect.Effect<EngineServices, never, SessionEngineServices> =
  Effect.gen(function* () {
    return {
      sessionCreate: yield* SessionCreateActions,
      launches: yield* LaunchActions,
      conversation: yield* ConversationActions,
      changes: yield* ChangeActions,
      terminals: yield* TerminalActions,
      services: yield* ServiceActions,
      principals: yield* SessionPrincipals,
      conversations: yield* Conversations,
      steering: yield* SteeringRefusals,
      hotPool: yield* HotPoolReconciles,
      worktreeGit: yield* WorktreeGitActions,
      provisioning: yield* SessionProvisioning,
      shells: yield* SessionShells,
      idlePreviews: yield* IdlePreviewStops,
      externalAgents: yield* ExternalAgentObserver,
      captureReaper: yield* CaptureReaper,
      preReleaseMigration: yield* PreReleaseMigration,
      retirementChecks: yield* RetirementChecks,
      captureStatus: yield* CaptureStatusReads,
      accessWindDown: yield* AccessWindDown,
      transcripts: yield* Transcripts,
    };
  });
