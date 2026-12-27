import {
  type BoatKeyChoice,
  launchPhaseOf,
  resumesOwnHarness,
  servicesHoldLine,
} from "@mend/domain/workbench";
import type { LaterRepositoryLike } from "@mend/local-git/project-match";

import {
  hasPersonFacts,
  sessionWorkspaceLines,
  workspaceLineList,
  worktreeJoinLine,
  wrapWords,
  type ConversationWaitDto,
  type LivePersonDto,
  type MemberNameDto,
  type WorkspaceRetirementDto,
  type WorkspaceReads,
} from "./shared-workspace.ts";
import {
  agentIsLive,
  agentOutcome,
  captureLineOf,
  HARNESS_COMMANDS,
  isPendingId,
  LIVE_STATUSES,
  serviceViewHostPort,
  serviceViewStatus,
  type AgentProcessLike,
  type ServiceViewLike,
  type SessionCaptureLike,
} from "./shared.ts";

/**
 * The dashboard's pure data layer: DTOs as the server sends them, the
 * worktree grouping (real containers on a worktree-aware server, one pseudo
 * group per session on an older one), the column plan the keyboard moves
 * through, and what each verb may do with the current selection. No
 * rendering, no opentui — testable on any Node.
 */

export interface ProjectDto {
  readonly id: string;
  readonly name: string;
  readonly originUrl: string | null;
  readonly laterRepositories?: ReadonlyArray<LaterRepositoryLike>;
  readonly storePath: string;
  readonly defaultBranch: string;
}

export interface SessionDto extends SessionCaptureLike {
  readonly id: string;
  /** Present once the server is worktree-aware; absent on older servers. */
  readonly worktreeId?: string;
  readonly harness: string;
  /**
   * The model and effort the session was started with, as the server resolved them
   * (docs/models-audit.md). Null when not recorded; absent on older servers.
   */
  readonly model?: string | null;
  readonly effort?: string | null;
  /** Which Boat key its workspace was created on (SLNT-797); absent on older servers. */
  readonly boatKey?: BoatKeyChoice | null;
  readonly label: string | null;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly status: string;
  readonly summary: string | null;
  /** False = settled without a conversation: nothing to resume; hidden. Absent on older servers. */
  /** It waits for its first message over an imported conversation; absent from older servers. */
  readonly importedConversationWaiting?: boolean;
  readonly hasTranscript?: boolean | null;
  readonly createdAt: string;
  /** When the session ended and its workspace went; absent on older servers. */
  readonly settledAt?: string | null;
  /** Who started the session; absent on older servers. */
  readonly ownerUserId?: string | null;
  /**
   * The people with a process live in its executor (docs/adr/0016, decision 13), from the project
   * view when per-person homes are possible; empty otherwise, absent on older servers.
   */
  readonly livePeople?: ReadonlyArray<LivePersonDto>;
  readonly resourceStatusLines?: ReadonlyArray<string>;
  /** When shared control was turned on; null while it is off. Absent on older servers. */
  readonly sharedControlEnabledAt?: string | null;
  /** The people the owner gave shared control to, one by one; absent on older servers. */
  readonly sharedControlUserIds?: ReadonlyArray<string>;
  /**
   * The executor waits to be replaced (docs/adr/0016, decision 14), from the project view with
   * `livePeople`; null otherwise, absent on older servers.
   */
  readonly workspaceRetirement?: "marked" | "retiring" | null;
}

export interface WorktreeDto {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly baseRef: string | null;
  readonly createdAt: string;
  readonly handoff?: { readonly machine: string } | null;
}

export interface SessionAnnotationDto {
  readonly sessionId: string;
  readonly changeId: string | null;
  readonly openComments: number;
  readonly pendingFollowUp: boolean;
  /** The session's agent process; absent on older servers. */
  readonly currentAgent?: AgentProcessLike | null;
  /** Services that keep the workspace up; absent on older servers. */
  readonly liveServices?: number;
}

export interface ProjectDetailDto {
  readonly project: ProjectDto;
  readonly sessions: ReadonlyArray<SessionDto>;
  readonly annotations: ReadonlyArray<SessionAnnotationDto>;
  /** Present when the server is worktree-aware — the capability signal. */
  readonly worktrees?: ReadonlyArray<WorktreeDto>;
}

export interface SessionProcessDto {
  readonly id: string;
  readonly kind: string;
  readonly harness: string | null;
  readonly label: string | null;
  readonly status: string;
  readonly exitedAt: string | null;
}

export interface SessionDetailDto {
  readonly session: SessionDto;
  readonly processes: ReadonlyArray<SessionProcessDto>;
}

/**
 * One Service as `GET /services` answers it: the Service nested under `service`, beside its
 * attempts, forward and last observation (api-contracts `ServiceView`). `serviceRowOf` reads it
 * into the row the dashboard draws.
 */
export interface ServiceViewDto extends ServiceViewLike {
  readonly service: {
    readonly id: string;
    readonly sessionId: string;
    readonly name: string;
    readonly workspacePort: number;
    readonly transport: "tcp" | "udp";
    readonly currentAttemptId: string | null;
  };
}

/** The dashboard's row for a Service: what it is called, where it opens, the state it is in. */
export const serviceRowOf = (view: ServiceViewDto): ServiceDto => ({
  id: view.service.id,
  sessionId: view.service.sessionId,
  label: view.service.name,
  status: serviceViewStatus(view),
  workspacePort: view.service.workspacePort,
  protocol: view.service.transport,
  hostPort: serviceViewHostPort(view),
});

export interface ServiceDto {
  readonly id: string;
  readonly sessionId: string;
  readonly label: string | null;
  readonly status: string;
  readonly workspacePort: number | null;
  readonly protocol: "tcp" | "udp";
  readonly hostPort: number | null;
}

/**
 * The worktree IS the session's identity (one worktree per session): its
 * branch, with the noisy default prefix receded. What you are working on
 * leads every row; the harness is a fact about it, not its name.
 */
export const worktreeName = (branch: string): string =>
  branch.startsWith("mend/") ? branch.slice("mend/".length) : branch;

/**
 * What to call an UNNAMED worktree: its branch is `mend/session/<uuid>` —
 * noise nobody recognizes — so the auto-name label stands in, and before one
 * lands, the short session id. A named worktree is always its own name.
 */
export const worktreeDisplayName = (session: SessionDto): string => {
  const name = worktreeName(session.branch);
  if (!name.startsWith("session/")) return name;
  return session.label ?? `session ${session.id.slice(0, 8)}`;
};

/** True when the label already IS the row's identity — don't repeat it. */
export const labelIsIdentity = (session: SessionDto): boolean =>
  worktreeName(session.branch).startsWith("session/") && session.label !== null;

// ─── server state: one cache entry, invalidated by the event stream ─────────

export interface Workbench {
  readonly projects: ReadonlyArray<ProjectDto>;
  readonly details: ReadonlyMap<string, ProjectDetailDto>;
  /** Live Services grouped by session — what is running right now. */
  readonly servicesBySession: ReadonlyMap<string, ReadonlyArray<ServiceDto>>;
  /** Live agent + shell processes per LIVE session — what lives in each worktree. */
  readonly processesBySession: ReadonlyMap<string, ReadonlyArray<SessionProcessDto>>;
}

export const WORKBENCH_KEY = ["workbench"];

/** The one server call surface the model needs — the dashboard's ctx.api. */
export type WorkbenchApi = <T>(
  method: "GET" | "POST" | "DELETE",
  route: string,
  body?: unknown,
) => Promise<T>;

export const fetchWorkbench = async (ctx: { readonly api: WorkbenchApi }): Promise<Workbench> => {
  const projects = await ctx.api<ReadonlyArray<ProjectDto>>("GET", "/projects");
  const [fetched, services] = await Promise.all([
    Promise.all(
      projects.map((project) => ctx.api<ProjectDetailDto>("GET", `/projects/${project.id}`)),
    ),
    ctx.api<ReadonlyArray<ServiceViewDto>>("GET", "/services"),
  ]);
  const servicesBySession = new Map<string, ServiceDto[]>();
  for (const service of services.map(serviceRowOf)) {
    const bucket = servicesBySession.get(service.sessionId) ?? [];
    bucket.push(service);
    servicesBySession.set(service.sessionId, bucket);
  }
  // What lives in each LIVE worktree: the agent and shells come from the
  // session detail (settled sessions have nothing live — no fetch for them).
  const liveSessions = fetched.flatMap((detail) =>
    detail.sessions.filter((session) => LIVE_STATUSES.has(session.status)),
  );
  const detailed = await Promise.all(
    liveSessions.map(async (session) => {
      try {
        return await ctx.api<SessionDetailDto>("GET", `/sessions/${session.id}`);
      } catch {
        return null;
      }
    }),
  );
  const processesBySession = new Map<string, ReadonlyArray<SessionProcessDto>>();
  for (const detail of detailed) {
    if (detail === null) continue;
    processesBySession.set(
      detail.session.id,
      detail.processes.filter(
        (process) =>
          process.exitedAt === null && process.kind !== "service" && process.kind !== "screen",
      ),
    );
  }
  return {
    projects,
    details: new Map(fetched.map((detail) => [detail.project.id, detail])),
    servicesBySession,
    processesBySession,
  };
};

// ─── optimistic cache surgery: pure Workbench → Workbench ───────────────────

/** Apply `f` to every session row in every project detail. */
export const mapWorkbenchSessions = (
  data: Workbench,
  f: (session: SessionDto) => SessionDto,
): Workbench => ({
  ...data,
  details: new Map(
    [...data.details].map(([id, detail]) => [id, { ...detail, sessions: detail.sessions.map(f) }]),
  ),
});

export const mapProjectSessions = (
  data: Workbench,
  projectId: string,
  f: (sessions: ReadonlyArray<SessionDto>) => ReadonlyArray<SessionDto>,
): Workbench => {
  const detail = data.details.get(projectId);
  if (detail === undefined) return data;
  const details = new Map(data.details);
  details.set(projectId, { ...detail, sessions: f(detail.sessions) });
  return { ...data, details };
};

export const prependSession = (
  data: Workbench,
  projectId: string,
  session: SessionDto,
): Workbench => mapProjectSessions(data, projectId, (sessions) => [session, ...sessions]);

export const replaceSession = (
  data: Workbench,
  projectId: string,
  oldId: string,
  session: SessionDto,
): Workbench =>
  mapProjectSessions(data, projectId, (sessions) =>
    sessions.map((candidate) => (candidate.id === oldId ? session : candidate)),
  );

export const removeSession = (data: Workbench, projectId: string, sessionId: string): Workbench =>
  mapProjectSessions(data, projectId, (sessions) =>
    sessions.filter((candidate) => candidate.id !== sessionId),
  );

// ─── pane derivations ───────────────────────────────────────────────────────

export interface ProjectItem {
  readonly project: ProjectDto;
  readonly total: number;
  readonly live: number;
  /** Sessions whose agent ended and whose workspace is still being saved or ended. */
  readonly stopping: number;
  readonly open: number;
}

export interface SessionItem {
  readonly session: SessionDto;
  readonly annotation: SessionAnnotationDto | undefined;
  readonly services: ReadonlyArray<ServiceDto>;
  /** Live agent + shell processes — what lives in this worktree right now. */
  readonly processes: ReadonlyArray<SessionProcessDto>;
  readonly handedOffFrom?: string;
}

/**
 * The container tier: one durable worktree and the conversations inside it.
 * Against a worktree-aware server these are real entities (several sessions
 * can share one); against an older server every session is its own pseudo
 * group — exactly today's world, so the UI degrades to what it was.
 */
export interface WorktreeGroup {
  /** Row identity for selection — the worktree id, or the lone session's id. */
  readonly key: string;
  /** Null on pre-worktree servers: no server-side container to address. */
  readonly id: string | null;
  readonly name: string;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly createdAt: string;
  /** Newest-live-first, same ordering the flat list had. */
  readonly sessions: ReadonlyArray<SessionItem>;
  readonly live: number;
  /** Change facts — identical on every member, read off any of them. */
  readonly annotation: SessionAnnotationDto | undefined;
  readonly handedOffFrom?: string;
}

export interface HarnessItem {
  /** null = resume with the same harness the session last ran. */
  readonly harness: string | null;
  readonly label: string;
  readonly hint: string;
}

export const deriveProjects = (data: Workbench | undefined): ReadonlyArray<ProjectItem> =>
  (data?.projects ?? []).map((project): ProjectItem => {
    const detail = data?.details.get(project.id);
    const sessions = detail?.sessions ?? [];
    const live = sessions.filter((s) => LIVE_STATUSES.has(s.status)).length;
    const stopping = sessions.filter((s) => s.status === "stopping").length;
    const open = (detail?.annotations ?? []).reduce((sum, a) => sum + a.openComments, 0);
    return { project, total: sessions.length, live, stopping, open };
  });

export const bySessionRecency = (a: SessionDto, b: SessionDto): number => {
  const aLive = LIVE_STATUSES.has(a.status) ? 1 : 0;
  const bLive = LIVE_STATUSES.has(b.status) ? 1 : 0;
  if (aLive !== bLive) return bLive - aLive;
  return b.createdAt.localeCompare(a.createdAt);
};

export const toSessionItem =
  (data: Workbench, detail: ProjectDetailDto) =>
  (session: SessionDto): SessionItem => {
    const handoff = detail.worktrees?.find((w) => w.id === session.worktreeId)?.handoff ?? null;
    return {
      session,
      annotation: detail.annotations.find((a) => a.sessionId === session.id),
      services: data.servicesBySession.get(session.id) ?? [],
      processes: data.processesBySession.get(session.id) ?? [],
      ...(handoff === null ? {} : { handedOffFrom: handoff.machine }),
    };
  };

/**
 * A settled session that never had a conversation — no transcript captured, none in the harness
 * home — cannot be resumed or switched to another mode. The dashboard hides it;
 * `mend sessions --all` still lists it, and removing the worktree takes it along.
 */
export const isDeadEnd = (session: Pick<SessionDto, "status" | "hasTranscript">): boolean =>
  // A stopping session may still be saving, or kept for recovery: never hidden (story S23).
  !LIVE_STATUSES.has(session.status) &&
  session.status !== "stopping" &&
  session.hasTranscript === false;

export const deriveWorktrees = (
  data: Workbench | undefined,
  projectId: string | null,
): ReadonlyArray<WorktreeGroup> => {
  if (data === undefined || projectId === null) return [];
  const detail = data.details.get(projectId);
  if (detail === undefined) return [];
  const item = toSessionItem(data, detail);
  const sorted = detail.sessions
    .filter((session) => !isDeadEnd(session))
    .toSorted(bySessionRecency);
  const groups: Array<WorktreeGroup> = [];
  if (detail.worktrees === undefined) {
    for (const session of sorted) groups.push(pseudoGroup(session, item));
  } else {
    const claimed = new Set<string>();
    for (const worktree of detail.worktrees) {
      const members = sorted.filter((session) => session.worktreeId === worktree.id);
      for (const member of members) claimed.add(member.id);
      groups.push({
        key: worktree.id,
        id: worktree.id,
        name: worktree.name.startsWith("wt-")
          ? (members.find((m) => m.label !== null)?.label ??
            (members[0] === undefined ? worktree.name : `session ${members[0].id.slice(0, 8)}`))
          : worktree.name,
        branch: worktree.branch,
        baseRef: worktree.baseRef,
        createdAt: worktree.createdAt,
        sessions: members.map(item),
        live: members.filter((session) => LIVE_STATUSES.has(session.status)).length,
        annotation: detail.annotations.find((a) => members.some((m) => m.id === a.sessionId)),
        ...(worktree.handoff === undefined || worktree.handoff === null
          ? {}
          : { handedOffFrom: worktree.handoff.machine }),
      });
    }
    // Optimistic pending rows have no worktree yet — each is its own group.
    for (const session of sorted) {
      if (claimed.has(session.id)) continue;
      groups.push(pseudoGroup(session, item));
    }
  }
  return groups.toSorted((a, b) => {
    if (a.live > 0 !== b.live > 0) return a.live > 0 ? -1 : 1;
    const aNewest = a.sessions[0]?.session.createdAt ?? a.createdAt;
    const bNewest = b.sessions[0]?.session.createdAt ?? b.createdAt;
    return bNewest.localeCompare(aNewest);
  });
};

export const pseudoGroup = (
  session: SessionDto,
  item: (session: SessionDto) => SessionItem,
): WorktreeGroup => ({
  key: session.id,
  id: null,
  name: worktreeDisplayName(session),
  branch: session.branch,
  baseRef: session.baseRef,
  createdAt: session.createdAt,
  sessions: [item(session)],
  live: LIVE_STATUSES.has(session.status) ? 1 : 0,
  annotation: item(session).annotation,
});

/**
 * The picker's rows: resume offers the same harness first, then the crossings. A new session
 * either starts a new worktree or joins the one named in `joining`, and its rows say which.
 */
export const deriveHarnesses = (
  resuming: SessionDto | null,
  joining: string | null = null,
): ReadonlyArray<HarnessItem> => {
  if (resuming !== null) {
    const others = Object.keys(HARNESS_COMMANDS).filter((h) => h !== resuming.harness);
    // A `mend run` command has no agent to resume: it comes back as a shell or another harness.
    const same: ReadonlyArray<HarnessItem> = resumesOwnHarness(resuming.harness)
      ? [
          {
            harness: null,
            label: resuming.harness,
            hint: "same harness · native resume, conversation intact",
          },
        ]
      : [];
    return [
      ...same,
      ...others.map(
        (harness): HarnessItem => ({
          harness,
          label: harness,
          hint:
            harness === "shell"
              ? "a bash in the worktree · resume either agent from inside"
              : "the conversation crosses as a distilled prompt",
        }),
      ),
    ];
  }
  const where = joining === null ? "new worktree" : `joins ${joining}`;
  return Object.keys(HARNESS_COMMANDS).map(
    (harness): HarnessItem => ({
      harness,
      label: harness,
      hint:
        harness === "shell"
          ? `a plain bash session · ${where}, recorded`
          : `mend ${harness} · ${where}, recorded session`,
    }),
  );
};

/**
 * A conversation's own name: the label it was given, else the harness and the
 * short session id. The machine id is the fallback, never the headline.
 */
export const sessionDisplayName = (session: SessionDto): string => {
  if (session.label !== null && session.label !== "") return session.label;
  if (isPendingId(session.id)) return `${session.harness} · starting`;
  return `${session.harness} ${session.id.slice(0, 8)}`;
};

/** What the worktree forked from, as a word: its base ref, else the base sha. */
export const groupBaseLabel = (group: WorktreeGroup): string => {
  if (group.baseRef !== null && group.baseRef !== "") return group.baseRef;
  const sha = group.sessions[0]?.session.baseSha ?? "";
  return sha === "" ? "base unknown" : sha.slice(0, 7);
};

/** When this worktree last saw a conversation start — its activity fact. */
export const groupActivityAt = (group: WorktreeGroup): string =>
  group.sessions.reduce(
    (newest, item) => (item.session.createdAt > newest ? item.session.createdAt : newest),
    group.createdAt,
  );

/**
 * The worktree's word: its most pressing session's (docs/dashboard-status-stories.md, "Worktree
 * states") — waiting, running, starting, stopping, idle — and `settled` when none is live or
 * stopping. A worktree whose only session is starting says `starting`, never `running`; one whose
 * session is still saving says `stopping`, never `settled`.
 */
export const foldGroupStatus = (group: WorktreeGroup): string => {
  const statuses = new Set(group.sessions.map((item) => item.session.status));
  for (const word of ["waiting", "running", "starting", "stopping", "idle"]) {
    if (statuses.has(word)) return word;
  }
  return "settled";
};

/** A section's fact for live and stopping counts: `1 live · 1 stopping`, or `settled`. */
export const liveCountWords = (live: number, stopping: number): string => {
  const words = [
    ...(live > 0 ? [`${live} live`] : []),
    ...(stopping > 0 ? [`${stopping} stopping`] : []),
  ];
  return words.length === 0 ? "settled" : words.join(" · ");
};

/** `<1m`, `4m`, `2h`, `3d`: how long since `iso`; null when unreadable or in the future. */
export const elapsedWords = (iso: string, now: number = Date.now()): string | null => {
  const ms = now - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

/**
 * Where a launch stands, as a starting session's row says it (stories S1, S2): what the server's
 * launch phase words name, shortened; `launching` before the server names one.
 */
export const startingWordsOf = (session: SessionDto): string => {
  if (isPendingId(session.id)) return "launching";
  const phase = launchPhaseOf(session.summary);
  if (phase === null) return "launching";
  switch (phase.kind) {
    case "waiting-previous":
      return phase.words.endsWith("is saving")
        ? "waiting for the previous save"
        : "waiting for the previous session";
    case "booting":
      return "booting";
    case "queued":
      return "queued";
    case "building":
      return "building the image";
    case "preparing":
      return "preparing the workspace";
  }
};

/** What the detail pane says under a starting session (story S2): the phase, explained. */
export const startingExplanationOf = (session: SessionDto): string => {
  const phase = isPendingId(session.id) ? null : launchPhaseOf(session.summary);
  if (phase === null) return "launching";
  switch (phase.kind) {
    case "waiting-previous":
      return phase.words.endsWith("is saving")
        ? "the previous session in this worktree is still saving · this one starts from its save"
        : phase.words;
    case "booting":
      return "the workspace is booting · the agent starts when it is up";
    case "queued":
      return "the launch waits for a worker · it starts when one takes it";
    case "building":
      return `${phase.words} · the agent starts once it is built and booted`;
    case "preparing":
      return "the workspace has no runtime yet · after an update, building its image takes about 8 minutes";
  }
};

/**
 * The time fact a session carries (stories S3, S9, S16-S18, S29), never a bare age:
 * - `up 4m` while its agent's own process is live, from that process's start (a resumed session's
 *   creation is not how long its agent has run); `shell up 4m` for a shell session; `activity
 *   seen 4m ago` for an agent Mend observed rather than launched;
 * - `agent ended 5m ago` once that process exited and the session is still live (shells or
 *   Services hold it);
 * - `ended 5m ago` once the session settled;
 * - `created 2h ago` when none of those is known (an older server, no agent row).
 * Null while it starts or stops (the phase or the save says more) or when no time can be read.
 */
export const sessionTimeWords = (item: SessionItem, now: number = Date.now()): string | null => {
  const { session } = item;
  if (session.status === "starting" || session.status === "stopping") return null;
  const agent = item.annotation?.currentAgent ?? null;
  const created = elapsedWords(session.createdAt, now);
  const createdWords = created === null ? null : `created ${agoWords(created)}`;
  if (LIVE_STATUSES.has(session.status)) {
    if (agent === null || agent.createdAt === undefined) return createdWords;
    if (agent.exitedAt !== null) {
      const ended = elapsedWords(agent.exitedAt, now);
      return ended === null ? createdWords : `agent ended ${agoWords(ended)}`;
    }
    const up = elapsedWords(agent.createdAt, now);
    if (up === null) return createdWords;
    if (agent.kind === "agent-external") return `activity seen ${agoWords(up)}`;
    return session.harness === "shell" ? `shell up ${up}` : `up ${up}`;
  }
  const settledAt = session.settledAt ?? null;
  const ended = settledAt === null ? null : elapsedWords(settledAt, now);
  return ended === null ? createdWords : `ended ${agoWords(ended)}`;
};

/** `just now` under a minute, else `5m ago`. */
const agoWords = (elapsed: string): string => (elapsed === "<1m" ? "just now" : `${elapsed} ago`);

/**
 * What a session row leads with (story S31): its state, short enough to survive a narrow column —
 * the save or hold line, the launch phase, else the time fact. Fitted on its own, before the
 * harness, so it is cut, never dropped.
 */
export const sessionStateWords = (item: SessionItem, now: number = Date.now()): string | null => {
  const hold = sessionHold(item);
  if (hold !== null) return hold;
  if (item.session.importedConversationWaiting === true) return "waiting for a first message";
  if (item.session.status === "starting") return startingWordsOf(item.session);
  return sessionTimeWords(item, now);
};

// ─── attach + verb helpers ──────────────────────────────────────────────────

/**
 * Where "get me in" should land when the session has no live agent terminal:
 * the newest LIVE shell, so repeated attaches rejoin the same one instead of
 * stacking a fresh bash per attempt (the five-orphan-shells failure mode).
 * Null = nothing attachable; opening a new shell is then honest.
 */
export const liveShellOf = (
  processes: ReadonlyArray<SessionProcessDto>,
): SessionProcessDto | null =>
  processes.findLast((process) => process.kind === "shell" && process.exitedAt === null) ?? null;

/**
 * The session's live protocol agent — a phone pickup driving the same
 * conversation over stream-json. It holds the workspace with no PTY behind it,
 * so a terminal "get me in" must take it over (hand back to a TUI) rather than
 * report the attach unavailable or open a bare shell. Null = no pickup to take.
 */
export const liveProtocolOf = (
  processes: ReadonlyArray<SessionProcessDto>,
): SessionProcessDto | null =>
  processes.find((process) => process.kind === "agent-protocol" && process.exitedAt === null) ??
  null;

/**
 * What `a` — attach — may do with the selected conversation. Attach takes the
 * terminal's write authority, so it is only ever offered for a session that is
 * already live: a settled one is reported settled and left alone. Attach NEVER
 * resumes; `r` is the verb that brings a settled session back, and keeping the
 * two apart is why a held `a` can no longer wake a finished session by accident.
 * A `starting` row has no PTY yet — attaching would suspend the dashboard, be
 * refused, and bounce straight back.
 */
export type AttachPlan =
  | { readonly kind: "attach"; readonly session: SessionDto }
  | { readonly kind: "starting"; readonly session: SessionDto }
  | { readonly kind: "settled"; readonly session: SessionDto }
  | { readonly kind: "stopping"; readonly session: SessionDto }
  | { readonly kind: "pending"; readonly session: SessionDto }
  | { readonly kind: "none" };

export const planAttach = (session: SessionDto | null): AttachPlan => {
  if (session === null) return { kind: "none" };
  if (isPendingId(session.id)) return { kind: "pending", session };
  // Stopped, its workspace still saving (or kept): nothing to attach to, and not settled yet.
  if (session.status === "stopping") return { kind: "stopping", session };
  if (!LIVE_STATUSES.has(session.status)) return { kind: "settled", session };
  if (session.status === "starting") return { kind: "starting", session };
  return { kind: "attach", session };
};

/**
 * A start or resume from this dashboard, followed until its session can be attached or has
 * ended. Only the one the person is still waiting on attaches by itself; the others say they are
 * ready and wait for `a`.
 */
export interface StartWatch {
  /** The watch's own key: a launch's pending row id, or a fresh one for a resume. */
  readonly id: string;
  readonly verb: "started" | "resumed";
  /** The session the start call answered with; null while the call is in flight. */
  readonly sessionId: string | null;
}

export type StartProgress =
  | { readonly kind: "starting" }
  | { readonly kind: "ready"; readonly session: SessionDto }
  | { readonly kind: "ended"; readonly session: SessionDto };

const findWorkbenchSession = (data: Workbench, id: string): SessionDto | null => {
  for (const detail of data.details.values()) {
    const found = detail.sessions.find((session) => session.id === id);
    if (found !== undefined) return found;
  }
  return null;
};

/**
 * Where a watched start stands, read the way `a` reads a row: ready once `a` would attach, ended
 * once `a` would refuse it as settled or stopping. A session the workbench has not listed yet is
 * still starting.
 */
export const startProgress = (data: Workbench, watch: StartWatch): StartProgress => {
  if (watch.sessionId === null) return { kind: "starting" };
  const plan = planAttach(findWorkbenchSession(data, watch.sessionId));
  switch (plan.kind) {
    case "attach":
      return { kind: "ready", session: plan.session };
    case "settled":
    case "stopping":
      return { kind: "ended", session: plan.session };
    default:
      return { kind: "starting" };
  }
};

/**
 * What `r` — resume — may do with the selected conversation: only a settled
 * session can be resumed, and a live one is reported live rather than being
 * restarted underneath the agent still working in it.
 */
export type ResumePlan =
  | { readonly kind: "resume"; readonly session: SessionDto }
  | { readonly kind: "live"; readonly session: SessionDto }
  | { readonly kind: "pending"; readonly session: SessionDto }
  | { readonly kind: "none" };

export const planResume = (session: SessionDto | null): ResumePlan => {
  if (session === null) return { kind: "none" };
  if (isPendingId(session.id)) return { kind: "pending", session };
  if (LIVE_STATUSES.has(session.status)) return { kind: "live", session };
  return { kind: "resume", session };
};

/**
 * The one-at-a-time guard for the verbs that start work. A key repeat, or a
 * second press while the server is still answering, must not provision a
 * second workspace: the gate is taken SYNCHRONOUSLY in the key handler, before
 * any await or state update, and released when the request settles. React
 * state would be too late — it lands a paint after the second keystroke.
 */
export interface LaunchGate {
  /** True when the caller now holds `key`; false when somebody already does. */
  readonly take: (key: string) => boolean;
  readonly release: (key: string) => void;
  readonly held: (key: string) => boolean;
  /** How many starts are in flight — the chrome says so. */
  readonly count: () => number;
}

export const createLaunchGate = (): LaunchGate => {
  const taken = new Set<string>();
  return {
    take: (key) => {
      if (taken.has(key)) return false;
      taken.add(key);
      return true;
    },
    release: (key) => {
      taken.delete(key);
    },
    held: (key) => taken.has(key),
    count: () => taken.size,
  };
};

/**
 * The optimistic stop: the row settles AND its live process/service fact
 * lines drop in the same paint — the server's refetch only confirms.
 */
export const markSessionStopped = (data: Workbench, sessionId: string): Workbench => {
  const processesBySession = new Map(data.processesBySession);
  processesBySession.delete(sessionId);
  // Services outlive the stop only while another session runs in the workspace (docs/adr/0026):
  // their rows stay until the server's refetch says whether they stopped with it.
  return {
    ...mapWorkbenchSessions(data, (session) =>
      // Asked, not observed (story S28): `stopping` until the server says how it ended. A session
      // with Services reads as stopped with what holds it until then.
      session.id === sessionId
        ? {
            ...session,
            status:
              (data.servicesBySession.get(sessionId) ?? []).length > 0 ? "stopped" : "stopping",
          }
        : session,
    ),
    processesBySession,
  };
};

/** The optimistic Stop services: the session's Service rows leave before the server answers. */
export const markServicesStopped = (data: Workbench, sessionId: string): Workbench => {
  const servicesBySession = new Map(data.servicesBySession);
  servicesBySession.delete(sessionId);
  return { ...data, servicesBySession };
};

/** Statuses only a live agent (or a launch about to have one) produces. */
const AGENT_WORKING: ReadonlySet<string> = new Set(["starting", "running", "waiting"]);

/**
 * What keeps ⇧D from removing the session from under its agent, in observed words; null when it
 * may go. A live agent in an `idle` session finished its turn and sits at its prompt; an `idle`
 * whose agent ended (a shell or Services hold the workspace) may go.
 */
export const agentStillThere = (item: SessionItem): string | null => {
  const agent = item.annotation?.currentAgent ?? null;
  const agentLive =
    agent === null
      ? item.processes.some((process) => process.kind !== "shell" && process.exitedAt === null)
      : agent.exitedAt === null;
  if (AGENT_WORKING.has(item.session.status)) return "the agent is still working";
  return agentLive ? "the agent is at its prompt" : null;
};

/**
 * What the conversation reads once its agent is no longer live while its Services keep the
 * workspace up — `agent stopped · 3 services keep the workspace up` — else null. A stop leaves
 * Services running, so the status word alone would hide a workspace that is still up.
 */
export const sessionHold = (item: SessionItem): string | null => {
  // A workspace a stop is still saving (docs/adr/0002) reads what is left, first.
  const capture = captureLineOf(item.session);
  if (capture !== null) return capture;
  // Stopping with no save to report (stories S5, S20-S22): what Mend has not observed yet is the
  // workspace's end. Never "still up" (the executor may not be answering) nor "saved".
  if (item.session.status === "stopping") {
    const agent = item.annotation?.currentAgent ?? null;
    return agent !== null && agent.exitedAt !== null
      ? "agent ended · workspace end not confirmed"
      : "workspace end not confirmed";
  }
  return servicesHoldOf(item);
};

/**
 * Whether the session's Services keep its workspace up after its agent ended, in words — the one
 * fact ⇧K acts on to stop Services. Never derived from the display line (a save line is not a
 * Service).
 */
export const servicesHoldOf = (item: SessionItem): string | null => {
  const agent = item.annotation?.currentAgent ?? null;
  const agentProcessLive = item.processes.some(
    (process) => process.kind !== "shell" && process.exitedAt === null,
  );
  return servicesHoldLine({
    agentLive:
      agent === null
        ? agentProcessLive || AGENT_WORKING.has(item.session.status)
        : agentIsLive(item.session, agent),
    agentOutcome: agentOutcome(agent),
    liveServices: Math.max(item.annotation?.liveServices ?? 0, item.services.length),
  });
};

/**
 * A session row's second line (story S31): its state first, cut to fit and never dropped, then the
 * harness and what lives in it, dropped from the end as the column narrows.
 */
export const sessionRowFacts = (
  item: SessionItem,
  width: number,
  now: number = Date.now(),
): string => {
  const agents = item.processes.filter((process) => process.kind !== "shell").length;
  const shells = item.processes.filter((process) => process.kind === "shell").length;
  const services = item.services.length;
  const state = sessionStateWords(item, now);
  // A wide column keeps room for ` · claude` after the state; a narrow one gives the state all of
  // it but the ` …` that says more was cut.
  const stateWidth = width > 40 ? width - 9 : width - 2;
  return fitHints(
    [
      ...(state === null ? [] : [cut(state, stateWidth)]),
      ...(item.handedOffFrom === undefined ? [] : [`handed off from ${item.handedOffFrom}`]),
      item.session.harness,
      ...(shells > 0 ? [`${shells} shell`] : []),
      ...(agents > 0 ? [`${agents} agent`] : []),
      ...(services > 0 && servicesHoldOf(item) === null ? [`${services} service`] : []),
    ],
    width,
  );
};

/** Cut to width with an ellipsis. */
const cut = (text: string, width: number): string =>
  text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;

/** The optimistic removal: the whole group leaves the list before the server answers. */
export const removeWorktreeGroup = (
  data: Workbench,
  projectId: string,
  group: WorktreeGroup,
): Workbench => {
  const memberIds = new Set(group.sessions.map((item) => item.session.id));
  const detail = data.details.get(projectId);
  if (detail === undefined) return data;
  const details = new Map(data.details);
  details.set(projectId, {
    ...detail,
    sessions: detail.sessions.filter((session) => !memberIds.has(session.id)),
    ...(detail.worktrees === undefined
      ? {}
      : { worktrees: detail.worktrees.filter((worktree) => worktree.id !== group.id) }),
  });
  return { ...data, details };
};

// ─── the base picker ────────────────────────────────────────────────────────

export interface BranchDto {
  readonly name: string;
  readonly sha: string;
  readonly committedAt: string;
  readonly isDefault: boolean;
}

/**
 * Subsequence fuzzy score, fzf-flavored: every query character must appear in
 * order; consecutive hits and segment starts (after `/`, `-`, `_`, `.`) score
 * higher; earlier matches beat later ones. Null = no match. Case-insensitive.
 */
export const fuzzyScore = (query: string, candidate: string): number | null => {
  if (query === "") return 0;
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  let score = 0;
  let last = -1;
  for (const char of q) {
    const at = c.indexOf(char, last + 1);
    if (at === -1) return null;
    if (at === last + 1) score += 3;
    else if (at === 0 || "/-_.".includes(c[at - 1] ?? "")) score += 2;
    else score += 1;
    score -= (at - last - 1) * 0.01;
    last = at;
  }
  return score;
};

/**
 * The picker's rows for one query: fuzzy-filtered, best score first, ties by
 * most recent commit; an empty query lists everything, default branch on top.
 */
export const filterBranches = (
  branches: ReadonlyArray<BranchDto>,
  query: string,
): ReadonlyArray<BranchDto> => {
  const scored = branches.flatMap((branch) => {
    const score = fuzzyScore(query, branch.name);
    return score === null ? [] : [{ branch, score }];
  });
  return scored
    .toSorted((a, b) => {
      if (query === "" && a.branch.isDefault !== b.branch.isDefault) {
        return a.branch.isDefault ? -1 : 1;
      }
      if (a.score !== b.score) return b.score - a.score;
      return b.branch.committedAt.localeCompare(a.branch.committedAt);
    })
    .map((entry) => entry.branch);
};

/** The creation modal's state: one record, three visible steps. */
export interface CreatingState {
  readonly projectId: string;
  readonly step: "name" | "base" | "harness";
  readonly name: string;
  /** Null while the fetch is in flight — it starts when the modal opens. */
  readonly branches: ReadonlyArray<BranchDto> | null;
  /**
   * The branch lookup's own failure, in the user's words. A request error is
   * NEVER folded into an empty list: "this repository has no other branches"
   * and "Mend could not read them" are different facts and the modal says which.
   */
  readonly branchError: string | null;
  readonly query: string;
  readonly baseIndex: number;
  /** Chosen base (null = the default branch). */
  readonly base: string | null;
  /** The name joins an existing worktree — base is fixed, step skipped. */
  readonly joins: boolean;
  readonly harnessIndex: number;
}

/**
 * What the base step has to say about its list right now — loading, the error
 * that stopped it, or genuine emptiness. Null = the list speaks for itself.
 */
export const baseStepNotice = (state: CreatingState): string | null => {
  if (state.branchError !== null) {
    return `branches unreadable · ${state.branchError} · enter uses the default`;
  }
  if (state.branches === null) return "reading branches…";
  if (state.branches.length === 0) return "no branches read · enter uses the default branch";
  if (filterBranches(state.branches, state.query).length === 0) {
    return "no branch matches · enter uses the default branch";
  }
  return null;
};

/** Commit the base step: the highlighted branch (default branch = null base). */
export const advanceFromBase = (current: CreatingState): CreatingState => {
  const chosen = filterBranches(current.branches ?? [], current.query)[current.baseIndex];
  return {
    ...current,
    base: chosen === undefined || chosen.isDefault ? null : chosen.name,
    step: "harness",
  };
};

// ─── the layout: a stacked nav sidebar beside the session pane ──────────────

/**
 * The four panes, and also the drill-down order: a project holds worktrees, a
 * worktree holds sessions, a session has a detail. Selecting in one
 * re-populates the ones below it.
 */
export type Column = "projects" | "worktrees" | "sessions" | "detail";

export const COLUMNS: ReadonlyArray<Column> = ["projects", "worktrees", "sessions", "detail"];

/** The three navigation panes — stacked in the sidebar, top to bottom. */
export type NavSection = "projects" | "worktrees" | "sessions";

export const NAV_SECTIONS: ReadonlyArray<NavSection> = ["projects", "worktrees", "sessions"];

export const isNavSection = (column: Column): column is NavSection => column !== "detail";

/**
 * Each pane's number, lazygit's way: the side panels count down the sidebar from 1 and the big
 * pane on the right is 0. The digit jumps there and the pane's title carries it, so the number on
 * screen is the key that reaches it.
 */
export const PANE_NUMBER: Readonly<Record<Column, string>> = {
  projects: "1",
  worktrees: "2",
  sessions: "3",
  detail: "0",
};

/** The pane a digit jumps to; null for a digit no pane carries. */
export const paneForDigit = (digit: string): Column | null =>
  COLUMNS.find((column) => PANE_NUMBER[column] === digit) ?? null;

/** A pane's title with its number in front: ` [3] sessions · 2 ` once the frame pads it. */
export const numberedTitle = (column: Column, title: string): string =>
  `[${PANE_NUMBER[column]}] ${title}`;

/**
 * Tab's walk: every pane in order, wrapping at both ends like lazygit's nextBlock. The arrows keep
 * stepping through the hierarchy and stop at its ends; tab is the one that comes back around.
 */
export const cyclePane = (focus: Column, delta: number): Column => {
  const at = COLUMNS.indexOf(focus);
  if (at === -1) return "sessions";
  const next = (((at + delta) % COLUMNS.length) + COLUMNS.length) % COLUMNS.length;
  return COLUMNS[next] ?? focus;
};

/**
 * Where esc goes back to. The session pane returns to the list it was opened from (a digit can
 * reach it from any of them); a list returns to the one above it, and projects is the top.
 */
export const backFrom = (focus: Column, lastNav: NavSection): Column =>
  focus === "detail" ? lastNav : stepColumn(focus, -1);

/**
 * lazygit's `+`/`_`. Normal is the quarter sidebar; half gives the sidebar half the width for
 * long names; full gives the whole screen to the side the keyboard is on.
 */
export type ScreenMode = "normal" | "half" | "full";

export const SCREEN_MODES: ReadonlyArray<ScreenMode> = ["normal", "half", "full"];

export const stepScreenMode = (mode: ScreenMode, delta: number): ScreenMode => {
  const at = SCREEN_MODES.indexOf(mode);
  const next = (((at + delta) % SCREEN_MODES.length) + SCREEN_MODES.length) % SCREEN_MODES.length;
  return SCREEN_MODES[next] ?? mode;
};

/** The `/` filter: a case-insensitive substring of any of the row's words; empty keeps all. */
export const matchesFilter = (query: string, ...fields: ReadonlyArray<string | null>): boolean => {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return fields.some((field) => field !== null && field.toLowerCase().includes(needle));
};

/**
 * Which nav section stands open. The detail pane is not a nav section, so
 * reading a record leaves the sidebar exactly as it was — sessions by default.
 */
const expandedSection = (focus: Column, lastNav: NavSection): NavSection =>
  isNavSection(focus) ? focus : lastNav;

/** The session pane is the work; the sidebar is how you point at it. */
const SIDEBAR_SHARE = 0.25;
/** Half screen mode: long names get room, and the record still has half. */
const HALF_SIDEBAR_SHARE = 0.5;
/** Below this the sidebar stops being a list and starts being a rumour. */
const MIN_SIDEBAR_WIDTH = 24;
/** A record pane narrower than this wraps every line into noise. */
const MIN_DETAIL_WIDTH = 48;
/** Under this total width nothing sits side by side: one pane owns the screen. */
const SPLIT_MIN_WIDTH = MIN_SIDEBAR_WIDTH + MIN_DETAIL_WIDTH;
/** Two border rows and one row of content — the least a drawn pane can be. */
const MIN_SECTION_HEIGHT = 3;
/** Header, status and footer: the rows the body never gets. */
const CHROME_ROWS = 3;

export interface SectionLayout {
  readonly section: NavSection;
  /** The open section shows its list; the others show one summary line. */
  readonly expanded: boolean;
  /** Outer rows, the two border rows included. */
  readonly height: number;
  /** Rows the list itself gets. */
  readonly rows: number;
}

export interface DashboardLayout {
  /** Sidebar and session pane side by side; false = one pane owns the screen. */
  readonly split: boolean;
  /** Outer width of the stacked sidebar; 0 when it is off screen. */
  readonly sidebarWidth: number;
  /** The stacked sections, top to bottom; empty when the session pane owns the screen. */
  readonly sections: ReadonlyArray<SectionLayout>;
  /** Inner width and rows of the session pane; 0 when it is off screen. */
  readonly detailWidth: number;
  readonly detailRows: number;
  /** The panes that did not fit — the breadcrumb states their selection. */
  readonly offscreen: ReadonlyArray<Column>;
  /** Whether a breadcrumb row was drawn; a terminal too short spends it on the pane. */
  readonly breadcrumb: boolean;
}

/**
 * Stack the sections: the open one takes everything the two summaries leave.
 * Too short for three drawn panes and the open one takes the sidebar alone —
 * three two-row lists nobody can navigate is the worse answer.
 */
const stackSections = (body: number, open: NavSection): ReadonlyArray<SectionLayout> => {
  const room = body - (NAV_SECTIONS.length - 1) * MIN_SECTION_HEIGHT;
  if (room < MIN_SECTION_HEIGHT) {
    const height = Math.max(MIN_SECTION_HEIGHT, body);
    return [{ section: open, expanded: true, height, rows: height - 2 }];
  }
  return NAV_SECTIONS.map((section) =>
    section === open
      ? { section, expanded: true, height: room, rows: room - 2 }
      : { section, expanded: false, height: MIN_SECTION_HEIGHT, rows: 1 },
  );
};

/**
 * Where every pane sits. The session pane is the screen — three quarters of a
 * usable terminal — and the sidebar is the quarter that points at it: projects,
 * worktrees and sessions stacked, the focused one open and the other two folded
 * to the line that says what is selected. A terminal too narrow for both gives
 * the whole width to the side the keyboard is on, and the breadcrumb states the
 * rest; a terminal too short for three drawn panes shows the open one alone.
 */
export const planLayout = (
  width: number,
  height: number,
  focus: Column,
  lastNav: NavSection,
  mode: ScreenMode = "normal",
): DashboardLayout => {
  // Full screen mode is the narrow terminal's answer on purpose: one side, and the breadcrumb.
  const split = mode !== "full" && width >= SPLIT_MIN_WIDTH;
  const navVisible = split || isNavSection(focus);
  const share = mode === "half" ? HALF_SIDEBAR_SHARE : SIDEBAR_SHARE;
  const sidebarOuter = split
    ? Math.max(MIN_SIDEBAR_WIDTH, Math.min(width - MIN_DETAIL_WIDTH, Math.round(width * share)))
    : navVisible
      ? Math.max(4, width)
      : 0;
  const detailOuter = split ? width - sidebarOuter : navVisible ? 0 : Math.max(4, width);
  const build = (body: number, breadcrumb: boolean): DashboardLayout => {
    const sections = navVisible ? stackSections(body, expandedSection(focus, lastNav)) : [];
    const shown = new Set<Column>(sections.map((section) => section.section));
    if (detailOuter > 0) shown.add("detail");
    return {
      split,
      sidebarWidth: navVisible ? sidebarOuter : 0,
      sections,
      detailWidth: detailOuter === 0 ? 0 : Math.max(1, detailOuter - 2),
      detailRows: detailOuter === 0 ? 0 : Math.max(1, body - 2),
      offscreen: COLUMNS.filter((column) => !shown.has(column)),
      breadcrumb,
    };
  };
  const body = Math.max(MIN_SECTION_HEIGHT, height - CHROME_ROWS);
  const full = build(body, false);
  if (full.offscreen.length === 0) return full;
  // A breadcrumb is a row like any other, and the body pays for it — but only
  // while the body can still draw a pane. On a terminal that short, the pane wins.
  return body - 1 >= MIN_SECTION_HEIGHT ? build(body - 1, true) : full;
};

/**
 * Move through the hierarchy. Every destination is reachable — planLayout
 * opens whatever the focus lands on; only the endpoints stop a step.
 */
export const stepColumn = (focus: Column, delta: number): Column => {
  const at = COLUMNS.indexOf(focus);
  if (at === -1) return "sessions";
  return COLUMNS[Math.max(0, Math.min(COLUMNS.length - 1, at + delta))] ?? focus;
};

/**
 * The hints that FIT, joined: a key footer or a row's fact line cut mid-word is
 * one nobody trusts. Hints are ordered most-essential first and drop from the
 * end; an ellipsis then says there is more (the full list is `mend help ui`).
 */
export const fitHints = (hints: ReadonlyArray<string>, width: number): string => {
  const kept: Array<string> = [];
  for (const hint of hints) {
    const candidate = [...kept, hint].join(" · ");
    const wouldTruncate = kept.length + 1 < hints.length;
    if (candidate.length + (wouldTruncate ? 2 : 0) > width) break;
    kept.push(hint);
  }
  if (kept.length === hints.length) return kept.join(" · ");
  return kept.length === 0 ? "…" : `${kept.join(" · ")} …`;
};

/** Keep a list index inside its list after the list itself changed under it. */
export const clampIndex = (length: number, index: number): number =>
  length === 0 ? 0 : Math.max(0, Math.min(length - 1, index));

// ─── people in a workspace (docs/adr/0016, decisions 13 and 14) ─────────────

/** Who reads the dashboard, and the roster that names a retiring workspace's launcher. */
export interface Viewer {
  readonly userId: string | null;
  readonly members: ReadonlyArray<MemberNameDto>;
}

export const VIEWER_KEY = ["viewer"];

/**
 * Whether the workbench's rows have anything per-person to say (someone live in an executor, a
 * retirement under way): only then is the viewer worth a request. With per-person homes off the
 * project view lists nobody and no retirement, and the dashboard asks for nothing more.
 */
export const viewerNeeded = (data: Workbench | undefined): boolean =>
  data !== undefined &&
  [...data.details.values()].some((detail) => hasPersonFacts(detail.sessions));

/**
 * Read once per dashboard, and only once `viewerNeeded`; a server before organizations answers
 * with nobody.
 */
export const fetchViewer = async (ctx: { readonly api: WorkbenchApi }): Promise<Viewer> => {
  const [view, members] = await Promise.all([
    ctx.api<{ readonly userId: string }>("GET", "/organization").catch(() => null),
    ctx.api<ReadonlyArray<MemberNameDto>>("GET", "/organization/members").catch(() => []),
  ]);
  return { userId: view?.userId ?? null, members };
};

/** The selected session's waiting line and retirement, read while it is live. */
export interface WorkspaceFacts {
  readonly wait: ConversationWaitDto | null;
  readonly retirement: WorkspaceRetirementDto | null;
}

export const WORKSPACE_FACTS_KEY = (sessionId: string, reads: WorkspaceReads) => [
  "workspace-facts",
  sessionId,
  reads.waiting,
  reads.retirement,
];

/**
 * The reads the session row says are worth a request (`workspaceReadsOf`), at once; one not
 * worth it is nothing to say, and an older server's 404 reads as nothing to say.
 */
export const fetchWorkspaceFacts = async (
  api: WorkbenchApi,
  sessionId: string,
  reads: WorkspaceReads,
): Promise<WorkspaceFacts> => {
  const [wait, retirement] = await Promise.all([
    reads.waiting
      ? api<ConversationWaitDto | null>("GET", `/sessions/${sessionId}/waiting`).catch(() => null)
      : null,
    reads.retirement
      ? api<WorkspaceRetirementDto | null>(
          "GET",
          `/sessions/${sessionId}/workspace-retirement`,
        ).catch(() => null)
      : null,
  ]);
  return { wait, retirement };
};

/**
 * The session pane's workspace lines, wrapped to the pane: the shared workspace line, the
 * waiting line, the retirement line and, for the change's owner, how to replace it and what
 * would stop. Every word is kept; a line too long for one row takes the next.
 */
export const workspaceFactRows = (
  session: Pick<SessionDto, "id" | "livePeople" | "resourceStatusLines">,
  viewer: Viewer | undefined,
  facts: WorkspaceFacts | undefined,
  width: number,
): ReadonlyArray<string> =>
  workspaceLineList(
    sessionWorkspaceLines({
      sessionId: session.id,
      livePeople: session.livePeople ?? [],
      resourceStatusLines: session.resourceStatusLines ?? [],
      viewer: viewer?.userId ?? null,
      wait: facts?.wait ?? null,
      retirement: facts?.retirement ?? null,
      members: viewer?.members ?? [],
    }),
  ).flatMap((line) => {
    // A stop line keeps its indent on every row it wraps to.
    const indent = line.startsWith("  ") ? "  " : "";
    return wrapWords(line, width - indent.length).map((row) => `${indent}${row}`);
  });

/**
 * The join line where a new session would start in an existing worktree (by id, or by the name
 * the creation modal was given), wrapped to `width`; empty when nobody else's session runs there.
 * The per-person line names the others live there; the shared-home line needs the viewer, so it
 * is said only once the viewer was read for something else (`viewerNeeded`).
 */
export const worktreeJoinRows = (
  data: Workbench | undefined,
  projectId: string,
  worktree: { readonly id: string } | { readonly name: string },
  viewerId: string | null,
  width: number,
): ReadonlyArray<string> => {
  const detail = data?.details.get(projectId);
  const id =
    "id" in worktree
      ? worktree.id
      : detail?.worktrees?.find((candidate) => candidate.name === worktree.name)?.id;
  if (detail === undefined || id === undefined) return [];
  const line = worktreeJoinLine(detail.sessions, id, viewerId);
  return line === null ? [] : wrapWords(line, width);
};

// ─── the keymap: one table, so the footer and `?` cannot drift from the handler ─

/**
 * Every verb the dashboard's base layer answers to. Modal layers (the harness
 * picker, the creation modal, the adopt offer, the label input, the `/`
 * filter, the `?` overlay) own the keyboard while they are open and are not
 * described here.
 */
export type DashboardVerb =
  | "quit"
  | "moveUp"
  | "moveDown"
  | "pageUp"
  | "pageDown"
  | "columnLeft"
  | "columnRight"
  | "nextPane"
  | "prevPane"
  | "jumpProjects"
  | "jumpWorktrees"
  | "jumpSessions"
  | "jumpDetail"
  | "back"
  | "filter"
  | "nextScreenMode"
  | "prevScreenMode"
  | "help"
  | "attach"
  | "resume"
  | "newSession"
  | "newWorktree"
  | "rename"
  | "openWeb"
  | "review"
  | "stop"
  | "remove"
  | "refresh";

/** The `?` overlay's sections, lazygit's Local / Global / Navigation in Mend's words. */
export type KeyGroup = "navigate" | "session" | "dashboard";

export const KEY_GROUP_TITLE: Readonly<Record<KeyGroup, string>> = {
  navigate: "move around",
  session: "act on the selection",
  dashboard: "the dashboard",
};

export interface KeyBinding {
  readonly verb: DashboardVerb;
  /** opentui key names this binding answers to (see `strokeName` for the printable symbols). */
  readonly keys: ReadonlyArray<string>;
  /** Whether shift must be held; "any" when the key already encodes it. */
  readonly shift: boolean | "any";
  /**
   * How the footer names this verb, per column. A verb with no entry for a
   * column still works there — it is simply not worth a line of help.
   */
  readonly hints: Partial<Record<Column, string>>;
  /** What `?` says the verb does. Bindings of one verb share it; the first one that has it wins. */
  readonly help?: string;
  /** Where `?` lists it; bindings of one verb share it too. */
  readonly group?: KeyGroup;
  /**
   * A hint the footer keeps in every pane, after whatever of the pane's own hints fit: lazygit's
   * `Keybindings: ?`. Read off the table like every other hint, never written beside it.
   */
  readonly footer?: string;
}

/**
 * The keymap, the footer AND the `?` overlay, in one table and in footer order
 * (most essential first, because a narrow footer drops from the end). Nothing
 * else in the dashboard may bind a base-layer key: a binding the footer or `?`
 * never names, or help naming a key nothing answers to, is the drift this table
 * exists to make impossible — and `dashboard-model.test.ts` proves it.
 */
export const KEY_BINDINGS: ReadonlyArray<KeyBinding> = [
  {
    verb: "moveUp",
    keys: ["up", "k"],
    shift: false,
    hints: {
      projects: "↑↓ move",
      worktrees: "↑↓ move",
      sessions: "↑↓ move",
      detail: "↑↓ scroll",
    },
    help: "up the list, or back through the record",
    group: "navigate",
  },
  {
    verb: "moveDown",
    keys: ["down", "j"],
    shift: false,
    hints: {},
    help: "down the list, or toward the newest line",
    group: "navigate",
  },
  { verb: "pageUp", keys: ["pageup"], shift: false, hints: {}, help: "up ten", group: "navigate" },
  {
    verb: "pageDown",
    keys: ["pagedown"],
    shift: false,
    hints: {},
    help: "down ten",
    group: "navigate",
  },
  {
    verb: "jumpProjects",
    keys: ["1"],
    shift: false,
    hints: {},
    help: "jump to [1] projects",
    group: "navigate",
  },
  {
    verb: "jumpWorktrees",
    keys: ["2"],
    shift: false,
    hints: {},
    help: "jump to [2] worktrees",
    group: "navigate",
  },
  {
    verb: "jumpSessions",
    keys: ["3"],
    shift: false,
    hints: {},
    help: "jump to [3] sessions",
    group: "navigate",
  },
  {
    verb: "jumpDetail",
    keys: ["0"],
    shift: false,
    hints: {},
    help: "jump to [0], the session pane",
    group: "navigate",
  },
  {
    verb: "columnRight",
    keys: ["return", "linefeed", "l", "right"],
    shift: false,
    hints: { projects: "→ worktrees", worktrees: "←→ panes", sessions: "←→ panes" },
    help: "drill in: projects, worktrees, sessions, then [0]",
    group: "navigate",
  },
  {
    verb: "columnLeft",
    keys: ["left", "h", "-", "backspace"],
    shift: false,
    hints: { detail: "← sessions" },
    help: "one pane back up the hierarchy",
    group: "navigate",
  },
  {
    verb: "nextPane",
    keys: ["tab"],
    shift: false,
    hints: {},
    help: "next pane, round to the first after the last",
    group: "navigate",
  },
  { verb: "prevPane", keys: ["backtab"], shift: "any", hints: {} },
  {
    verb: "prevPane",
    keys: ["tab"],
    shift: true,
    hints: {},
    help: "previous pane, round to the last before the first",
    group: "navigate",
  },
  {
    verb: "back",
    keys: ["escape"],
    shift: false,
    hints: {},
    help: "clear the filter, else back to where you came from",
    group: "navigate",
  },
  {
    verb: "filter",
    keys: ["/"],
    shift: false,
    hints: {},
    help: "filter this list; enter keeps the filter, esc clears it",
    group: "navigate",
  },
  {
    verb: "attach",
    keys: ["a"],
    shift: false,
    hints: { worktrees: "a attach", sessions: "a attach", detail: "a attach" },
    help: "attach this terminal to the live session",
    group: "session",
  },
  {
    verb: "resume",
    keys: ["r"],
    shift: false,
    hints: { worktrees: "r resume", sessions: "r resume", detail: "r resume" },
    help: "resume the settled session, on a harness you pick",
    group: "session",
  },
  {
    verb: "newSession",
    keys: ["n"],
    shift: false,
    hints: {
      projects: "n/w new worktree",
      worktrees: "n new session",
      sessions: "n new session",
    },
    help: "another session in this worktree, or a new worktree",
    group: "session",
  },
  {
    verb: "newWorktree",
    keys: ["w"],
    shift: false,
    hints: { worktrees: "w new worktree", sessions: "w new worktree" },
    help: "a new worktree in this project",
    group: "session",
  },
  {
    verb: "stop",
    keys: ["k"],
    shift: true,
    hints: { worktrees: "⇧K stop all", sessions: "⇧K stop" },
    help: "stop it, or every live session in [2] (press twice)",
    group: "session",
  },
  { verb: "stop", keys: ["x"], shift: false, hints: {} },
  {
    verb: "remove",
    keys: ["d"],
    shift: true,
    hints: { worktrees: "⇧D remove worktree", sessions: "⇧D remove" },
    help: "remove it, or the worktree from [2] (press twice)",
    group: "session",
  },
  {
    verb: "review",
    keys: ["v"],
    shift: false,
    hints: { worktrees: "v review", sessions: "v review", detail: "v review" },
    help: "review the change in this terminal",
    group: "session",
  },
  {
    verb: "rename",
    keys: ["e"],
    shift: false,
    hints: { sessions: "e rename", detail: "e rename" },
    help: "label the session; empty clears it",
    group: "session",
  },
  {
    verb: "openWeb",
    keys: ["o"],
    shift: false,
    hints: { sessions: "o web", detail: "o web" },
    help: "open the session in the browser",
    group: "session",
  },
  {
    verb: "refresh",
    keys: ["r"],
    shift: true,
    hints: { projects: "⇧R refresh", worktrees: "⇧R refresh", detail: "⇧R refresh" },
    help: "read everything from the server again",
    group: "dashboard",
  },
  {
    verb: "nextScreenMode",
    keys: ["+"],
    shift: "any",
    hints: {},
    help: "screen mode: normal, half, full",
    group: "dashboard",
  },
  {
    verb: "prevScreenMode",
    keys: ["_"],
    shift: "any",
    hints: {},
    help: "screen mode, the other way",
    group: "dashboard",
  },
  {
    verb: "help",
    keys: ["?"],
    shift: "any",
    hints: {},
    help: "this list",
    group: "dashboard",
    footer: "? keys",
  },
  {
    verb: "quit",
    keys: ["q"],
    shift: false,
    hints: { projects: "q quit", worktrees: "q quit", sessions: "q quit", detail: "q quit" },
    help: "quit; sessions keep running",
    group: "dashboard",
  },
];

/**
 * The key name to look up. A terminal speaking the kitty protocol reports `?` as shift+`/` and `+`
 * as shift+`=`, with the typed character in the sequence; a legacy terminal names the character
 * itself. Both answer to the character, so `/` with shift held is `?` and never the filter.
 */
const SYMBOL_STROKES: ReadonlySet<string> = new Set(["?", "+", "_"]);

export const strokeName = (key: { readonly name?: string; readonly sequence?: string }): string => {
  const sequence = key.sequence ?? "";
  return SYMBOL_STROKES.has(sequence) ? sequence : (key.name ?? "");
};

/** The verb a keystroke means in the base layer; null = the dashboard ignores it. */
export const verbForKey = (name: string, shift: boolean): DashboardVerb | null =>
  KEY_BINDINGS.find(
    (binding) =>
      binding.keys.includes(name) && (binding.shift === "any" || binding.shift === shift),
  )?.verb ?? null;

/**
 * While a game has the keyboard (the `mend snake` overlay, or a starting session's snake in the
 * session pane), the dashboard verbs it keeps from the dashboard: every one. The game's own keys
 * (arrows, h j k l, space, p, enter, esc, q) are read before this; any other bound key would act
 * on a list, a pane or a session behind the game, so none does until esc or q hands it back. The
 * numbered-pane jumps, tab, `?`, `/` and the screen modes are dashboard verbs like any other.
 */
export const gameSwallows = (verb: DashboardVerb | null): boolean => verb !== null;

/** The footer's hints for one column, most essential first. */
export const verbHints = (focus: Column): ReadonlyArray<string> =>
  KEY_BINDINGS.flatMap((binding) => {
    const hint = binding.hints[focus];
    return hint === undefined ? [] : [hint];
  });

/** The footer's last words, kept whatever drops: the keymap's `footer` hints, `? keys`. */
export const FOOTER_TAIL: ReadonlyArray<string> = KEY_BINDINGS.flatMap((binding) =>
  binding.footer === undefined ? [] : [binding.footer],
);

/** The footer line: this pane's hints that fit, then the keymap's footer hints always. */
export const footerHints = (focus: Column, width: number): string => {
  const tail = FOOTER_TAIL.map((hint) => ` · ${hint}`).join("");
  return `${fitHints(verbHints(focus), Math.max(1, width - tail.length))}${tail}`;
};

const KEY_LABEL: Readonly<Record<string, string>> = {
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  return: "enter",
  tab: "tab",
  backtab: "⇧tab",
  escape: "esc",
  backspace: "⌫",
  pageup: "PgUp",
  pagedown: "PgDn",
};

/** How `?` writes one key: `↑`, `enter`, `⇧K`. */
const keyLabel = (key: string, shift: boolean | "any"): string => {
  const base = KEY_LABEL[key] ?? key;
  return shift === true ? `⇧${base.length === 1 ? base.toUpperCase() : base}` : base;
};

export interface HelpRow {
  readonly verb: DashboardVerb;
  /** Every key that reaches the verb, `↑ k`. */
  readonly keys: string;
  readonly help: string;
  /** Whether the footer names it in the focused pane: `?` draws those brighter. */
  readonly here: boolean;
}

export interface HelpSection {
  readonly title: string;
  readonly rows: ReadonlyArray<HelpRow>;
}

/**
 * The `?` overlay, read off the keymap: one row per verb with every key that reaches it, by group
 * and in the keymap's own order. `here` marks the verbs this pane's footer names, which the
 * overlay draws brighter. `linefeed` is the same key as enter on some terminals and is not listed
 * twice.
 */
export const helpSections = (focus: Column): ReadonlyArray<HelpSection> => {
  const rows = new Map<
    DashboardVerb,
    { keys: Array<string>; help: string; group: KeyGroup | null }
  >();
  for (const binding of KEY_BINDINGS) {
    const entry = rows.get(binding.verb) ?? { keys: [], help: "", group: null };
    for (const key of binding.keys) {
      if (key === "linefeed") continue;
      const label = keyLabel(key, binding.shift);
      if (!entry.keys.includes(label)) entry.keys.push(label);
    }
    if (entry.help === "" && binding.help !== undefined) entry.help = binding.help;
    if (entry.group === null && binding.group !== undefined) entry.group = binding.group;
    rows.set(binding.verb, entry);
  }
  const all = [...rows].map(([verb, entry]) => ({
    verb,
    keys: entry.keys.join(" "),
    help: entry.help,
    group: entry.group ?? "dashboard",
    here: KEY_BINDINGS.some(
      (binding) => binding.verb === verb && binding.hints[focus] !== undefined,
    ),
  }));
  const groups: ReadonlyArray<KeyGroup> = ["navigate", "session", "dashboard"];
  return groups.flatMap((group) => {
    const ordered = all.filter((row) => row.group === group);
    return ordered.length === 0
      ? []
      : [{ title: KEY_GROUP_TITLE[group], rows: ordered.map(({ group: _group, ...row }) => row) }];
  });
};
