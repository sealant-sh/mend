import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Auth } from "@mend/auth";
import type { OrganizationMembership, RetainedProject, SignIn } from "@mend/db";
import {
  MemberNotFoundError,
  ProjectNameTakenError,
  ScratchProjectExistsError,
  SessionListsRepo,
  SessionLifecycleRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationProtocolStateRepo,
  FolderNotFoundError,
  FoldersRepo,
  type ImportedConversation,
  type ImportedConversationFile,
  ImportedConversationsRepo,
  InstanceRolesRepo,
  OrganizationInvitationsRepo,
  OrganizationMembersRepo,
  OrganizationsRepo,
  ProjectNotFoundError,
  ProjectsRepo,
  ProjectSettingsRepo,
  ReferenceNotFoundError,
  ReferencesRepo,
  ServicesRepo,
  SessionChangeNotFoundError,
  SessionNotFoundError,
  type SessionPage,
  SessionPagesRepo,
  SessionProcessesRepo,
  SessionsRepo,
  pageRefOf,
  SkillNotFoundError,
  SkillsRepo,
  WorktreeChangesRepo,
  WorktreeNotFoundError,
  WorktreesRepo,
} from "@mend/db";
import {
  type LaterRepositories,
  memoryCheckouts,
  type MemoryPlace,
  projectRepositoriesTest,
  repositoriesOf,
} from "@mend/db/testing";
import { defaultWorkspaceImage } from "@mend/domain";
import {
  AgentRequestId,
  AgentTurnId,
  ChangeId,
  FolderId,
  OrganizationId,
  PageId,
  ProjectId,
  ReferenceId,
  SealantWorkspaceId,
  ServiceId,
  SessionId,
  SessionProcessId,
  Sha,
  SkillId,
  WorktreeId,
} from "@mend/domain";
import { ConversationTurn, turnSteerSender } from "@mend/domain/workbench";
import {
  AgentRequest,
  AgentTurn,
  importedTurnProcessIdOf,
  Change,
  Folder,
  Organization,
  OrganizationMember,
  Project,
  Reference,
  Service,
  Session,
  SessionProcess,
  Skill,
  SkillWithFiles,
  Worktree,
  type OrganizationRole,
  type ProjectVisibility,
  type Viewer,
} from "@mend/domain/workbench";
import { Effect, Layer, Option } from "effect";
import type * as Context from "effect/Context";

/**
 * A two-organization world for route authorization tests (docs/adr/0003):
 *
 * - organization A: alice (owner, and the instance operator), carol (member)
 * - organization B: bob (owner)
 * - dave belongs to no organization
 *
 * Projects: `shared-a` (A, shared, alice), `private-alice` (A), `private-carol` (A) and
 * `shared-b` (B, shared, bob). Each project has a worktree, a change, a session owned by its
 * creator, a shell process, a Service, a turn, an agent request and a project skill; `shared-a`
 * also has a session owned by carol.
 *
 * Every service is a recording mock: a call to anything outside the reads authorization itself
 * needs lands in `calls`, so a refused request can be checked for zero effects.
 */

export type HarnessUser = "alice" | "carol" | "bob" | "dave" | "erin";
export type HarnessProject = "shared-a" | "private-alice" | "private-carol" | "shared-b";

export const USERS: Readonly<
  Record<
    HarnessUser,
    ReadonlyArray<{
      readonly organization: "A" | "B";
      readonly role: OrganizationRole;
    }>
  >
> = {
  alice: [{ organization: "A", role: "owner" }],
  carol: [{ organization: "A", role: "member" }],
  bob: [{ organization: "B", role: "owner" }],
  dave: [],
  erin: [
    { organization: "A", role: "owner" },
    { organization: "B", role: "member" },
  ],
};

const isHarnessUser = (id: string): id is HarnessUser => id in USERS;

export const OPERATORS: ReadonlySet<HarnessUser> = new Set(["alice"]);

const PHONE_SUFFIX = "-phone";
/** The bearer of `user`'s one paired phone: it authenticates as `device:<bearer>`. */
export const phoneBearerOf = (user: HarnessUser) => `${user}${PHONE_SUFFIX}`;

const KEY_SUFFIX = "-key";
/** The bearer of `user`'s one access key: it authenticates as `key:<bearer>`. */
export const accessKeyBearerOf = (user: HarnessUser) => `${user}${KEY_SUFFIX}`;
const SIGN_IN_MARK = "~";
/**
 * Another sign-in of `user`, as a second browser holds one: it authenticates as
 * `session:<bearer>`, apart from the account's own `session:<user>`.
 */
export const otherSignInOf = (user: HarnessUser, browser = "2") =>
  `${user}${SIGN_IN_MARK}${browser}`;
const credentialOf = (token: string) =>
  token.endsWith(PHONE_SUFFIX)
    ? {
        account: token.slice(0, -PHONE_SUFFIX.length),
        credential: `device:${token}` as const,
      }
    : token.endsWith(KEY_SUFFIX)
      ? {
          account: token.slice(0, -KEY_SUFFIX.length),
          credential: `key:${token}` as const,
        }
      : { account: token.split(SIGN_IN_MARK)[0] ?? token, credential: `session:${token}` as const };

const PROJECTS: Readonly<
  Record<
    HarnessProject,
    {
      readonly organization: "A" | "B";
      readonly visibility: ProjectVisibility;
      readonly creator: HarnessUser;
    }
  >
> = {
  "shared-a": { organization: "A", visibility: "shared", creator: "alice" },
  "private-alice": {
    organization: "A",
    visibility: "private",
    creator: "alice",
  },
  "private-carol": {
    organization: "A",
    visibility: "private",
    creator: "carol",
  },
  "shared-b": { organization: "B", visibility: "shared", creator: "bob" },
};

/** Ids of one project's fixtures; every id is derived from the project key. */
export const ids = (project: HarnessProject) => ({
  project: ProjectId.make(`project-${project}`),
  worktree: WorktreeId.make(`worktree-${project}`),
  change: ChangeId.make(`change-${project}`),
  session: SessionId.make(`session-${project}`),
  process: SessionProcessId.make(`process-${project}`),
  service: ServiceId.make(`service-${project}`),
  turn: AgentTurnId.make(`turn-${project}`),
  request: AgentRequestId.make(`request-${project}`),
  skill: SkillId.make(`skill-${project}`),
  page: PageId.make(`page-${project}`),
});

/** Carol's own session inside alice's shared project, alone in its own worktree. */
export const CAROL_SESSION_IN_SHARED_A = SessionId.make("session-shared-a-carol");
export const CAROL_WORKTREE_IN_SHARED_A = WorktreeId.make("worktree-shared-a-carol");
/** A live shell in Carol's own session in shared-a. */
export const CAROL_SHELL_IN_SHARED_A = SessionProcessId.make("process-shared-a-carol-shell");
/** A pre-organizations session with no owner in `shared-a`; nobody steers it. */
export const NULL_OWNER_SESSION = SessionId.make("session-shared-a-null-owner");
/** An agent-protocol process and a UDP Service on alice's session in `shared-a`. */
export const PROTOCOL_PROCESS = SessionProcessId.make("process-shared-a-protocol");
export const UDP_SERVICE = ServiceId.make("service-shared-a-udp");
export const CAROL_USER_SKILL = SkillId.make("skill-user-carol");
/** One folder in each organization. */
export const FOLDER_A = FolderId.make("folder-org-A");
export const FOLDER_B = FolderId.make("folder-org-B");
/** One reference repository in each organization. */
export const REFERENCE_A = ReferenceId.make("reference-org-A");
export const REFERENCE_B = ReferenceId.make("reference-org-B");

export const organizationIdOf = (key: "A" | "B") => OrganizationId.make(`org-${key}`);

const NOW = new Date("2026-09-17T10:00:00.000Z");

/** The reads authorization performs; everything else a handler calls is an effect. */
export const AUTHORIZATION_READS: ReadonlySet<string> = new Set([
  "organizations.activeMembership",
  "organizations.membershipIn",
  "organizations.memberships",
  "organizations.roleOf",
  "instanceRoles.isOperator",
  "projects.byId",
  // Whether a project missing from the lists was removed decides how a change asked of it is refused.
  "projects.removedById",
  // Whether a purged project's id answers "already purged" depends on who could have purged it.
  "audit.latest",
  "projects.listForOrganization",
  "sessions.byId",
  // Whether the per-person columns are read: from memory, before the access check.
  "engine.personLayoutPossible",
  // The session budgets count before anything is created; a count is a read, not an effect.
  "sessions.countUnsettledForOrganization",
  "sessions.listUnsettledForOwner",
  // Worktree removal by a non-manager needs every member session's owner: the conversations in
  // it, and the sessions holding it as a repository beside their own (docs/adr/0011).
  "sessions.listForWorktree",
  "sessionRepositories.listForWorktree",
  // ...and those of projects linking it (`removal_fence_sessions_in`).
  "removalFences.sessionsIn",
  // A worktree removal the caller may not make names the change's owner (decision Q4).
  "users.byId",
  // Who owns a change decides who may land it or remove its worktree.
  "worktrees.changeOwnerOf",
  "worktrees.checkoutsOf",
  "worktrees.byId",
  "changes.byId",
  // Which change a worktree of several repositories answers by, and an embed grant's reach.
  "changes.acrossWorktree",
  // A landing's change decides who may see it, so a refresh reads the landing first.
  "landings.byId",
  "processes.byId",
  // The terminal route picks a session's current agent process before it attaches.
  "processes.listForSession",
  "services.byId",
  "conversation.byTurnId",
  "conversation.byRequestId",
  "pages.byId",
  "pages.refById",
  // A skill's scope decides whose access applies, so it is read first.
  "skills.byId",
  // A reference's organization decides whether an owner may manage or select it.
  "references.byId",
  "references.byIdsInOrganization",
  // A folder's organization decides whether the caller may read, change or select it.
  "folders.byId",
]);

/**
 * Wrap a mock so every method call is recorded under `name.method`, except the authorization
 * reads. Methods the implementation leaves out are recorded too, then die: a refused request
 * that reaches one still shows up as an effect.
 */
export const recording = <I, S extends object>(
  key: Context.Key<I, S>,
  name: string,
  implementation: Layer.PartialEffectful<S>,
  calls: Array<string>,
): Layer.Layer<I> => {
  const base = Effect.runSync(
    Effect.gen(function* () {
      return yield* key;
    }).pipe(Effect.provide(Layer.mock(key, implementation))),
  );
  // Layer.mock's proxy answers every property; its target holds only what was implemented.
  const implemented = new Set(Reflect.ownKeys(base));
  const proxied = new Proxy(base, {
    get(target, property, receiver) {
      if (typeof property !== "string") return Reflect.get(target, property, receiver);
      const label = `${name}.${property}`;
      if (!implemented.has(property)) {
        return () => {
          calls.push(label);
          return Effect.die(new Error(`the harness does not implement ${label}`));
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        if (!AUTHORIZATION_READS.has(label)) calls.push(label);
        return value.apply(target, args);
      };
    },
  });
  return Layer.succeed(key, proxied);
};

export interface TenancyWorld {
  readonly root: string;
  readonly calls: Array<string>;
  readonly projects: ReadonlyMap<ProjectId, Project>;
  readonly retainedProjects: Map<ProjectId, RetainedProject>;
  readonly purgeProject: (id: ProjectId) => void;
  readonly memberIn: (organizationId: OrganizationId, userId: string) => Viewer | null;
  readonly sessions: ReadonlyMap<SessionId, Session>;
  readonly worktrees: ReadonlyMap<WorktreeId, Worktree>;
  readonly changes: ReadonlyMap<ChangeId, Change>;
  readonly processes: ReadonlyMap<SessionProcessId, SessionProcess>;
  readonly services: ReadonlyMap<ServiceId, Service>;
  readonly skills: ReadonlyMap<SkillId, SkillWithFiles>;
  /** Every session's turns: a test may add one (a turn automatic landing decided about). */
  readonly turns: Map<AgentTurnId, AgentTurn>;
  /** The session's first agent started over its imported conversation, as a launch marks it. */
  readonly deliverImported: (sessionId: SessionId) => void;
  /** Flip a project's visibility, as an owner's `PUT /projects/:id/visibility` would. */
  readonly setVisibility: (project: HarnessProject, visibility: ProjectVisibility) => void;
  readonly addWorktree: (worktree: Worktree) => void;
  readonly addChange: (change: Change) => void;
  /** A session written into the world, or one a test changed: as a create or an update lands. */
  readonly addSession: (session: Session) => void;
  readonly addProject: (project: Project) => void;
  /** Repositories nested in a worktree, as migration 0166 keeps them past their session. */
  readonly nestedRepositories: Map<
    WorktreeId,
    ReadonlyArray<{ readonly path: string; readonly branch: string }>
  >;
  /** Tokens: each user's bearer is their name. */
  readonly authLayer: Layer.Layer<Auth>;
  /** The authorization reads over the world, recorded like everything else. */
  readonly accessLayers: Layer.Layer<
    | OrganizationsRepo
    | OrganizationMembersRepo
    | OrganizationInvitationsRepo
    | InstanceRolesRepo
    | ProjectsRepo
    | ProjectRepositories
    | ProjectSettingsRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | WorktreesRepo
    | WorktreeChangesRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ConversationTurnsRepo
    | ConversationItemsRepo
    | ConversationRequestsRepo
    | ConversationTerminalTurnsRepo
    | ConversationProtocolStateRepo
    | SkillsRepo
    | ReferencesRepo
    | FoldersRepo
    | SessionPagesRepo
    | ImportedConversationsRepo
  >;
  readonly pages: Map<PageId, SessionPage>;
  readonly dispose: () => Promise<void>;
}

const found = <K, V, E>(map: ReadonlyMap<K, V>, key: K, missing: () => E) => {
  const value = map.get(key);
  return value === undefined ? Effect.fail(missing()) : Effect.succeed(value);
};

/** A project with only its tenancy facts and store path chosen; everything else is inert. */
export const makeProject = (facts: {
  readonly id: ProjectId;
  readonly organizationId: OrganizationId;
  readonly visibility: "private" | "shared";
  readonly createdByUserId: string | null;
  readonly storePath: string;
}): Project =>
  new Project({
    ...facts,
    name: String(facts.id),
    originUrl: null,
    defaultBranch: "main",
    adoptedSha: Sha.make("0123456789abcdef"),
    autoTour: "off",
    autoSuggest: "off",
    autoName: "off",
    autoLand: "inherit",
    backgroundSessions: "off",
    gitAuthMode: "mend-key",
    workspaceImage: defaultWorkspaceImage,
    applyDotfiles: false,
    defaultShellProfile: true,
    inheritUserSkills: false,
    hotSessions: 0,
    installCommand: null,
    installEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  });

export const makeSession = (
  id: SessionId,
  project: ProjectId,
  worktree: WorktreeId,
  ownerUserId: string | null,
): Session =>
  new Session({
    id,
    projectId: project,
    worktreeId: worktree,
    harness: "codex",
    providerSessionId: null,
    label: "Tenancy harness",
    worktree: String(worktree),
    branch: `mend/${String(worktree)}`,
    baseSha: Sha.make("0123456789abcdef"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: SealantWorkspaceId.make(`workspace-${String(id)}`),
    sealantSessionId: `platform-${String(id)}`,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId,
    hasTranscript: true,
    status: "completed",
    summary: null,
    lastSeenSequence: 0n,
    recordHistoryComplete: true,
    startedAt: NOW,
    settledAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });

export const createTenancyWorld = async (
  /** Sessions a test adds to the world, such as a teammate's in someone else's worktree. */
  extraSessions: ReadonlyArray<Session> = [],
  /** Processes a test adds, such as the terminal agent of one of those sessions. */
  extraProcesses: ReadonlyArray<SessionProcess> = [],
  /** What the world's projects and sessions answer beyond its own reads, such as a removal. */
  implement: {
    readonly projects?: Layer.PartialEffectful<ProjectsRepo["Service"]>;
    /** A project's repositories, for one with several: each project here has one of its own. */
    readonly projectRepositories?: Partial<ProjectRepositories["Service"]>;
    /** The repositories a project has after its first, and the rows checked out of them. */
    readonly laterRepositories?: LaterRepositories;
    readonly worktreePlaces?: Map<string, MemoryPlace>;
    readonly projectSettings?: Layer.PartialEffectful<ProjectSettingsRepo["Service"]>;
    readonly sessions?: Layer.PartialEffectful<SessionsRepo["Service"]>;
    readonly sessionLists?: Layer.PartialEffectful<SessionListsRepo["Service"]>;
    readonly sessionLifecycle?: Layer.PartialEffectful<SessionLifecycleRepo["Service"]>;
    readonly sessionLaunchRecords?: Layer.PartialEffectful<SessionLaunchRecordsRepo["Service"]>;
    readonly sessionCaptureDrains?: Layer.PartialEffectful<SessionCaptureDrainsRepo["Service"]>;
    readonly sessionCaptureObservations?: Layer.PartialEffectful<
      SessionCaptureObservationsRepo["Service"]
    >;
    readonly sessionExecutorEvidence?: Layer.PartialEffectful<
      SessionExecutorEvidenceRepo["Service"]
    >;
    readonly sessionExecutors?: Layer.PartialEffectful<SessionExecutorsRepo["Service"]>;
    /** Runs as a handoff's stored snapshot is looked up, before the read: for races. */
    readonly beforeHandoffLookup?: Effect.Effect<void>;
    /** Credentials that no longer stand: a sign-in named here is signed out, as Better Auth's is. */
    readonly revokedCredentials?: ReadonlySet<string>;
  } = {},
  profiles: Partial<Record<HarnessUser, { readonly name: string; readonly email: string }>> = {},
): Promise<TenancyWorld> => {
  const root = await mkdtemp(join(tmpdir(), "mend-tenancy-harness-"));
  const calls: Array<string> = [];

  const organizations = new Map<"A" | "B", Organization>(
    (["A", "B"] as const).map((key) => [
      key,
      new Organization({
        id: organizationIdOf(key),
        name: `Organization ${key}`,
        createdByUserId: null,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ]),
  );

  const projects = new Map<ProjectId, Project>();
  const retainedProjects = new Map<ProjectId, RetainedProject>();
  const worktrees = new Map<WorktreeId, Worktree>();
  const nestedRepositories: TenancyWorld["nestedRepositories"] = new Map();
  const changes = new Map<ChangeId, Change>();
  const sessions = new Map<SessionId, Session>();
  const processes = new Map<SessionProcessId, SessionProcess>();
  const services = new Map<ServiceId, Service>();
  const turns = new Map<AgentTurnId, AgentTurn>();
  const requests = new Map<AgentRequestId, AgentRequest>();
  const skills = new Map<SkillId, SkillWithFiles>();
  const pages = new Map<PageId, SessionPage>();
  const imported = new Map<
    SessionId,
    {
      readonly row: ImportedConversation;
      readonly bytes: ReadonlyArray<ImportedConversationFile>;
    }
  >();

  for (const [key, facts] of Object.entries(PROJECTS)) {
    if (!(key in PROJECTS)) continue;
    const projectKey =
      key === "shared-a" || key === "private-alice" || key === "private-carol" || key === "shared-b"
        ? key
        : null;
    if (projectKey === null) continue;
    const own = ids(projectKey);
    const organization = organizations.get(facts.organization);
    if (organization === undefined) throw new Error("harness organization missing");
    projects.set(
      own.project,
      new Project({
        ...makeProject({
          id: own.project,
          organizationId: organization.id,
          visibility: facts.visibility,
          createdByUserId: facts.creator,
          storePath: join(root, projectKey, "repo.git"),
        }),
        name: projectKey,
        originUrl: `https://example.invalid/${projectKey}.git`,
      }),
    );
    worktrees.set(
      own.worktree,
      new Worktree({
        id: own.worktree,
        projectId: own.project,
        name: projectKey,
        directory: projectKey,
        branch: `mend/${projectKey}`,
        baseSha: Sha.make("0123456789abcdef"),
        baseRef: "main",
        handoff: null,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    changes.set(
      own.change,
      new Change({
        id: own.change,
        projectId: own.project,
        worktreeId: own.worktree,
        sessionId: own.session,
        branch: `mend/${projectKey}`,
        baseSha: Sha.make("0123456789abcdef"),
        headSha: null,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    sessions.set(own.session, makeSession(own.session, own.project, own.worktree, facts.creator));
    processes.set(
      own.process,
      new SessionProcess({
        id: own.process,
        sessionId: own.session,
        sealantWorkspaceId: SealantWorkspaceId.make(`workspace-${projectKey}`),
        sealantSessionId: `platform-process-${projectKey}`,
        sealantRunId: null,
        launchCorrelationId: null,
        serviceId: null,
        attemptOrdinal: null,
        kind: "shell",
        harness: null,
        providerSessionId: null,
        protocolOptions: null,
        label: "shell",
        argv: ["sh"],
        status: "stopped",
        exitCode: 0,
        workspacePort: null,
        protocol: "tcp",
        hostPort: null,
        createdAt: NOW,
        exitedAt: NOW,
        updatedAt: NOW,
      }),
    );
    services.set(
      own.service,
      new Service({
        id: own.service,
        sessionId: own.session,
        name: "web",
        declarationSource: "explicit-run",
        workspacePort: 3000,
        transport: "tcp",
        browserScheme: "http",
        bindAddresses: ["127.0.0.1"],
        preferredHostPort: null,
        currentAttemptId: null,
        currentForwardId: null,
        attemptHistoryComplete: true,
        forwardHistoryComplete: true,
        observationHistoryComplete: true,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    pages.set(own.page, {
      id: own.page,
      sessionId: own.session,
      callKey: `call-${projectKey}`,
      accountId: facts.creator,
      title: `Page of ${projectKey}`,
      height: 320,
      html: `<!doctype html><html><head></head><body><p>${projectKey}</p></body></html>`,
      sha256: "0".repeat(64),
      bytes: 0,
      publishedAt: NOW,
    });
    turns.set(
      own.turn,
      new AgentTurn({
        id: own.turn,
        sessionId: own.session,
        processId: own.process,
        ordinal: 1,
        author: facts.creator,
        input: "Continue",
        status: "running",
        providerTurnId: "provider-turn",
        error: null,
        usage: null,
        createdAt: NOW,
        startedAt: NOW,
        endedAt: null,
      }),
    );
    requests.set(
      own.request,
      new AgentRequest({
        id: own.request,
        sessionId: own.session,
        processId: own.process,
        turnId: own.turn,
        kind: "command-approval",
        providerRequestId: "provider-request",
        providerItemId: null,
        title: "Run tests",
        detail: null,
        questions: null,
        status: "pending",
        decision: null,
        decidedBy: null,
        answers: null,
        createdAt: NOW,
        decidedAt: null,
      }),
    );
    skills.set(
      own.skill,
      new SkillWithFiles({
        skill: new Skill({
          id: own.skill,
          scope: "project",
          ownerUserId: null,
          projectId: own.project,
          name: `skill-${projectKey}`,
          description: "Harness skill",
          fileCount: 1,
          bytes: 1,
          revision: 1,
          createdAt: NOW,
          updatedAt: NOW,
        }),
        files: [],
      }),
    );
  }
  const sharedA = ids("shared-a");
  const sharedAWorktree = worktrees.get(sharedA.worktree);
  if (sharedAWorktree !== undefined) {
    worktrees.set(
      CAROL_WORKTREE_IN_SHARED_A,
      new Worktree({
        ...sharedAWorktree,
        id: CAROL_WORKTREE_IN_SHARED_A,
        name: "carol",
      }),
    );
  }
  sessions.set(
    CAROL_SESSION_IN_SHARED_A,
    makeSession(CAROL_SESSION_IN_SHARED_A, sharedA.project, CAROL_WORKTREE_IN_SHARED_A, "carol"),
  );
  sessions.set(
    NULL_OWNER_SESSION,
    makeSession(NULL_OWNER_SESSION, sharedA.project, sharedA.worktree, null),
  );
  for (const extra of extraSessions) sessions.set(extra.id, extra);
  // The change's owner, as migration 0166's insert trigger stores it: the first session's owner.
  const inserted = [...sessions.values()].toSorted(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
  for (const worktree of worktrees.values()) {
    const first = inserted.find((session) => session.worktreeId === worktree.id);
    if (first !== undefined) {
      worktrees.set(
        worktree.id,
        new Worktree({
          ...worktree,
          changeOwnerUserId: first.ownerUserId,
          changeOwnerProven: first.ownerUserId !== null,
        }),
      );
    }
  }
  const aliceProcess = processes.get(sharedA.process);
  if (aliceProcess !== undefined) {
    processes.set(
      PROTOCOL_PROCESS,
      new SessionProcess({
        ...aliceProcess,
        id: PROTOCOL_PROCESS,
        kind: "agent-protocol",
        harness: "codex",
        label: "codex",
        argv: ["codex", "app-server"],
      }),
    );
    // Its newest agent is a conversation, so the session records that mode (SLNT-1235).
    const aliceSession = sessions.get(sharedA.session);
    if (aliceSession !== undefined)
      sessions.set(sharedA.session, new Session({ ...aliceSession, mode: "conversation" }));
  }
  if (aliceProcess !== undefined) {
    processes.set(
      CAROL_SHELL_IN_SHARED_A,
      new SessionProcess({
        ...aliceProcess,
        id: CAROL_SHELL_IN_SHARED_A,
        sessionId: CAROL_SESSION_IN_SHARED_A,
        sealantSessionId: "platform-process-shared-a-carol-shell",
        status: "running",
        exitCode: null,
        exitedAt: null,
      }),
    );
  }
  // Explicit fixture rows override the generated shell/protocol rows as well as ordinary rows.
  for (const extra of extraProcesses) processes.set(extra.id, extra);
  const aliceService = services.get(sharedA.service);
  if (aliceService !== undefined) {
    services.set(UDP_SERVICE, new Service({ ...aliceService, id: UDP_SERVICE, transport: "udp" }));
  }
  skills.set(
    CAROL_USER_SKILL,
    new SkillWithFiles({
      skill: new Skill({
        id: CAROL_USER_SKILL,
        scope: "user",
        ownerUserId: "carol",
        projectId: null,
        name: "carol-skill",
        description: "Carol's own",
        fileCount: 1,
        bytes: 1,
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      }),
      files: [],
    }),
  );

  const references = new Map<ReferenceId, Reference>(
    (["A", "B"] as const).map((key) => {
      const id = key === "A" ? REFERENCE_A : REFERENCE_B;
      return [
        id,
        new Reference({
          id,
          name: `effect-${key}`,
          organizationId: organizationIdOf(key),
          createdByUserId: null,
          originUrl: "https://example.invalid/effect.git",
          path: join(root, "_organizations", key, "references", id),
          pinnedRef: null,
          headSha: null,
          refreshedAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ];
    }),
  );

  const folderRows = new Map<FolderId, Folder>(
    (["A", "B"] as const).map((key) => {
      const id = key === "A" ? FOLDER_A : FOLDER_B;
      return [
        id,
        new Folder({
          id,
          organizationId: organizationIdOf(key),
          name: `docs-${key.toLowerCase()}`,
          path: join(root, "_organizations", key, "folders", id),
          createdByUserId: null,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ];
    }),
  );

  const authLayer = Layer.succeed(Auth, {
    handler: () => Effect.succeed(new Response(null, { status: 404 })),
    issuePasswordReset: () => Effect.die("unused"),
    getSession: (headers: Headers) => {
      // A bearer first; else the sign-in cookie, as Better Auth reads one (`mend-test-session`),
      // so a test can hold a cookie that would succeed alone.
      const bearer = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const cookie = /(?:^|;\s*)mend-test-session=([^;]+)/.exec(headers.get("cookie") ?? "")?.[1];
      const token = isHarnessUser(credentialOf(bearer).account) ? bearer : (cookie ?? bearer);
      const { account, credential } = credentialOf(token);
      return Effect.succeed(
        isHarnessUser(account) && implement.revokedCredentials?.has(credential) !== true
          ? Option.some({
              user: {
                id: account,
                email: `${account}@example.invalid`,
                name: account,
                ...profiles[account],
              },
              expiresAt: new Date("2026-09-18T10:00:00.000Z"),
              // One sign-in per account, so a test can strike it (`session:<account>`), and
              // another a test asks for (`otherSignInOf`).
              credential,
              ...(credential.startsWith("device:") &&
              headers.get("x-mend-project-scope") === "account"
                ? { projectScope: "account" as const }
                : {}),
            })
          : Option.none(),
      );
    },
  });

  const lastChosen = new Map<string, OrganizationId>();
  const pins = new Map<string, OrganizationId>();
  const membershipsOf = (userId: string): ReadonlyArray<OrganizationMembership> => {
    if (!isHarnessUser(userId)) return [];
    const all = USERS[userId].flatMap(({ organization: key, role }) => {
      const organization = organizations.get(key);
      return organization === undefined ? [] : [{ organization, role, joinedAt: NOW }];
    });
    const chosen = lastChosen.get(userId);
    return [
      ...all.filter((membership) => membership.organization.id === chosen),
      ...all.filter((membership) => membership.organization.id !== chosen),
    ];
  };
  const membershipIn = (organizationId: OrganizationId, userId: string) =>
    membershipsOf(userId).find((membership) => membership.organization.id === organizationId) ??
    null;
  const activeMembership = (signIn: SignIn) => {
    const pinned = signIn.credential === null ? undefined : pins.get(signIn.credential);
    const held = pinned === undefined ? null : membershipIn(pinned, signIn.userId);
    if (held !== null) return held;
    const first = membershipsOf(signIn.userId)[0] ?? null;
    if (first !== null && signIn.credential !== null)
      pins.set(signIn.credential, first.organization.id);
    return first;
  };

  const annotationOf = (row: Session) => ({
    sessionId: row.id,
    changeId:
      [...changes.values()].find((change) => change.worktreeId === row.worktreeId)?.id ?? null,
    openComments: 0,
    totalComments: 0,
    pendingFollowUp: false,
    fileCount: 2,
    pullRequest: null,
    pullRequests: [],
  });
  const checkouts = memoryCheckouts({
    rows: worktrees,
    places: implement.worktreePlaces ?? new Map(),
    repositoriesOf: (projectId) => {
      const project = projects.get(projectId);
      return project === undefined ? [] : repositoriesOf(project, implement.laterRepositories);
    },
    onHandOver: (from, to) => {
      for (const session of sessions.values())
        if (session.worktreeId === from)
          sessions.set(session.id, new Session({ ...session, worktreeId: to.id }));
    },
  });
  const records = Layer.mergeAll(
    recording(OrganizationsRepo, "organizations", {}, calls),
    recording(OrganizationInvitationsRepo, "organizations", {}, calls),
    recording(
      OrganizationMembersRepo,
      "organizations",
      {
        memberships: (userId) => Effect.sync(() => membershipsOf(userId)),
        t3Destination: () => Effect.succeed(null),
        membershipIn: (organizationId, userId) =>
          Effect.sync(() => membershipIn(organizationId, userId)),
        activeMembership: (signIn) => Effect.sync(() => activeMembership(signIn)),
        roleOf: (organizationId, userId) =>
          Effect.sync(() => membershipIn(organizationId, userId)?.role ?? null),
        members: (organizationId) =>
          Effect.sync(() =>
            Object.keys(USERS).flatMap((userId) => {
              const membership = membershipIn(organizationId, userId);
              return membership === null
                ? []
                : [
                    new OrganizationMember({
                      organizationId,
                      userId,
                      name: userId,
                      email: `${userId}@example.invalid`,
                      role: membership.role,
                      joinedAt: NOW,
                    }),
                  ];
            }),
          ),
        memberCount: (organizationId) =>
          Effect.sync(
            () =>
              Object.keys(USERS).filter((userId) => membershipIn(organizationId, userId) !== null)
                .length,
          ),
        switchActive: (signIn, organizationId) =>
          Effect.gen(function* () {
            const membership = membershipIn(organizationId, signIn.userId);
            if (membership === null) {
              return yield* new MemberNotFoundError({
                organizationId,
                userId: signIn.userId,
              });
            }
            lastChosen.set(signIn.userId, organizationId);
            if (signIn.credential !== null) pins.set(signIn.credential, organizationId);
            return membership;
          }),
      },
      calls,
    ),
    recording(
      InstanceRolesRepo,
      "instanceRoles",
      {
        isOperator: (userId) => Effect.succeed(isHarnessUser(userId) && OPERATORS.has(userId)),
      },
      calls,
    ),
    recording(
      ProjectsRepo,
      "projects",
      {
        removedById: (id) => Effect.sync(() => retainedProjects.get(id) ?? null),
        removedForOrganization: (id) =>
          Effect.sync(() =>
            [...retainedProjects.values()].filter(({ project }) => project.organizationId === id),
          ),
        setName: (id, name) =>
          Effect.gen(function* () {
            const previous = projects.get(id);
            if (previous === undefined || retainedProjects.has(id))
              return yield* new ProjectNotFoundError({ projectId: id });
            if (
              [...projects.values()].some(
                (p) =>
                  p.id !== id &&
                  !retainedProjects.has(p.id) &&
                  p.organizationId === previous.organizationId &&
                  p.name === name,
              )
            )
              return yield* new ProjectNameTakenError({ name });
            const project = new Project({ ...previous, name });
            projects.set(id, project);
            return project;
          }),
        byName: (org, name) =>
          Effect.sync(
            () =>
              [...projects.values()].find(
                (p) => !retainedProjects.has(p.id) && p.organizationId === org && p.name === name,
              ) ?? null,
          ),
        byScratchOwner: (userId) =>
          Effect.sync(
            () =>
              [...projects.values()].find(
                (p) => !retainedProjects.has(p.id) && p.scratchOwnerUserId === userId,
              ) ?? null,
          ),
        publishInitialized: (input) =>
          Effect.gen(function* () {
            if (
              [...projects.values()].some(
                (p) =>
                  !retainedProjects.has(p.id) &&
                  p.organizationId === input.organizationId &&
                  p.name === input.name,
              )
            )
              return yield* new ProjectNameTakenError({ name: input.name });
            if (
              input.purpose === "scratch" &&
              [...projects.values()].some(
                (p) =>
                  !retainedProjects.has(p.id) && p.scratchOwnerUserId === input.createdByUserId,
              )
            )
              return yield* new ScratchProjectExistsError({
                userId: input.createdByUserId,
              });
            const { headSha, purpose, ...row } = input;
            const created = new Project({
              ...makeProject({ ...row, visibility: "private" }),
              ...row,
              adoptedSha: headSha,
              scratchOwnerUserId: purpose === "scratch" ? input.createdByUserId : null,
            });
            projects.set(created.id, created);
            return created;
          }),
        byId: (id) =>
          Effect.suspend(() =>
            retainedProjects.has(id)
              ? Effect.fail(new ProjectNotFoundError({ projectId: id }))
              : found(projects, id, () => new ProjectNotFoundError({ projectId: id })),
          ),
        forMember: (userId, id) =>
          Effect.sync(() =>
            [...projects.values()].flatMap((project) => {
              const member = membershipIn(project.organizationId, userId);
              if (
                member === null ||
                (id !== undefined && project.id !== id) ||
                retainedProjects.has(project.id)
              )
                return [];
              return [
                {
                  project,
                  viewer: { userId, organizationId: project.organizationId, role: member.role },
                  removed: null,
                },
              ];
            }),
          ),
        listForOrganization: (organizationId) =>
          Effect.succeed(
            [...projects.values()].filter(
              (project) =>
                !retainedProjects.has(project.id) && project.organizationId === organizationId,
            ),
          ),
        // A dotfiles change rewarms every project that keeps hot workspaces.
        listAll: () =>
          Effect.sync(() => [...projects.values()].filter((p) => !retainedProjects.has(p.id))),
        ...implement.projects,
      },
      calls,
    ),
    recording(ProjectSettingsRepo, "projectSettings", { ...implement.projectSettings }, calls),
    recording(
      SessionsRepo,
      "sessions",
      {
        byId: (id) => found(sessions, id, () => new SessionNotFoundError({ sessionId: id })),
        viewById: (id) => found(sessions, id, () => new SessionNotFoundError({ sessionId: id })),
        setSharedControl: (id, enabledByUserId) =>
          Effect.gen(function* () {
            const row = yield* found(
              sessions,
              id,
              () => new SessionNotFoundError({ sessionId: id }),
            );
            const updated = new Session({
              ...row,
              sharedControlEnabledByUserId: enabledByUserId,
              sharedControlEnabledAt: enabledByUserId === null ? null : NOW,
            });
            sessions.set(id, updated);
            return updated;
          }),
        ...implement.sessions,
      },
      calls,
    ),
    recording(
      SessionListsRepo,
      "sessions",
      {
        listForWorktree: (worktreeId) =>
          Effect.succeed([...sessions.values()].filter((row) => row.worktreeId === worktreeId)),
        listActive: () => Effect.succeed([...sessions.values()]),
        listActiveView: () => Effect.succeed([...sessions.values()]),
        listForProjectView: (projectId) =>
          Effect.succeed([...sessions.values()].filter((row) => row.projectId === projectId)),
        listForInbox: (projectIds) =>
          Effect.succeed(
            [...sessions.values()].filter((row) => projectIds.includes(row.projectId)),
          ),
        listUnsettled: () => Effect.succeed([...sessions.values()]),
        countUnsettledForOrganization: (organizationId) =>
          Effect.succeed(
            [...sessions.values()].filter(
              (row) => projects.get(row.projectId)?.organizationId === organizationId,
            ).length,
          ),
        listUnsettledForOwner: (userId) =>
          Effect.succeed([...sessions.values()].filter((row) => row.ownerUserId === userId)),
        ...implement.sessionLists,
      },
      calls,
    ),
    recording(
      SessionLifecycleRepo,
      "sessions",
      {
        touchTerminal: () => Effect.void,
        ...implement.sessionLifecycle,
      },
      calls,
    ),
    recording(
      SessionLaunchRecordsRepo,
      "sessions",
      {
        launchLogOf: () => Effect.succeed([]),
        ...implement.sessionLaunchRecords,
      },
      calls,
    ),
    recording(
      SessionCaptureDrainsRepo,
      "sessions",
      {
        ...implement.sessionCaptureDrains,
      },
      calls,
    ),
    recording(
      SessionCaptureObservationsRepo,
      "sessions",
      {
        ...implement.sessionCaptureObservations,
      },
      calls,
    ),
    recording(
      SessionExecutorEvidenceRepo,
      "sessions",
      {
        ...implement.sessionExecutorEvidence,
      },
      calls,
    ),
    recording(
      SessionExecutorsRepo,
      "sessions",
      {
        launchersOf: (workspaceIds) =>
          Effect.sync(() => {
            const launchers = new Map<string, string>();
            for (const row of sessions.values()) {
              const workspace = row.sealantWorkspaceId;
              if (
                workspace !== null &&
                row.ownerUserId !== null &&
                workspaceIds.includes(workspace) &&
                !launchers.has(workspace)
              ) {
                launchers.set(workspace, row.ownerUserId);
              }
            }
            return launchers;
          }),
        ...implement.sessionExecutors,
      },
      calls,
    ),
    recording(
      WorktreesRepo,
      "worktrees",
      {
        byId: (id) => found(worktrees, id, () => new WorktreeNotFoundError({ id })),
        listForProject: checkouts.listForProject,
        listEveryForProject: checkouts.listEveryForProject,
        listForRepository: checkouts.listForRepository,
        checkoutsOf: checkouts.checkoutsOf,
        handOver: checkouts.handOver,
        listByIds: (worktreeIds) =>
          Effect.succeed([...worktrees.values()].filter((row) => worktreeIds.includes(row.id))),
        handoffPacks: () =>
          Effect.succeed(
            [...worktrees.values()].flatMap((row) =>
              row.handoff === null ? [] : [row.handoff.deltaPack],
            ),
          ),
        byHandoffCheckpoint: (projectId, checkpoint) =>
          (implement.beforeHandoffLookup ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(
                () =>
                  [...worktrees.values()].find(
                    (row) => row.projectId === projectId && row.handoff?.checkpoint === checkpoint,
                  ) ?? null,
              ),
            ),
          ),
        changeOwnerOf: (id) => Effect.succeed(worktrees.get(id)?.changeOwnerUserId ?? null),
        nestedRepositories: (id) => Effect.succeed(nestedRepositories.get(id) ?? []),
        // A removal deletes the row; its sessions, change and chain cascade in the database.
        remove: (id) =>
          Effect.sync(() => {
            worktrees.delete(id);
          }),
      },
      calls,
    ),
    recording(
      WorktreeChangesRepo,
      "changes",
      {
        byId: (id) => found(changes, id, () => new SessionChangeNotFoundError({ id })),
        byWorktree: (worktreeId) =>
          Effect.succeed(
            [...changes.values()].find((change) => change.worktreeId === worktreeId) ?? null,
          ),
        acrossWorktree: (worktreeId) =>
          checkouts.checkoutsOf(worktreeId).pipe(
            Effect.orDie,
            Effect.map(({ rootId, checkouts: placed }) =>
              placed.flatMap(({ worktree, repository }) => {
                const change = [...changes.values()].find((row) => row.worktreeId === worktree.id);
                return change === undefined
                  ? []
                  : [
                      {
                        change,
                        repositoryId: repository.id,
                        name: rootId === null ? null : repository.name,
                        baseRef: worktree.baseRef,
                      },
                    ];
              }),
            ),
          ),
        // Each session's change facts; the world records no comments, follow-ups or landings.
        annotationsForProjects: (projectIds) =>
          Effect.sync(() =>
            [...sessions.values()]
              .filter((row) => projectIds.includes(row.projectId))
              .map(annotationOf),
          ),
        annotationsForSessions: (sessionIds) =>
          Effect.sync(() =>
            [...sessions.values()].filter((row) => sessionIds.includes(row.id)).map(annotationOf),
          ),
      },
      calls,
    ),
    recording(
      SessionProcessesRepo,
      "processes",
      {
        byId: (id) => Effect.succeed(processes.get(id) ?? null),
        // The terminal route reads a session's current agent before attaching.
        listForSession: (sessionId) =>
          Effect.succeed([...processes.values()].filter((row) => row.sessionId === sessionId)),
        listForSessions: (sessionIds) =>
          Effect.succeed(
            [...processes.values()].filter((row) => sessionIds.includes(row.sessionId)),
          ),
        // What `GET /api/sessions?retained=true` keeps a settled session listed for.
        listLive: () =>
          Effect.succeed([...processes.values()].filter((row) => row.exitedAt === null)),
      },
      calls,
    ),
    recording(
      ServicesRepo,
      "services",
      {
        byId: (id) => Effect.succeed(services.get(id) ?? null),
        listAll: () => Effect.succeed([...services.values()]),
        listForSession: (sessionId) =>
          Effect.succeed([...services.values()].filter((row) => row.sessionId === sessionId)),
        liveCountsForSessions: () => Effect.succeed(new Map()),
      },
      calls,
    ),
    recording(ConversationAdmissionsRepo, "conversation", {}, calls),
    recording(ConversationDispatchRepo, "conversation", {}, calls),
    recording(ConversationSteersRepo, "conversation", {}, calls),
    recording(ConversationTerminalTurnsRepo, "conversation", {}, calls),
    recording(ConversationProtocolStateRepo, "conversation", {}, calls),
    recording(
      ConversationTurnsRepo,
      "conversation",
      {
        byTurnId: (id) => Effect.succeed(turns.get(id) ?? null),
        listConversationTurns: (sessionId) =>
          Effect.sync(() =>
            [...turns.values()]
              .filter((turn) => turn.sessionId === sessionId)
              .map(
                (turn) =>
                  new ConversationTurn({
                    ...turn,
                    steerSender: turnSteerSender(turn),
                  }),
              ),
          ),
        listTurns: (sessionId) =>
          Effect.sync(() => [...turns.values()].filter((turn) => turn.sessionId === sessionId)),
      },
      calls,
    ),
    recording(
      ConversationItemsRepo,
      "conversation",
      {
        newestItems: () => Effect.succeed([]),
        inboxTurnFacts: () => Effect.succeed([]),
        firstMessages: (sessionIds) =>
          Effect.sync(() =>
            sessionIds.flatMap((sessionId) => {
              const [first] = [...turns.values()]
                .filter(
                  (turn) =>
                    turn.sessionId === sessionId &&
                    turn.origin === "request" &&
                    turn.withdrawnHistoryRevision === null,
                )
                .toSorted((a, b) => a.ordinal - b.ordinal);
              return first === undefined ? [] : [{ sessionId, input: first.input }];
            }),
          ),
        openingMessages: (sessionId, count) =>
          Effect.sync(() =>
            [...turns.values()]
              .filter(
                (turn) =>
                  turn.sessionId === sessionId &&
                  turn.origin === "request" &&
                  turn.withdrawnHistoryRevision === null,
              )
              .toSorted((a, b) => a.ordinal - b.ordinal)
              .slice(0, count)
              .map((turn) => turn.input),
          ),
      },
      calls,
    ),
    recording(
      ConversationRequestsRepo,
      "conversation",
      {
        byRequestId: (id) => Effect.succeed(requests.get(id) ?? null),
        oldestPendingRequests: (sessionIds) =>
          Effect.sync(() =>
            [...requests.values()].filter(
              (row) => row.status === "pending" && sessionIds.includes(row.sessionId),
            ),
          ),
      },
      calls,
    ),
    // Imported conversations as the database keeps them: one per session and per native key,
    // their turns landed as imported history beside the world's other turns.
    recording(
      ImportedConversationsRepo,
      "importedConversations",
      {
        sessionOf: (input) =>
          Effect.sync(
            () =>
              [...imported.values()].find(
                ({ row }) =>
                  row.ownerUserId === input.ownerUserId &&
                  row.projectId === input.projectId &&
                  row.harness === input.harness &&
                  row.nativeId === input.nativeId,
              )?.row.sessionId ?? null,
          ),
        bySession: (sessionId) => Effect.sync(() => imported.get(sessionId)?.row ?? null),
        undeliveredAmong: (sessionIds) =>
          Effect.sync(
            () =>
              new Map(
                sessionIds.flatMap((id) => {
                  const row = imported.get(id)?.row;
                  return row?.deliveredAt === null ? [[id, row.permissionMode] as const] : [];
                }),
              ),
          ),
        threadStatesAmong: (owner, sessionIds) =>
          Effect.sync(
            () =>
              new Map(
                sessionIds.flatMap((id) => {
                  const row = imported.get(id)?.row;
                  return row?.ownerUserId === owner &&
                    row.deliveredAt === null &&
                    row.threadState !== undefined
                    ? [[id, row.threadState] as const]
                    : [];
                }),
              ),
          ),
        waitingHistoryAmong: (sessionIds) =>
          Effect.sync(
            () =>
              new Map(
                sessionIds.flatMap((id) => {
                  const last = [...turns.values()].findLast((turn) => turn.sessionId === id);
                  return imported.get(id)?.row.deliveredAt === null && last !== undefined
                    ? [[id, last] as const]
                    : [];
                }),
              ),
          ),
        files: (sessionId) => Effect.sync(() => imported.get(sessionId)?.bytes ?? []),
        save: (conversation, bytes, landed) =>
          Effect.sync(() => {
            if (imported.has(conversation.sessionId)) return { _tag: "SessionTaken" as const };
            const earlier = [...imported.values()].find(
              ({ row }) =>
                row.ownerUserId === conversation.ownerUserId &&
                row.projectId === conversation.projectId &&
                row.harness === conversation.harness &&
                row.nativeId === conversation.nativeId,
            );
            if (earlier !== undefined)
              return {
                _tag: "AlreadyImported" as const,
                sessionId: earlier.row.sessionId,
              };
            imported.set(conversation.sessionId, {
              row: { ...conversation, deliveredAt: null },
              bytes,
            });
            for (const [ordinal, turn] of landed.entries()) {
              const id = AgentTurnId.make(`${conversation.sessionId}-imported-${ordinal}`);
              turns.set(
                id,
                new AgentTurn({
                  id,
                  sessionId: conversation.sessionId,
                  processId: importedTurnProcessIdOf(conversation.sessionId),
                  imported: true,
                  ordinal,
                  author: null,
                  input: turn.input,
                  status: "completed",
                  providerTurnId: turn.providerTurnId,
                  error: null,
                  usage: null,
                  createdAt: NOW,
                  startedAt: NOW,
                  endedAt: NOW,
                }),
              );
            }
            return { _tag: "Saved" as const, turns: landed.length };
          }),
      },
      calls,
    ),
    recording(
      SessionPagesRepo,
      "pages",
      {
        byId: (id) => Effect.sync(() => pages.get(id) ?? null),
        refById: (id) =>
          Effect.sync(() => {
            const page = pages.get(id);
            return page === undefined ? null : pageRefOf(page);
          }),
        listForSession: (sessionId) =>
          Effect.sync(() =>
            [...pages.values()].filter((page) => page.sessionId === sessionId).map(pageRefOf),
          ),
      },
      calls,
    ),
    recording(
      FoldersRepo,
      "folders",
      {
        byId: (id) => found(folderRows, id, () => new FolderNotFoundError({ folderId: id })),
        listForOrganization: (organizationId) =>
          Effect.sync(() =>
            [...folderRows.values()].filter((row) => row.organizationId === organizationId),
          ),
      },
      calls,
    ),
    recording(
      ReferencesRepo,
      "references",
      {
        byId: (id) => found(references, id, () => new ReferenceNotFoundError({ referenceId: id })),
        byIdsInOrganization: (organizationId, requested) =>
          Effect.succeed(
            [...references.values()].filter(
              (row) => row.organizationId === organizationId && requested.includes(row.id),
            ),
          ),
      },
      calls,
    ),
    recording(
      SkillsRepo,
      "skills",
      {
        byId: (id) => found(skills, id, () => new SkillNotFoundError({ skillId: id })),
      },
      calls,
    ),
  );

  const repositories = Layer.effect(
    ProjectRepositories,
    Effect.map(ProjectRepositories, (read) => ({
      ...read,
      storeClaimed: (storePath: string) =>
        Effect.sync(() => [...projects.values()].some((p) => p.storePath === storePath)),
      ...implement.projectRepositories,
    })),
  ).pipe(Layer.provide(projectRepositoriesTest(implement.laterRepositories)));
  const accessLayers = repositories.pipe(Layer.provideMerge(records));

  return {
    retainedProjects,
    memberIn: (organizationId, userId) => {
      const membership = membershipIn(organizationId, userId);
      return membership === null
        ? null
        : {
            userId,
            organizationId: membership.organization.id,
            role: membership.role,
          };
    },
    purgeProject: (id) => {
      projects.delete(id);
      retainedProjects.delete(id);
      for (const [key, session] of sessions) if (session.projectId === id) sessions.delete(key);
      for (const [key, worktree] of worktrees) if (worktree.projectId === id) worktrees.delete(key);
    },
    root,
    calls,
    projects,
    addProject: (project) => {
      projects.set(project.id, project);
    },
    sessions,
    worktrees,
    nestedRepositories,
    changes,
    processes,
    services,
    skills,
    turns,
    pages,
    deliverImported: (sessionId) => {
      const held = imported.get(sessionId);
      if (held !== undefined && held.row.deliveredAt === null)
        imported.set(sessionId, { ...held, row: { ...held.row, deliveredAt: NOW } });
    },
    setVisibility: (key, visibility) => {
      const row = projects.get(ids(key).project);
      if (row !== undefined) projects.set(row.id, new Project({ ...row, visibility }));
    },
    addWorktree: (worktree) => {
      worktrees.set(worktree.id, worktree);
    },
    addChange: (change) => {
      changes.set(change.id, change);
    },
    addSession: (session) => {
      sessions.set(session.id, session);
    },
    authLayer,
    accessLayers,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
};
