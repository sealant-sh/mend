import {
  HandoffCutAt,
  HandoffMachine,
  HexSha,
  type LaunchAdmissionRule,
} from "@mend/domain/workbench";
import { Schema } from "effect";

export const SESSION_STATUSES = [
  "starting",
  "running",
  "waiting",
  "idle",
  "stopping",
  "completed",
  "failed",
  "stopped",
] as const;

export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly originUrl: string | null;
  readonly storePath: string;
  readonly defaultBranch: string;
}

export interface Worktree {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly createdAt: string;
  readonly handoff: HandoffProvenance | null;
}

export const HandoffProvenance = Schema.Struct({
  machine: HandoffMachine,
  cutAt: HandoffCutAt,
  checkpoint: HexSha,
});
export type HandoffProvenance = typeof HandoffProvenance.Type;

export interface ReceivedHandoff {
  readonly session: Session;
  readonly worktree: Worktree;
}

export interface Session {
  readonly id: string;
  readonly projectId: string;
  /** Present once the server is worktree-aware. */
  readonly worktreeId?: string;
  /** The Sealant run recording it now: what a review's evidence cites. Older servers omit it. */
  readonly sealantRunId?: string;
  readonly harness: string;
  /** How its agent runs (SLNT-1235); null before any launch; absent from older servers. */
  readonly mode?: "conversation" | "terminal" | null;
  /** The model the session was started with (docs/models-audit.md); null when not recorded. */
  readonly model: string | null;
  readonly label: string | null;
  readonly worktree: string;
  readonly branch: string;
  readonly status: SessionStatus;
  /** The session's current workspace — the SSH-reachable environment its worktree is mounted in. */
  readonly sealantWorkspaceId: string | null;
  /** What the session line says after its status (`building the workspace image …`); older servers omit it. */
  readonly summary: string | null;
  readonly createdAt: string;
  /** When it last settled; null while live, and from older servers. */
  readonly settledAt: string | null;
  /** Who started the session; null on older rows and from older servers. */
  readonly ownerUserId: string | null;
  /**
   * The people with a process live in its executor (docs/adr/0016, decision 13). Filled by the
   * project view, the session list and the session view when per-person homes are possible;
   * empty otherwise, in a shared executor and from older servers.
   */
  readonly livePeople: ReadonlyArray<LivePerson>;
  readonly resourceStatusLines?: ReadonlyArray<string>;
  /** When shared control with everyone was turned on; null while it is off and from older servers. */
  readonly sharedControlEnabledAt: string | null;
  /**
   * The people the owner gave shared control to, one by one (docs/adr/0026, decision 7). Absent
   * from older servers.
   */
  readonly sharedControlUserIds?: ReadonlyArray<string>;
  /**
   * The executor waits to be replaced (docs/adr/0016, decision 14): `marked` or `retiring`. Read
   * with `livePeople`, when per-person homes are possible; null otherwise and from older servers.
   */
  readonly workspaceRetirement: "marked" | "retiring" | null;
  /**
   * Who launched the session's executor (the only person Remote-SSH admits into it): a joined
   * session's is someone else's. Null with no executor, and from older servers.
   */
  readonly workspaceLauncherUserId: string | null;
}

/** A person with a process live in a session's executor, as the server names them. */
export interface LivePerson {
  readonly accountId: string;
  readonly name: string;
}

export interface ProjectDetail {
  readonly project: Project;
  readonly sessions: ReadonlyArray<Session>;
  /** Present when the server is worktree-aware — the capability signal. */
  readonly worktrees?: ReadonlyArray<Worktree>;
}

export interface RepositoryFacts {
  readonly path: string;
  readonly folder: string;
  readonly originUrl: string | null;
  /** Git did not answer in time: the folder may have an origin, so its name proves nothing. */
  readonly originUnknown: boolean;
}

export type ProjectResolution =
  | { readonly status: "matched"; readonly project: Project; readonly matchedBy: string }
  | {
      readonly status: "ambiguous";
      readonly candidates: ReadonlyArray<Project>;
      readonly matchedBy: string;
    }
  | { readonly status: "not-found" };

/** One harness's model list, as `GET /harnesses/models` answers it (docs/models-audit.md). */
export interface HarnessModelCatalog {
  readonly harness: string;
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly isDefault: boolean;
    readonly efforts: ReadonlyArray<Effort> | null;
  }>;
  readonly defaultModel: string | null;
  readonly efforts: ReadonlyArray<Effort>;
  readonly fastCapable: boolean;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

/** `LaunchRequest.expected`: launch only over this settle; any other is refused `SessionMovedOn`. */
export interface LaunchExpected {
  readonly settledAt: string | null;
}

/** Carries no `restart`: no launch from here replaces a live agent. */
export interface LaunchStart {
  readonly prompt?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: Effort | undefined;
  readonly permissionMode?: "ask" | undefined;
  readonly speed?: "fast" | undefined;
}

/** One process a session has held — an agent, a shell, a Service attempt. */
export interface SessionProcess {
  readonly id: string;
  readonly kind: string;
  readonly harness: string | null;
  readonly status: string;
  /** Wire timestamp kept opaque: only its presence matters here. */
  readonly exitedAt: string | null;
  readonly providerSessionId: string | null;
  /** The process's human name ("claude", "shell", "web"); null when unnamed and from older servers. */
  readonly label: string | null;
  /**
   * Whose Linux user it runs as in a person-layout workspace (docs/adr/0016): only that person may
   * answer its requests. Null for a shared workspace, and from older servers.
   */
  readonly runsAs: string | null;
  /** An `agent-pty`'s reported wait (G4); null while it works, and from older servers. */
  readonly waiting: AgentWaitView | null;
}

/** Why a terminal agent waits, as its own hooks reported it (G4, `AgentWait` in @mend/domain). */
export interface AgentWaitView {
  readonly kind: "permission" | "question" | "prompt";
  readonly tool: string | null;
  readonly since: string;
}

/** GET /sessions/:id — the session with every process it has held. */
export interface SessionDetail {
  readonly session: Session;
  readonly processes: ReadonlyArray<SessionProcess>;
  readonly currentAgent: SessionProcess | null;
  /** The worktree's change once it has one: what review opens. Null before, and from older servers. */
  readonly changeId: string | null;
  readonly launchAdmission: LaunchAdmissionRule | null;
}

export interface SessionLocation {
  readonly project: Project;
  readonly session: Session;
  readonly worktreePath: string;
}

/** GET /workspace-ssh — the gateway plus the signed-in user's registered keys. */
export interface WorkspaceSshView {
  readonly gateway: {
    readonly host: string;
    readonly port: number;
    readonly usernamePrefix: string;
  } | null;
  readonly keys: ReadonlyArray<{
    readonly sshKeyId: string;
    readonly name: string;
    readonly fingerprint: string;
  }>;
}
