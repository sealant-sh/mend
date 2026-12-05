import {
  SessionProcessId,
  type ServiceId,
  type SealantRunId,
  type SealantWorkspaceId,
  type SessionId,
} from "@mend/domain";
import {
  AgentWait,
  type ServiceLaunch,
  SessionProcess,
  type ProtocolLaunchOptions,
  type SessionProcessKind,
  type SessionProcessStatus,
} from "@mend/domain/workbench";
import { Option, Schema } from "effect";

import { sessionProcesses } from "../schema/workbench.ts";

export interface NewSessionProcess {
  readonly id?: SessionProcessId;
  readonly sessionId: SessionId;
  readonly sealantWorkspaceId: SealantWorkspaceId;
  /** Null for adopted Services — a port Mend forwards without owning a process. */
  readonly sealantSessionId: string | null;
  /** The run recording this process; null for adopted Services. */
  readonly sealantRunId?: SealantRunId | null;
  /** Server-owned launch intent used to reconcile an accepted process after a retry. */
  readonly launchCorrelationId?: string | null;
  /** Stable Service identity when this row is a Service process attempt. */
  readonly serviceId?: ServiceId | null;
  readonly attemptOrdinal?: number | null;
  readonly kind: SessionProcessKind;
  /** Agent processes: the adapter launched (`codex` · `claude` · `opencode` · `shell`). */
  readonly harness?: string | null;
  /** Agent processes: known up front only for a native resume; the harvest fills it at exit. */
  readonly providerSessionId?: string | null;
  /** agent-protocol rows: the adapter options this launch applies (rehydrate/relaunch read them). */
  readonly protocolOptions?: ProtocolLaunchOptions | null;
  readonly label: string | null;
  readonly argv: ReadonlyArray<string>;
  /** Initial observed state; defaults to "running" (the PTY paths). */
  readonly status?: SessionProcessStatus;
  readonly workspacePort?: number | null;
  readonly hostPort?: number | null;
  /** Declared transport for Services; defaults to tcp. */
  readonly protocol?: "tcp" | "udp";
  /**
   * The account whose Linux user the process runs as in a person-layout executor (docs/adr/0016,
   * decision 1); absent or null: root.
   */
  readonly runsAs?: string | null;
  /** Service attempts: how it was launched, replayed by a restart (0143). */
  readonly launch?: ServiceLaunch | null;
}

const decodeWaiting = Schema.decodeUnknownOption(AgentWait);

export const toSessionProcess = ({
  reachedAt: _reachedAt,
  launchCwd: _launchCwd,
  launchEnv: _launchEnv,
  launchReady: _launchReady,
  launchDepends: _launchDepends,
  ...row
}: typeof sessionProcesses.$inferSelect): SessionProcess =>
  new SessionProcess({
    ...row,
    waiting: Option.getOrNull(decodeWaiting(row.waiting)),
  });
