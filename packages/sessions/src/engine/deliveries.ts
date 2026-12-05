import type { SessionNotFoundError } from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  WorktreeGitRefused,
  type RollbackOperation,
  type SessionProcess,
  type HistoryNativeBinding,
  type RollbackRefusedError,
  type ServiceStartCause,
} from "@mend/domain/workbench";
import { type WorkspaceRef } from "@mend/sealant";
import { Effect, Duration } from "effect";

import { type ConversationHarness } from "../conversation-home.ts";

/** A landing asks the executor this many times for its captures before it says they are behind. */
export const LANDING_FLUSH_ATTEMPTS = 4;

export const LANDING_FLUSH_PAUSE = Duration.seconds(2);

export const SYSTEM_START = { kind: "system", runsAs: null } as const satisfies ServiceStartCause;

/** Going back to a checkpoint refused before or while it ran, in words a person reads. */
export const restoreRefused = (message: string) =>
  new WorktreeGitRefused({ code: "unavailable", message });

/** What a rollback's continuation holds when it prepares the agent's native history. */
export interface RollbackNativeRun {
  readonly claimed: RollbackOperation;
  readonly actor: string;
  readonly check: (
    files?: boolean,
  ) => Effect.Effect<undefined, SessionNotFoundError | RollbackRefusedError>;
  readonly harness: ConversationHarness;
  readonly workspace: WorkspaceRef;
  readonly workspaceId: SealantWorkspaceId;
  readonly launchId: string;
  readonly session: Session;
  readonly liveSession: Session;
  readonly binding: HistoryNativeBinding | null;
  readonly stopWriters: (
    rows: ReadonlyArray<SessionProcess>,
  ) => Effect.Effect<undefined, RollbackRefusedError>;
  /** Records the process started to replace the agent, for the publish step to bind. */
  readonly setCandidate: (process: SessionProcess) => void;
}
