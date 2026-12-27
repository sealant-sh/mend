import type { ResourceLoadId } from "@mend/domain";
import {
  type ProjectLinkId,
  type ScreenFrameId,
  type ScreenId,
  type SessionEmbedId,
  BriefDocument,
  defaultWorkspaceImage,
  DotfilesRepository,
  EvidencePointer,
  FailureBrief,
  MendSettings,
  WorkspaceImage,
} from "@mend/domain";
import type {
  AccessPolicyId,
  SessionMessageId,
  ClientMessageId,
  AgentItemId,
  AgentTurnSteerId,
  AuditEventId,
  SessionControlEventId,
  AgentRequestId,
  AgentTurnId,
  BriefCommentId,
  FollowUpId,
  InferenceCallId,
  IssueId,
  ReviewQuestionId,
  ReviewCommentId,
  ReviewSliceId,
  BriefId,
  ChangeId,
  ChangeLandingId,
  CheckpointId,
  CheckpointRestoreId,
  CommentAuthorKind,
  ContextSnapshotId,
  DispatchAttemptId,
  Disposition,
  Freshness,
  InferenceContext,
  InferenceToolName,
  IssueSource,
  IssueStage,
  FolderId,
  InvitationId,
  OrganizationId,
  ProjectClusterBindingId,
  ProjectEnvironmentVariableId,
  ProjectId,
  QueuedSessionId,
  PageId,
  ProofArtifactId,
  PreviewId,
  PreviewLabel,
  ProjectSecretId,
  ProjectMountId,
  ProjectRepositoryId,
  ReferenceId,
  ResourceDefinitionId,
  RoutedAction,
  RunId,
  RunKind,
  RunOutcome,
  RunStatus,
  SealantRunId,
  SealantWorkspaceId,
  SecretFileId,
  SavedLayoutId,
  McpServerId,
  ServiceForwardId,
  ServiceId,
  ServiceObservationId,
  SessionGitOpId,
  SessionId,
  SessionProcessId,
  SessionRepositoryId,
  Sha,
  SkillId,
  WorktreeId,
  WorktreeSetId,
} from "@mend/domain";
import {
  AccessPolicyRules,
  BrokeredSecretBinding,
  ProjectAccessPolicy,
  STANDARD_PROJECT_ACCESS_POLICY,
  WorktreeAccessPolicyPin,
} from "@mend/domain/workbench";
import {
  type ConversationArchiveFile,
  ImportedThreadState,
  type ImportedHarness,
  MergeBackContext,
  type TurnSelection,
} from "@mend/domain/workbench";
import {
  BoundaryObservation,
  ForkProvenance,
  HistoryOperation,
  InheritedHistory,
  NativeHistorySeed,
} from "@mend/domain/workbench";
import type {
  BoatKeyChoice,
  ComputeNodeRuntime,
  MemoryLimitHit,
  ServiceDependency,
  UnreachableCause,
} from "@mend/domain/workbench";
import type { ResourceLoadPhase } from "@mend/domain/workbench";
import type {
  ExecutorCallOutcome,
  ExecutorToolObservation,
  MessageTurnReason,
  CapturePosition,
  HarnessLayout,
  ImageDigest,
  RecipeEnv,
  RecipeReady,
  RemoteSsh,
  RepoRelativePath,
  ResourceSpecDigest,
  ServiceAddress,
  ServiceHostPolicy,
} from "@mend/domain/workbench";
import {
  ComputePlacementTarget,
  McpStoredTransport,
  TileLayout,
  ProofSource,
  ProofCapture,
  ArchivedResourceVolume,
  AuditData,
  HotWorkspaceEnvironment,
  RecordLink,
  ResourceDefinition,
  ReviewCommentAnchor,
  ScreenActor,
  ScreenInput,
  ScreenLife,
  ScreenLogBody,
  SessionDotfiles,
  AccountAppearance,
  SessionDefaults,
  PiProfileFile,
  SkillFile,
  SlackPendingMention,
  TourStop,
  WorktreeHandoff,
} from "@mend/domain/workbench";
import type {
  FrameDigest,
  ScreenCallOutcome,
  AgentApprovalDecision,
  AgentInputAnswers,
  AgentInputQuestion,
  AgentItemKind,
  AgentItemStatus,
  AgentRequestKind,
  AgentRequestStatus,
  AgentTurnOrigin,
  AgentTurnSteerDelivery,
  AgentProtocolControl,
  AgentTurnStatus,
  AgentTurnUsage,
  AutomationChoice,
  CaptureDrainReason,
  CheckpointSourceKind,
  CheckpointTrigger,
  CheckpointUnconfirmed,
  ClusterBindingKind,
  ContextItem,
  FollowUpStatus,
  GitAuthMode,
  RecordedGitAuthMode,
  GitTransportKind,
  CommentAuthor,
  CommentKind,
  CommentState,
  HotWorkspaceStatus,
  IssueRelation,
  LandingOutcome,
  LandingTrigger,
  NativeIngestCursor,
  OrganizationRole,
  ProjectVisibility,
  PassKind,
  PassStatus,
  PullRequestState,
  RequestIntent,
  RequestIntentSource,
  DiffDigest,
  EffortLevel,
  ProtocolLaunchOptions,
  AgentWait,
  SessionControlKind,
  LaunchLogKind,
  SessionExtraMount,
  PreviewPhase,
  PreviewPreparationNote,
  ServiceBrowserScheme,
  ServiceDeclarationSource,
  ServiceForwardState,
  ServiceObservationSource,
  ServiceTargetState,
  ServiceTransport,
  SessionProcessKind,
  SessionProcessStatus,
  SessionReferenceMount,
  SessionRepositoryCapture,
  SessionRepositorySource,
  SessionRepositoryState,
  SessionOrigin,
  SessionPurpose,
  SessionStatus,
  SessionMode,
  SlackProjectSource,
  SlackSessionState,
  TurnLanding,
  WorktreeChoice,
} from "@mend/domain/workbench";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  bytea,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  snakeCase,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { Schema } from "effect";

/**
 * Tie a jsonb column's TS shape to the schema that decodes it at the seam:
 * retyping the schema retypes the column in the same keystroke, so the
 * assertion can never go stale the way a hand-written `$type<...>` does.
 */
const jsonbOf = <S extends Schema.Top>(_schema: S) => jsonb().$type<S["Encoded"]>();
const jsonbArrayOf = <S extends Schema.Top>(_schema: S) =>
  jsonb().$type<ReadonlyArray<S["Encoded"]>>();

/** Runtime schema for Mend-owned product state; the existing migrations remain authoritative. */
/** Keep TypeScript properties idiomatic while matching Mend's existing snake_case schema. */
const pgTable = snakeCase.table;

export const issues = pgTable(
  "issues",
  {
    id: text().$type<IssueId>().primaryKey(),
    source: text().$type<IssueSource>().notNull(),
    externalRef: text(),
    repository: text().notNull(),
    title: text().notNull(),
    body: text().notNull().default(""),
    stage: text().$type<IssueStage>().notNull().default("triage"),
    position: integer(),
    lastFailureRunId: text().$type<RunId>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("issues_stage_position_idx").on(table.stage, table.position)],
);

export const changes = pgTable("changes", {
  id: text().$type<ChangeId>().primaryKey(),
  issueId: text()
    .$type<IssueId>()
    .notNull()
    .unique()
    .references(() => issues.id, { onDelete: "cascade" }),
  branch: text().notNull(),
  baseSha: text().$type<Sha>(),
  headSha: text().$type<Sha>(),
  prNumber: integer(),
  prUrl: text(),
  freshness: text().$type<Freshness>().notNull().default("current"),
  movedBaseSha: text().$type<Sha>(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable(
  "runs",
  {
    id: text().$type<RunId>().primaryKey(),
    issueId: text()
      .$type<IssueId>()
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    changeId: text()
      .$type<ChangeId>()
      .references(() => changes.id, { onDelete: "set null" }),
    kind: text().$type<RunKind>().notNull(),
    sealantRunId: text().$type<SealantRunId>(),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>(),
    status: text().$type<RunStatus>().notNull().default("queued"),
    outcome: text().$type<RunOutcome>(),
    summary: text(),
    lastSeenSequence: bigint({ mode: "bigint" }).notNull().default(0n),
    startedAt: timestamp({ mode: "date", withTimezone: true }),
    settledAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    failureBrief: jsonbOf(FailureBrief),
  },
  (table) => [index("runs_issue_idx").on(table.issueId)],
);

export const briefs = pgTable("briefs", {
  id: text().$type<BriefId>().primaryKey(),
  changeId: text()
    .$type<ChangeId>()
    .notNull()
    .unique()
    .references(() => changes.id, { onDelete: "cascade" }),
  currentVersion: integer().notNull().default(1),
  document: jsonbOf(BriefDocument).notNull(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const briefVersions = pgTable(
  "brief_versions",
  {
    briefId: text()
      .$type<BriefId>()
      .notNull()
      .references(() => briefs.id, { onDelete: "cascade" }),
    version: integer().notNull(),
    document: jsonbOf(BriefDocument).notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.briefId, table.version] })],
);

export const reviewQuestions = pgTable(
  "review_questions",
  {
    id: text().$type<ReviewQuestionId>().primaryKey(),
    briefId: text()
      .$type<BriefId>()
      .notNull()
      .references(() => briefs.id, { onDelete: "cascade" }),
    index: integer().notNull(),
    question: text().notNull(),
    disposition: text().$type<Disposition>().notNull(),
    evidence: jsonbArrayOf(EvidencePointer)
      .notNull()
      .default(sql`'[]'::jsonb`),
  },
  (table) => [unique("review_questions_brief_id_index_key").on(table.briefId, table.index)],
);

export const briefComments = pgTable(
  "brief_comments",
  {
    id: text().$type<BriefCommentId>().primaryKey(),
    briefId: text()
      .$type<BriefId>()
      .notNull()
      .references(() => briefs.id, { onDelete: "cascade" }),
    thread: text().notNull(),
    authorKind: text().$type<CommentAuthorKind>().notNull(),
    authorName: text().notNull(),
    body: text().notNull(),
    routedAction: text().$type<RoutedAction>(),
    routedRunId: text().$type<RunId>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("brief_comments_brief_idx").on(table.briefId, table.createdAt)],
);

/**
 * The tenant (docs/adr/0003-organizations-and-tenancy.md). Names are unique per instance after
 * trimming and case folding (expression index, declared in the migration).
 */
export const organizations = pgTable("organizations", {
  id: text().$type<OrganizationId>().primaryKey(),
  name: text().notNull(),
  // FK to better-auth's "user"(id) ON DELETE RESTRICT, declared in the migration.
  createdByUserId: text(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * One account's membership. Accounts are deactivated, never deleted, so the user FKs RESTRICT.
 * Every organization keeps an owner (repo-enforced under an advisory lock).
 */
export const organizationMembers = pgTable(
  "organization_members",
  {
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    userId: text().notNull(),
    role: text().$type<OrganizationRole>().notNull(),
    addedByUserId: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    lastChosenAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId] }),
    index("organization_members_org_role_idx").on(table.organizationId, table.role),
    index("organization_members_user_idx").on(table.userId),
  ],
);

/** An account choice, independent of the organization active in each sign-in. */
export const t3ProjectDefaults = pgTable(
  "t3_project_defaults",
  {
    userId: text().primaryKey(),
    organizationId: text().$type<OrganizationId>().notNull(),
  },
  (table) => [
    foreignKey({
      name: "t3_project_defaults_member_fkey",
      columns: [table.organizationId, table.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
  ],
);

export const credentialOrganizations = pgTable(
  "credential_organizations",
  {
    credential: text().primaryKey(),
    userId: text().notNull(),
    organizationId: text().$type<OrganizationId>().notNull(),
    chosenAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "credential_organizations_member_fkey",
      columns: [table.organizationId, table.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
    index("credential_organizations_member_idx").on(table.organizationId, table.userId),
  ],
);

/**
 * A single-use invitation link. Only the token's sha256 is stored; the link is shown once at
 * minting. `email` binds acceptance to one account when set. Check constraints in the migration
 * keep the accepted and revoked fields consistent.
 */
export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: text().$type<InvitationId>().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    tokenHash: text().notNull().unique(),
    role: text().$type<OrganizationRole>().notNull(),
    email: text(),
    createdByUserId: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    acceptedByUserId: text(),
    acceptedAt: timestamp({ mode: "date", withTimezone: true }),
    revokedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [index("organization_invitations_org_idx").on(table.organizationId, table.createdAt)],
);

/**
 * An organization's audit log (docs/adr/0003-organizations-and-tenancy.md): append-only. Actions
 * are validated by the domain schema, not a check constraint, so new ones need no migration.
 */
/** Organization → Access policies: the templates owners made. Standard is built in, no row. */
export const accessPolicies = pgTable(
  "access_policies",
  {
    id: text().$type<AccessPolicyId>().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text().notNull(),
    revision: integer().notNull().default(1),
    rules: jsonbOf(AccessPolicyRules).notNull(),
    createdByUserId: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("access_policies_organization_name_key").on(
      table.organizationId,
      sql`lower(${table.name})`,
    ),
  ],
);

/** Durable revocations: stored first, they win over every worktree pin and later policy. */
export const accessRevocations = pgTable(
  "access_revocations",
  {
    id: text().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    policyId: text().$type<AccessPolicyId>(),
    kind: text().$type<"host" | "secret" | "all">().notNull(),
    target: text(),
    revokedByUserId: text().notNull(),
    revokedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("access_revocations_organization_idx").on(table.organizationId, table.revokedAt),
  ],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: text().$type<AuditEventId>().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    actorUserId: text().notNull(),
    action: text().notNull(),
    subjectType: text().notNull(),
    subjectId: text().notNull(),
    data: jsonbOf(AuditData)
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** The access key the actor acted with (docs/adr/0023-access-keys.md); null otherwise. */
    accessKeyId: text().references(() => deviceTokens.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    index("audit_events_org_created_idx").on(table.organizationId, table.createdAt.desc()),
  ],
);

/**
 * The workspace SSH keys Mend still owes a removed member (docs/WORKSPACE-SSH.md): one row per
 * removed account, written with the membership's deletion and deleted once the platform holds no
 * active key of theirs. FKs to "user"(id) are declared in the migration.
 */
export const sshKeyRevocations = pgTable(
  "ssh_key_revocations",
  {
    /** One obligation; a later removal of the same account replaces the row with a new id. */
    id: text().primaryKey(),
    userId: text().notNull().unique(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    /** The owner who removed them: the actor of each key's removal in the audit log. */
    actorUserId: text().notNull(),
    requestedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Keys still active after the last attempt; null while they could not be read. */
    outstanding: integer(),
    lastError: text(),
  },
  (table) => [index("ssh_key_revocations_next_attempt_at").on(table.nextAttemptAt)],
);

/**
 * Paired compute node revocation Mend still owes for one removed member (ADR 0030 Section 3).
 * Written atomically with the membership's deletion and settled once Sealant holds no active
 * matching node for the member.
 */
export const nodeRevocations = pgTable(
  "node_revocations",
  {
    /** One obligation; a later removal from the same organization replaces the row with a new id. */
    id: text().primaryKey(),
    userId: text().notNull(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    /** When true, unscoped (`organizationId === null`) nodes must be revoked too. */
    lastOrganization: boolean().notNull().default(false),
    /** The owner who removed them (or the member themselves when leaving). */
    actorUserId: text().notNull(),
    requestedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Matching nodes still active after the last attempt; null while they could not be read. */
    outstanding: integer(),
    lastError: text(),
  },
  (table) => [
    unique("node_revocations_user_org_unique").on(table.userId, table.organizationId),
    index("node_revocations_next_attempt_at").on(table.nextAttemptAt),
  ],
);

/**
 * Steering acts on a session beyond turns and approvals (docs/adr/0003): who interrupted, attached
 * a terminal, opened a shell, stopped it, or shared control.
 */
export const sessionControlEvents = pgTable(
  "session_control_events",
  {
    id: text().$type<SessionControlEventId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    actorUserId: text().notNull(),
    kind: text().$type<SessionControlKind>().notNull(),
    refId: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("session_control_events_session_idx").on(table.sessionId, table.createdAt)],
);

/** A session's launch log: one row per step of its latest launch (`LaunchLogEntry`). */
export const sessionLaunchEvents = pgTable(
  "session_launch_events",
  {
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    at: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    kind: text().$type<LaunchLogKind>().notNull(),
    words: text().notNull(),
    detail: text(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.seq] })],
);

/**
 * Shared control of a session, one person at a time (docs/adr/0026, decision 7): a person who
 * asked (`asked`), or who holds it because the owner granted their ask (`granted`). A row ends by
 * being deleted: declined, withdrawn, taken back, or (an ask) when the session settles. What
 * happened stays in `session_control_events`. The granted rows are mirrored in
 * `agent_sessions.shared_control_user_ids`.
 */
export const sessionSharedControl = pgTable(
  "session_shared_control",
  {
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
    userId: text().notNull(),
    state: text().$type<"asked" | "granted">().notNull(),
    askedAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    grantedAt: timestamp({ mode: "date", withTimezone: true }),
    grantedByUserId: text(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.userId] })],
);

/** Instance roles, separate from organization ownership. Only `operator` exists. */
export const instanceRoles = pgTable(
  "instance_roles",
  {
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    userId: text().notNull(),
    role: text().$type<"operator">().notNull(),
    grantedByUserId: text(),
    grantedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.role] })],
);

export const projects = pgTable(
  "projects",
  {
    id: text().$type<ProjectId>().primaryKey(),
    name: text().notNull(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    visibility: text().$type<ProjectVisibility>().notNull().default("private"),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration. Null only when unknown.
    createdByUserId: text(),
    // FK to "user"(id) and a CHECK that it is the private creator, declared in the migration.
    scratchOwnerUserId: text(),
    // These six, `gitAuthMode` and `installCommand` below included, mirror the project's first
    // repository (`projectRepositories`, docs/adr/0032). Only what builds the wire's `Project`
    // reads them, and `ProjectSettingsRepo` writes both; everything else asks
    // `ProjectRepositories`.
    originUrl: text(),
    storePath: text().notNull().unique(),
    defaultBranch: text().notNull(),
    adoptedSha: text().$type<Sha>(),
    autoTour: text().$type<AutomationChoice>().notNull().default("inherit"),
    autoSuggest: text().$type<AutomationChoice>().notNull().default("inherit"),
    autoName: text().$type<AutomationChoice>().notNull().default("inherit"),
    // Land when a turn completes (0064, docs/adr/0007-landing.md).
    autoLand: text().$type<AutomationChoice>().notNull().default("inherit"),
    backgroundSessions: text().$type<AutomationChoice>().notNull().default("inherit"),
    gitAuthMode: text().$type<GitAuthMode>().notNull().default("mend-key"),
    // The project's own image: a copy of its organization's starting image taken at creation
    // (migration 0230, docs/adr/0025). Mend always writes it (`NewProject.workspaceImage` is
    // required); the column's default, Mend's built-in image, only serves rows inserted by hand,
    // such as test fixtures.
    workspaceImage: jsonbOf(WorkspaceImage).notNull().default(defaultWorkspaceImage),
    // The project's own Access policy: a copy of Standard, or of the template an owner assigned
    // (migration 0243, ADR 0025's 2026-11-24 amendment). Never a live link to the template.
    accessPolicy: jsonbOf(ProjectAccessPolicy).notNull().default(STANDARD_PROJECT_ACCESS_POLICY),
    // Whether sessions here receive the launching user's dotfiles.
    applyDotfiles: boolean().notNull().default(true),
    // Whether a zsh launch writes Mend's default shell profile where dotfiles left no file (0071).
    newWorktreesUseProjectResources: boolean().notNull().default(true),
    defaultShellProfile: boolean().notNull().default(true),
    // Whether sessions inherit the launching user's skills. Project skills are always included.
    inheritUserSkills: boolean().notNull().default(true),
    // Aggregate revision of the project's environment variables; bumped by every mutation under the
    // project row lock, so a launch snapshot can prove it read one coherent state.
    environmentRevision: integer().notNull().default(0),
    // Same discipline for the Secrets set.
    secretRevision: integer().notNull().default(0),
    // …and for the Cluster bindings set (service-account changes bump the same revision).
    clusterBindingRevision: integer().notNull().default(0),
    // Workspace ServiceAccount trust grant (cluster installs); a NAME only, allowlisted platform-side.
    workspaceServiceAccount: text(),
    // How many hot workspaces to keep ready for new sessions (0 = none).
    hotSessions: integer().notNull().default(0),
    // The command that builds the dependency tree (ADR-0002 decisions 2/9); NULL = detect it
    // from the base tree's lockfile at launch.
    installCommand: text(),
    // Whether Mend runs an install command for this project at all (0110, "Automatic install").
    installEnabled: boolean().notNull().default(true),
    // A removal's mark (0166, RemovalFencesRepo): all three set, or none.
    removalPhase: text().$type<"checking" | "removed" | "deleting">(),
    removedAt: timestamp({ mode: "date", withTimezone: true }),
    removedByUserId: text(),
    removalLegacy: boolean().notNull().default(false),
    removalId: text(),
    removalSince: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("projects_organization_name_key")
      .on(table.organizationId, table.name)
      .where(sql`${table.removedAt} IS NULL`),
    uniqueIndex("projects_scratch_owner_key")
      .on(table.scratchOwnerUserId)
      .where(sql`${table.scratchOwnerUserId} IS NOT NULL AND ${table.removedAt} IS NULL`),
    index("projects_organization_visibility_idx").on(table.organizationId, table.visibility),
  ],
);

/**
 * A project's repositories (docs/adr/0032), in `position` order. The first has the project's own
 * id. A database trigger makes it with its project, from the columns `projects` mirrors.
 */
export const projectRepositories = pgTable(
  "project_repositories",
  {
    id: text().$type<ProjectRepositoryId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    originUrl: text(),
    storePath: text().notNull(),
    defaultBranch: text().notNull(),
    adoptedSha: text().$type<Sha>(),
    gitAuthMode: text().$type<GitAuthMode>().notNull().default("mend-key"),
    // NULL = detect it from the base tree's lockfile at launch.
    installCommand: text(),
    position: integer().notNull(),
    // A removal's mark: all three set, or none.
    removalPhase: text().$type<"checking" | "deleting">(),
    removalId: text(),
    removalSince: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("project_repositories_store_path_key").on(table.storePath),
    unique("project_repositories_project_name_key").on(table.projectId, table.name),
    unique("project_repositories_project_position_key").on(table.projectId, table.position),
  ],
);

/**
 * What people call a worktree (docs/adr/0032): one name over a worktree of each repository. It
 * goes with its last worktree. The change's owner and a removal's mark follow `worktrees`, where
 * the session insert's trigger and `RemovalFencesRepo` write them.
 */
export const worktreeSets = pgTable(
  "worktree_sets",
  {
    id: text().$type<WorktreeSetId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    accessPolicy: jsonbOf(WorktreeAccessPolicyPin),
    changeOwnerUserId: text(),
    changeOwnerRecorded: boolean().notNull().default(false),
    changeOwnerProven: boolean().notNull().default(false),
    removalPhase: text().$type<"checking" | "deleting">(),
    removalId: text(),
    removalSince: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("worktree_sets_project_name_key").on(table.projectId, table.name)],
);

/**
 * The durable container (plan §5.5/§5.6): one named git worktree in the project's
 * central store. Sessions are conversations inside it; the change, its checkpoints,
 * and their review belong to the worktree. Removal is explicit and refused while
 * any session is live. `name` is display identity (renameable); `directory` is the
 * store path segment and immutable — workspace bind mounts point there.
 */
export const worktrees = pgTable(
  "worktrees",
  {
    id: text().$type<WorktreeId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    setId: text()
      .$type<WorktreeSetId>()
      .notNull()
      .references(() => worktreeSets.id, { onDelete: "cascade" }),
    /**
     * The repository it is a checkout of. Null: the set's root, the folder around the checkouts
     * of a project with several repositories, which has a chain of its own and no change.
     */
    repositoryId: text()
      .$type<ProjectRepositoryId>()
      .references(() => projectRepositories.id, { onDelete: "cascade" }),
    sessionRuntime: text().$type<"docker" | "host-vm" | "boat">(),
    usesProjectResources: boolean().notNull().default(true),
    // The Access policy rules the worktree pinned when it was created (migration 0243); null on a
    // worktree from before, which reads as Standard. Every session in the worktree shares it.
    // A mirror of the set's, as `name` is.
    accessPolicy: jsonbOf(WorktreeAccessPolicyPin),
    name: text().notNull(),
    directory: text().notNull(),
    branch: text().notNull(),
    baseSha: text().$type<Sha>().notNull(),
    /** The base as the user named it; null only for rows migrated from pre-column sessions. */
    baseRef: text(),
    handoff: jsonbOf(WorktreeHandoff),
    /** The owner of the worktree's first session (0166), recorded once by its insert trigger. */
    changeOwnerUserId: text(),
    changeOwnerRecorded: boolean().notNull().default(false),
    historyEpoch: bigint({ mode: "number" }).notNull().default(0),
    historyOperationId: text(),
    /** Whether the history proves `changeOwnerUserId` was the first session's owner (0166). */
    changeOwnerProven: boolean().notNull().default(false),
    // A removal's mark (0166, RemovalFencesRepo): all three set, or none.
    removalPhase: text().$type<"checking" | "deleting">(),
    removalId: text(),
    removalSince: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("worktrees_set_repository_key").on(table.setId, table.repositoryId),
    uniqueIndex("worktrees_set_root_key")
      .on(table.setId)
      .where(sql`${table.repositoryId} IS NULL`),
    index("worktrees_project_name_idx").on(table.projectId, table.name),
    index("worktrees_repository_idx").on(table.repositoryId),
    unique("worktrees_project_directory_key").on(table.projectId, table.directory),
    uniqueIndex("worktrees_project_handoff_checkpoint_key").on(
      table.projectId,
      sql`(${table.handoff}->>'checkpoint')`,
    ),
  ],
);

export const previews = pgTable(
  "previews",
  {
    id: text().$type<PreviewId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .references(() => projects.id, { onDelete: "set null" }),
    worktreeId: text()
      .$type<WorktreeId>()
      .references(() => worktrees.id, { onDelete: "set null" }),
    serviceName: text().notNull(),
    label: text().$type<PreviewLabel>().notNull(),
    scope: text().$type<"worktree" | "project">().notNull().default("worktree"),
    targetMode: text().$type<"default" | "worktree">().notNull().default("default"),
  },
  (table) => [
    unique("previews_label_key").on(table.label),
    uniqueIndex("previews_worktree_service_key")
      .on(table.worktreeId, table.serviceName)
      .where(sql`${table.scope} = 'worktree'`),
    uniqueIndex("previews_project_fixed_key")
      .on(table.projectId)
      .where(sql`${table.scope} = 'project'`),
    index("previews_project_idx").on(table.projectId),
  ],
);

/** Gateway activity and the attempt stopped for idleness; independent of a person's Stop. */
export const previewActivity = pgTable("preview_activity", {
  previewId: text()
    .$type<PreviewId>()
    .primaryKey()
    .references(() => previews.id, { onDelete: "cascade" }),
  lastAdmittedAt: timestamp({ mode: "date", withTimezone: true }),
  idleStoppedAttemptId: text().$type<SessionProcessId>(),
  idleStoppedAt: timestamp({ mode: "date", withTimezone: true }),
  idleMinutes: integer(),
});

export const previewGrants = pgTable(
  "preview_grants",
  {
    tokenHash: text().primaryKey(),
    previewId: text()
      .$type<PreviewId>()
      .notNull()
      .references(() => previews.id, { onDelete: "cascade" }),
    origin: text().notNull(),
    // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
    userId: text().notNull(),
    credential: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("preview_grants_preview_idx").on(table.previewId),
    index("preview_grants_user_idx").on(table.userId),
  ],
);

/**
 * The tailnet default's port pool (ADR 0017, decision 6): a port some preview was given. A port
 * holds the preview in `previewId`; a freed one has none and the time it was freed. `lastUsedAt` is
 * the last time a connection to the port's preview was open; `reused`, that the port held another
 * preview before this one. Removing a preview frees its port, by a trigger in the migration.
 */
export const previewPorts = pgTable("preview_ports", {
  port: integer().primaryKey(),
  previewId: text()
    .$type<PreviewId>()
    .unique()
    .references(() => previews.id, { onDelete: "set null" }),
  assignedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  releasedAt: timestamp({ mode: "date", withTimezone: true }),
  lastUsedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  reused: boolean().notNull().default(false),
});

/**
 * A preview's control (ADR 0017, Decision log 6): whether a person stopped it. No row is
 * automatic at revision 0; the revision moves only when the state does. The stop facts are set
 * exactly when the state is `stopped` (a CHECK in the migration); `stoppedSeq` is the Stop's place
 * in `preview_control_seq`.
 */
export const previewControls = pgTable("preview_controls", {
  previewId: text()
    .$type<PreviewId>()
    .primaryKey()
    .references(() => previews.id, { onDelete: "cascade" }),
  revision: integer().notNull().default(0),
  state: text().$type<"automatic" | "stopped">().notNull(),
  stoppedBy: text(),
  stoppedAt: timestamp({ mode: "date", withTimezone: true }),
  stoppedSeq: integer(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * A resource a project declared (ADR 0019). `spec` is the definition as added; name, scope and
 * preset are copied out of it, and a CHECK in the migration holds them equal. `specDigest` is the
 * spec's digest when it was added, so a later Mend that reads the spec differently still matches
 * what its readers saw. `imageDigest` pins the image: the digest its tag resolved to when the
 * definition was added. Deletion cascades only after the project archive has been recorded.
 */
export const resourceDefinitions = pgTable(
  "resource_definitions",
  {
    id: text().$type<ResourceDefinitionId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("resource_definitions_project_name_key").on(table.projectId, table.name)],
);

/** What was last explicitly started at each level; rows survive a worktree's removal. */
export const resourceInstances = pgTable(
  "resource_instances",
  {
    resourceId: text()
      .$type<ResourceDefinitionId>()
      .notNull()
      .references(() => resourceDefinitions.id, { onDelete: "cascade" }),
    worktreeId: text().$type<WorktreeId>(),
    spec: jsonbOf(ResourceDefinition).notNull(),
    specDigest: text().$type<ResourceSpecDigest>().notNull(),
    imageDigest: text().$type<ImageDigest>().notNull(),
    startedBy: text().notNull(),
    startedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("resource_instances_level_key").on(
      table.resourceId,
      sql`coalesce(${table.worktreeId}, '')`,
    ),
  ],
);

/**
 * A worktree's choice for a project resource: the mode alone, since own is a database whose name
 * derives from the worktree (ADR 0019, amendment of 2026-10-31). A null `chosenBy` is the
 * policy's default, which nobody chose.
 */
export const resourceSelections = pgTable(
  "resource_selections",
  {
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    definitionId: text()
      .$type<ResourceDefinitionId>()
      .notNull()
      .references(() => resourceDefinitions.id, { onDelete: "cascade" }),
    mode: text().$type<WorktreeChoice>().notNull(),
    chosenBy: text(),
    chosenAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.worktreeId, table.definitionId] }),
    index("resource_selections_definition_idx").on(table.definitionId),
  ],
);

/**
 * Each own database Mend made on a project Postgres, and how it began. No foreign key to the
 * worktree: the row outlives it until the database's dump lands.
 */
export const resourceOwnDatabases = pgTable(
  "resource_own_databases",
  {
    worktreeId: text().$type<WorktreeId>().notNull(),
    definitionId: text()
      .$type<ResourceDefinitionId>()
      .notNull()
      .references(() => resourceDefinitions.id, { onDelete: "cascade" }),
    origin: text().$type<"empty" | "copied" | "loaded">().notNull(),
    madeAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    removalDumpName: text(),
    removalDumpAt: timestamp({ mode: "date", withTimezone: true }),
    removalCheckedAt: timestamp({ mode: "date", withTimezone: true }),
    removedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.worktreeId, table.definitionId] }),
    index("resource_own_databases_definition_idx").on(table.definitionId),
  ],
);

/** Measurements from worktree archives, retained until the project archive takes them. */
export const resourceKeptVolumes = pgTable(
  "resource_kept_volumes",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    dockerName: text().notNull(),
    volume: jsonbOf(ArchivedResourceVolume).notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.dockerName] })],
);

/** An archive outlives its project. The inventory is saved before calling Sealant. */
export const resourceArchives = pgTable(
  "resource_archives",
  {
    projectId: text().$type<ProjectId>().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    projectName: text().notNull(),
    createdByUserId: text(),
    archivedAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    volumes: jsonbOf(Schema.Array(ArchivedResourceVolume)).notNull(),
    complete: boolean().notNull().default(false),
  },
  (table) => [index("resource_archives_organization_idx").on(table.organizationId)],
);

/**
 * Pre-provisioned session skeletons kept ready for instant session starts. `id` is the session id
 * the claiming session adopts; the session socket dir derives from it. The skeleton's worktree is
 * a real `worktrees` row (a legal zero-session worktree) adopted at claim time. Claimable only
 * while `fingerprint` (a hash of every create-time-fixed workspace input) still matches the
 * project's current configuration.
 */
export const hotWorkspaces = pgTable(
  "hot_workspaces",
  {
    id: text().$type<SessionId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Null only for pre-pivot entries, which the sweep drains as stale. */
    worktreeId: text()
      .$type<WorktreeId>()
      .references(() => worktrees.id, { onDelete: "set null" }),
    /** The account the workspace runs as; only that account's sessions claim it. */
    ownerUserId: text().notNull(),
    status: text().$type<HotWorkspaceStatus>().notNull().default("warming"),
    error: text(),
    fingerprint: text().notNull(),
    /** The layout the standby booted in (docs/adr/0016); `shared` for rows from before 0120. */
    harnessLayout: text().$type<HarnessLayout>().notNull().default("shared"),
    /** Who Remote-SSH into it runs as (`HotWorkspace.remoteSsh`); `not-taken` before 0123. */
    remoteSsh: text().$type<RemoteSsh>().notNull().default("not-taken"),
    // Null since standby workspaces (0048): the pool no longer pre-creates a worktree.
    worktree: text(),
    branch: text(),
    baseSha: text().$type<Sha>(),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>(),
    workspaceImage: jsonbOf(WorkspaceImage),
    dotfiles: jsonbOf(SessionDotfiles),
    // Which Boat key the standby was created on (0220): its claim stamps it on the session.
    boatKey: text().$type<BoatKeyChoice>(),
    environment: jsonbOf(HotWorkspaceEnvironment),
    referenceMounts: jsonb()
      .$type<ReadonlyArray<SessionReferenceMount>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    extraMounts: jsonb()
      .$type<ReadonlyArray<SessionExtraMount>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("hot_workspaces_project_status_idx").on(table.projectId, table.status)],
);

/**
 * Per-user dotfiles configuration — the repository knob only. Snapshot CONTENT lives in the
 * dotfiles store (a bare git repo per user under the store root), never in the database.
 */
/** Mend user → Sealant user (docs/SEALANT-IDENTITY.md). `user` is better-auth's table. */
export const userSealantIdentities = pgTable("user_sealant_identities", {
  userId: text().primaryKey(),
  sealantUserId: text().notNull().unique(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * How this user's git remotes are reached by default (docs/GIT-ACCESS.md): their Mend key on
 * the server, or their own machine's agent through the bridge. New projects adopt with it; the
 * CLI shares the agent only when it says bridge. No row = mend-key.
 */
export const userGitAccess = pgTable("user_git_access", {
  userId: text().primaryKey(),
  mode: text().$type<"mend-key" | "bridge">().notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * The name and email this account's workspaces commit as (docs/GIT-ACCESS.md, "Git author"),
 * written as system git config before the harness starts. No row = the account's registration
 * name and email.
 */
export const userGitAuthor = pgTable("user_git_author", {
  userId: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** What each person hears about on their phones (packages/jobs/src/session-notifier.ts). */
export const userNotificationSettings = pgTable("user_notification_settings", {
  userId: text().primaryKey(),
  slackSessions: boolean().notNull().default(false),
  turnFinished: boolean().notNull().default(true),
  needsInput: boolean().notNull().default(true),
  failed: boolean().notNull().default(true),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Where each person keeps a session in their inbox: snoozed until a time, settled, or kept in the
 * inbox (`inbox`) against where its status would put it. No row: where its status puts it.
 */
export const sessionInboxMarks = pgTable(
  "session_inbox_marks",
  {
    userId: text().notNull(),
    sessionId: text().$type<SessionId>().notNull(),
    state: text().$type<"inbox" | "snoozed" | "settled">().notNull(),
    snoozedUntil: timestamp({ mode: "date", withTimezone: true }),
    markedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
);

/**
 * A session started while its project still clones (SLNT-1099): what the person asked for, kept
 * until the clone ends and the session starts. `project_id` is the id the adoption chose for the
 * project before its row exists, so it has no foreign key. `request` is the create and launch
 * requests as the API encoded them; the API decodes it. `waiting` → `starting` → `started` with
 * the session, or `failed` with the step and the reason; each change is one conditional update.
 * The owner and organization FKs (CASCADE) are declared in the migration.
 */
export const queuedSessions = pgTable(
  "queued_sessions",
  {
    id: text().$type<QueuedSessionId>().primaryKey(),
    ownerUserId: text().notNull(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    adoptionId: text().notNull(),
    projectName: text().notNull(),
    projectId: text().$type<ProjectId>().notNull(),
    request: jsonb().$type<unknown>().notNull(),
    state: text().$type<"waiting" | "starting" | "started" | "failed">().notNull(),
    failureStep: text().$type<"clone" | "start">(),
    failure: text(),
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("queued_sessions_owner_idx").on(table.ownerUserId, table.organizationId),
    index("queued_sessions_state_idx").on(table.state),
  ],
);

/**
 * A start the browser names by a key it chose (SLNT-1239): claimed before the session is made, then
 * `session_id` once it is, or `failure` with Mend's sentence when it could not be. A page reloaded
 * during the start reads it back by its key. The owner FK (CASCADE) is declared in the migration.
 */
export const sessionStarts = pgTable(
  "session_starts",
  {
    ownerUserId: text().notNull(),
    key: text().notNull(),
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    failure: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerUserId, table.key] }),
    index("session_starts_created_idx").on(table.createdAt),
  ],
);

/**
 * Which of each person's own logins their Claude and Codex sessions receive
 * (packages/domain/src/workbench/agent-logins.ts). No row = every login they have connected.
 */
export const userAgentLogins = pgTable("user_agent_logins", {
  userId: text().primaryKey(),
  selectedOnly: boolean().notNull().default(false),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Each person's pi setup (`mend connect pi`; pi-profile.ts in @mend/domain), one row per account.
 * The files ride the row as jsonb, like skills; `digest` is their tree digest, which a launch
 * compares with what the session's agent directory already holds.
 */
/**
 * The server-owned model catalog (docs/models-audit.md): one row per harness and model id, in the
 * order pickers show them. `efforts` null means the harness's own; one `is_default` per harness.
 * Seeded by migrations 0102 and 0109 (opencode) from `HARNESS_MODEL_SEED`; an operator edits the rows in place.
 */
export const harnessModels = pgTable(
  "harness_models",
  {
    harness: text().notNull(),
    id: text().notNull(),
    label: text().notNull(),
    isDefault: boolean().notNull().default(false),
    efforts: jsonb().$type<ReadonlyArray<EffortLevel> | null>(),
    position: integer().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.harness, table.id] }),
    uniqueIndex("harness_models_one_default_idx")
      .on(table.harness)
      .where(sql`${table.isDefault}`),
  ],
);

export const userPiProfiles = pgTable("user_pi_profiles", {
  userId: text().primaryKey(),
  files: jsonbArrayOf(PiProfileFile).notNull(),
  digest: text().notNull(),
  bytes: integer().notNull(),
  revision: integer().notNull().default(1),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Each person's agent memory per project (docs/adr/0009), one row per file: its path in the harness
 * home, its contents, and the session whose agent last wrote it (null for an import).
 */
export const agentMemoryFiles = pgTable(
  "agent_memory_files",
  {
    userId: text().notNull(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    path: text().notNull(),
    encoding: text().$type<"utf8" | "base64">().notNull(),
    contents: text().notNull(),
    digest: text().notNull(),
    bytes: integer().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedBySession: text(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.projectId, table.path] })],
);

/** Every memory file Mend replaced or deleted, by digest: the base a merge reads, and an undo. */
export const agentMemoryVersions = pgTable(
  "agent_memory_versions",
  {
    userId: text().notNull(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    path: text().notNull(),
    digest: text().notNull(),
    encoding: text().$type<"utf8" | "base64">().notNull(),
    contents: text().notNull(),
    savedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** The only copy of some lines: the cap of twenty per file never takes it (0108). */
    pinned: boolean().notNull().default(false),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.projectId, table.path, table.digest],
    }),
  ],
);

/**
 * What `mend memory import` last imported from one checkout on one machine (`source`), per file:
 * the shared version the next import from there merges against. Contents for text, null for a
 * binary file, whose digest is all a comparison needs.
 */
export const agentMemoryImportBases = pgTable(
  "agent_memory_import_bases",
  {
    userId: text().notNull(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    source: text().notNull(),
    path: text().notNull(),
    digest: text().notNull(),
    encoding: text().$type<"utf8" | "base64">().notNull(),
    contents: text(),
    importedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.projectId, table.source, table.path],
    }),
  ],
);

/**
 * Whose memory a worktree's capture-mode harness home holds (docs/adr/0009): settled, and the
 * last launch's hand-over pending until a capture of its epoch is the head. Outlives the session
 * rows.
 */
export const agentMemoryHomes = pgTable("agent_memory_homes", {
  worktreeId: text()
    .$type<WorktreeId>()
    .primaryKey()
    .references(() => worktrees.id, { onDelete: "cascade" }),
  userId: text(),
  sessionId: text(),
  workspaceId: text(),
  pendingUserId: text(),
  pendingSessionId: text(),
  pendingWorkspaceId: text(),
  pendingEpoch: bigint({ mode: "number" }),
  pendingN: integer(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const userDotfiles = pgTable("user_dotfiles", {
  userId: text().primaryKey(),
  repository: jsonbOf(DotfilesRepository),
  /** "Start my agents after install.sh" (docs/adr/0016, decision 11); off by default. */
  startAgentsAfterInstall: boolean().notNull().default(false),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Each person's secret files (docs/adr/0010-secret-files.md), one row per path: the content is
 * sealed at rest with the machine's secrets key (`@mend/store` SecretCipher, as project secrets
 * are) and never returned by any API. The launch read is `sealedForLaunch`, decrypted once per
 * launch and written into the executor's own home.
 */
export const userSecretFiles = pgTable(
  "user_secret_files",
  {
    id: text().$type<SecretFileId>().primaryKey(),
    userId: text().notNull(),
    /** Home-relative POSIX path (`validateSecretFilePath`). */
    path: text().notNull(),
    /** The file's bytes as base64, sealed. */
    sealedContents: text().notNull(),
    bytes: integer().notNull(),
    revision: integer().notNull().default(1),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("user_secret_files_user_id_path_key").on(table.userId, table.path)],
);

/**
 * Each person's saved layouts of a workspace's tiles (ADR 0026, "Layouts"; migration 0231): the
 * account's, shown in every workspace of every organization. `layout` is a `TileLayout`, version
 * inside; a name is unique for the person ignoring case.
 */
export const userSavedLayouts = pgTable(
  "user_saved_layouts",
  {
    id: text().$type<SavedLayoutId>().primaryKey(),
    userId: text().notNull(),
    name: text().notNull(),
    layout: jsonbOf(TileLayout).notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("user_saved_layouts_user_name_key").on(table.userId, sql`lower(${table.name})`),
  ],
);

/**
 * A person's own MCP servers (migration 0212). Secret values are sealed together in
 * `sealedSecrets`; only `McpServersRepo.forLaunch` and `savedOf` read them.
 */
export const mcpServers = pgTable("mcp_servers", {
  id: text().$type<McpServerId>().primaryKey(),
  scope: text().$type<"person">().notNull().default("person"),
  userId: text(),
  organizationId: text()
    .$type<OrganizationId>()
    .references(() => organizations.id, { onDelete: "cascade" }),
  name: text().notNull(),
  transport: jsonbOf(McpStoredTransport).notNull(),
  secretNames: jsonbArrayOf(Schema.String).notNull().default([]),
  sealedSecrets: text(),
  enabled: boolean().notNull().default(true),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  /** SecretCipher of Claude's `mcpOAuth` entry as Claude wrote it (migration 0213). */
  sealedSignIn: text(),
  /** The entry's key in Claude's file, `<name>|<hash>`, kept as Claude wrote it. */
  signInKey: text(),
  signInExpiresAt: timestamp({ mode: "date", withTimezone: true }),
  signInObservedAt: timestamp({ mode: "date", withTimezone: true }),
  /** The last Forget, URL or transport change: a post from a process started before it loses. */
  signInResetAt: timestamp({ mode: "date", withTimezone: true }),
});

/**
 * Skill libraries — user-scoped (identity, like dotfiles) and project-scoped
 * bundles of agent instruction files. The files ride the row as jsonb; the
 * launch path materializes them into the session's harness home. Per-scope
 * name uniqueness is enforced by partial unique indexes in the migration.
 */
export const skills = pgTable("skills", {
  id: text().$type<SkillId>().primaryKey(),
  scope: text().$type<"user" | "project">().notNull(),
  ownerUserId: text(),
  projectId: text()
    .$type<ProjectId>()
    .references(() => projects.id, { onDelete: "cascade" }),
  name: text().notNull(),
  description: text().notNull().default(""),
  files: jsonbArrayOf(SkillFile).notNull().default([]),
  revision: integer().notNull().default(1),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const projectLinks = pgTable(
  "project_links",
  {
    id: text().$type<ProjectLinkId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    linkedProjectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    worktreeName: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("project_links_project_id_name_key").on(table.projectId, table.name),
    unique("project_links_project_id_linked_key").on(table.projectId, table.linkedProjectId),
  ],
);

export const projectMounts = pgTable(
  "project_mounts",
  {
    id: text().$type<ProjectMountId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    hostPath: text().notNull(),
    readOnly: boolean().notNull().default(true),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("project_mounts_project_id_name_key").on(table.projectId, table.name),
    unique("project_mounts_project_id_host_path_key").on(table.projectId, table.hostPath),
  ],
);

/**
 * Project-owned, explicitly NON-SECRET environment variables
 * (the project-environment plan in git history): plaintext by design, read as one snapshot at each
 * fresh workspace launch, inherited by every process the platform starts in that workspace. Stable
 * IDs make rename an atomic update; the integer row revision drives stale-write checks.
 */
export const projectEnvironmentVariables = pgTable(
  "project_environment_variables",
  {
    id: text().$type<ProjectEnvironmentVariableId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    value: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("project_environment_variables_project_id_name_key").on(table.projectId, table.name),
  ],
);

/**
 * Project-owned SECRET environment variables (the project-environment plan in git history, "Scope
 * expansion"): the value is sealed at rest with the machine's secrets key (`@mend/store`
 * SecretCipher) and never returned by any API; launch decrypts once and hands the set to Sealant's
 * transient secret channel. Same stable-ID / integer-revision discipline as the plaintext set.
 */
export const projectSecrets = pgTable(
  "project_secrets",
  {
    id: text().$type<ProjectSecretId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    sealedValue: text().notNull(),
    revision: integer().notNull().default(1),
    // Direct (the value reaches the environment) or Brokered (migration 0243): then the binding
    // and the placeholder the workspace holds instead are both set.
    delivery: text().$type<"direct" | "brokered">().notNull().default("direct"),
    brokeredBinding: jsonbOf(BrokeredSecretBinding),
    placeholder: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("project_secrets_project_id_name_key").on(table.projectId, table.name)],
);

/**
 * Cluster bindings (`.plans/cluster-env-sources.md`): the NAME of a Kubernetes Secret/ConfigMap
 * in the platform's workspaces namespace, resolved by the Sealant worker at each fresh launch.
 * Deliberately no value column — Mend never learns the bound object's keys or values. Same
 * project-row lock / aggregate-revision / pointer-event discipline as the other two env kinds.
 */
export const projectClusterBindings = pgTable(
  "project_cluster_bindings",
  {
    id: text().$type<ProjectClusterBindingId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text().$type<ClusterBindingKind>().notNull(),
    objectName: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("project_cluster_bindings_project_id_kind_object_name_key").on(
      table.projectId,
      table.kind,
      table.objectName,
    ),
  ],
);

export const referenceRepos = pgTable(
  "reference_repos",
  {
    id: text().$type<ReferenceId>().primaryKey(),
    name: text().notNull(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    createdByUserId: text(),
    originUrl: text().notNull(),
    path: text().notNull().unique(),
    pinnedRef: text(),
    headSha: text().$type<Sha>(),
    refreshedAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("reference_repos_organization_name_key").on(table.organizationId, table.name)],
);

/**
 * A Mend-managed directory owned by an organization (docs/adr/0003-organizations-and-tenancy.md),
 * replacing host mounts for everyone but the operator. Names are unique within the organization.
 */
export const folders = pgTable(
  "folders",
  {
    id: text().$type<FolderId>().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    name: text().notNull(),
    path: text().notNull().unique(),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    createdByUserId: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("folders_organization_name_key").on(table.organizationId, table.name)],
);

/** A project's selection of an organization folder, with its mount name and write mode. */
export const projectFolders = pgTable(
  "project_folders",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    folderId: text()
      .$type<FolderId>()
      .notNull()
      .references(() => folders.id, { onDelete: "restrict" }),
    name: text().notNull(),
    readOnly: boolean().notNull().default(true),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.folderId] }),
    unique("project_folders_project_name_key").on(table.projectId, table.name),
  ],
);

export const projectReferences = pgTable(
  "project_references",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    referenceId: text()
      .$type<ReferenceId>()
      .notNull()
      .references(() => referenceRepos.id, { onDelete: "cascade" }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.referenceId] })],
);

/**
 * An organization's own values (docs/adr/0003-organizations-and-tenancy.md). The workspace image is
 * its starting image, a copy of the server's taken at creation (migration 0230, docs/adr/0025); the
 * automation columns are stored for the old web app and read by no session.
 */
export const organizationSettings = pgTable("organization_settings", {
  organizationId: text()
    .$type<OrganizationId>()
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  workspaceImage: jsonbOf(WorkspaceImage).notNull(),
  autoTour: boolean(),
  autoSuggest: boolean(),
  autoName: boolean(),
  autoLand: boolean(),
  backgroundSessions: boolean(),
  /** Where the organization's new sessions run; null follows the server's default. */
  sessionRuntime: text().$type<"docker" | "host-vm" | "boat">(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  key: text().primaryKey(),
  value: jsonbOf(MendSettings).notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const inferenceCalls = pgTable("inference_calls", {
  id: text().$type<InferenceCallId>().primaryKey(),
  context: text().$type<InferenceContext>().notNull(),
  tool: text().$type<InferenceToolName>(),
  input: jsonb().$type<unknown>().notNull(),
  output: jsonb().$type<unknown>().notNull(),
  occurredAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * A paired device's long-lived bearer token. Only the sha256 hex of the token is
 * kept; the token itself is shown to the claimer once and never again. Revoking
 * stamps `revoked_at` — the row stays as the record that the device existed.
 * `user` is better-auth's table, so the reference lives in the migration only.
 *
 * An access key (docs/adr/0023-access-keys.md) is a row of `kind = 'access_key'`: it alone has an
 * organization and may expire, and its hash is of the secret after `mak_<id>_`.
 */
export const deviceTokens = pgTable(
  "device_tokens",
  {
    id: text().primaryKey(),
    userId: text().notNull(),
    name: text().notNull(),
    platform: text().notNull(),
    tokenHash: text().notNull().unique(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp({ mode: "date", withTimezone: true }),
    revokedAt: timestamp({ mode: "date", withTimezone: true }),
    kind: text().$type<"device" | "access_key">().notNull().default("device"),
    organizationId: text()
      .$type<OrganizationId>()
      .references(() => organizations.id, { onDelete: "cascade" }),
    expiresAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    index("device_tokens_user_created_idx").on(table.userId, table.createdAt),
    index("device_tokens_access_keys_idx")
      .on(table.userId, table.createdAt)
      .where(sql`kind = 'access_key'`),
  ],
);

/**
 * Per-session capability for the NETWORK session channel (Kubernetes): the sha256 of the
 * bearer token a workspace presents instead of opening `/run/mend/mend.sock`. No FK: hot-pool
 * ids are minted before their session row exists and become the session id at claim.
 */
export const sessionChannelTokens = pgTable(
  "session_channel_tokens",
  {
    // One row per token (0083): a session holds one per launch, never one overwriting another.
    tokenHash: text().primaryKey(),
    sessionId: text().notNull(),
    // The physical executor the token was issued for: its create's idempotency key (0083).
    launchId: text().notNull(),
    // Null: the launch's own token. Else one person's token in that launch (docs/adr/0016,
    // decision 4; 0113): the shim and the helper sign and act as this account.
    accountId: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    index("session_channel_tokens_session_idx").on(table.sessionId),
    index("session_channel_tokens_launch_idx").on(table.launchId),
  ],
);

/**
 * One upgrade ticket (docs/adr/0004, "Upgrade tickets"): thirty seconds, one account, one target,
 * that target's exact parameters. Only the hash is stored, and spending a ticket deletes its row.
 * `credential` names the sign-in or the paired device that minted it (`session:<id>`,
 * `device:<id>`): a ticket is worth nothing once that credential is gone.
 */
export const upgradeTickets = pgTable(
  "upgrade_tickets",
  {
    tokenHash: text().primaryKey(),
    userId: text().notNull(),
    target: text().notNull(),
    scope: text().notNull(),
    credential: text(),
    projectOrganizationId: text().$type<OrganizationId>(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("upgrade_tickets_expires_at_idx").on(table.expiresAt)],
);

/**
 * One short-lived pairing code, single use: claiming stamps `claimed_at` and
 * mints a device token for the code's owner.
 */
export const pairingCodes = pgTable(
  "pairing_codes",
  {
    id: text().primaryKey(),
    userId: text().notNull(),
    code: text().notNull().unique(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    claimedAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("pairing_codes_user_created_idx").on(table.userId, table.createdAt)],
);

/**
 * One CLI authorize request — pairing with the direction reversed: the CLI
 * (unauthenticated, holding only the device code) asks, a signed-in browser
 * approves, and the CLI's next poll mints its device token. Only the device
 * code's sha256 is stored; `user_code` is what the browser shows the human.
 */
export const cliAuthRequests = pgTable("cli_auth_requests", {
  id: text().primaryKey(),
  deviceCodeHash: text().notNull().unique(),
  userCode: text().notNull().unique(),
  name: text().notNull(),
  /** Which client asked (`cli`, `vscode`, `desktop`); null when an older client opened it. */
  client: text(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
  approvedBy: text(),
  deniedAt: timestamp({ mode: "date", withTimezone: true }),
  collectedAt: timestamp({ mode: "date", withTimezone: true }),
});

/**
 * An organization's Slack app (docs/adr/0006-slack.md): one per organization, and a Slack workspace
 * (`team_id`) belongs to at most one organization on the instance. Both tokens are sealed with
 * `SecretCipher` before they reach this table. `web_origin` is the origin the owner connected
 * from, and every link Mend posts into Slack is built from it.
 */
export const slackInstalls = pgTable(
  "slack_installs",
  {
    organizationId: text()
      .$type<OrganizationId>()
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    teamId: text().notNull(),
    teamName: text().notNull(),
    botUserId: text().notNull(),
    appId: text().notNull(),
    sealedAppToken: text().notNull(),
    sealedBotToken: text().notNull(),
    webOrigin: text().notNull(),
    defaultHarness: text().notNull().default("claude"),
    showAgentMessages: boolean().notNull().default(true),
    showDiffs: boolean().notNull().default(false),
    externalChannels: boolean().notNull().default(false),
    // "Land automatically" (0064, docs/adr/0007-landing.md).
    landAutomatically: boolean().notNull().default(true),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    installedByUserId: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("slack_installs_team_id_key").on(table.teamId),
    unique("slack_installs_organization_team_key").on(table.organizationId, table.teamId),
  ],
);

/**
 * Boat keys (SLNT-790): which sealant Boat account holds whose key. sealant keeps the key sealed;
 * this table never sees it. A row with no `ownerUserId` is the organization's key; one with an
 * `ownerUserId` will be that person's own key in the organization (SLNT-797), so each owner has at
 * most one. A Boat launch names the account of the launching person's key, else the
 * organization's, else none (the server's).
 */
export const boatKeys = pgTable(
  "boat_keys",
  {
    id: text().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
    ownerUserId: text(),
    sealantBoatAccountId: text().notNull(),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    connectedByUserId: text().notNull(),
    connectedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    keyReplacedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    unique("boat_keys_sealant_boat_account_key").on(table.sealantBoatAccountId),
    uniqueIndex("boat_keys_organization_key")
      .on(table.organizationId)
      .where(sql`${table.ownerUserId} IS NULL`),
    uniqueIndex("boat_keys_person_key")
      .on(table.organizationId, table.ownerUserId)
      .where(sql`${table.ownerUserId} IS NOT NULL`),
  ],
);

/**
 * One Slack user in one Slack workspace, joined to one Mend account in the install's organization.
 * Each side links once per workspace. Removing the install or the membership removes the link.
 */
export const slackLinks = pgTable(
  "slack_links",
  {
    organizationId: text().$type<OrganizationId>().notNull(),
    teamId: text().notNull(),
    slackUserId: text().notNull(),
    // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
    userId: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.slackUserId] }),
    unique("slack_links_team_user_key").on(table.teamId, table.userId),
    foreignKey({
      name: "slack_links_install_fkey",
      columns: [table.organizationId, table.teamId],
      foreignColumns: [slackInstalls.organizationId, slackInstalls.teamId],
    }).onDelete("cascade"),
    foreignKey({
      name: "slack_links_member_fkey",
      columns: [table.organizationId, table.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * A single-use link code, valid for ten minutes. Only its sha256 is stored. `request` is the
 * mention that asked, which runs once the link is made.
 */
export const slackLinkCodes = pgTable(
  "slack_link_codes",
  {
    codeHash: text().primaryKey(),
    teamId: text()
      .notNull()
      .references(() => slackInstalls.teamId, { onDelete: "cascade" }),
    slackUserId: text().notNull(),
    request: jsonbOf(SlackPendingMention).notNull(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    usedAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("slack_link_codes_expires_at_idx").on(table.expiresAt)],
);

/** A channel's default project, set with `@mend settings` by any member of the channel. */
export const slackChannelDefaults = pgTable(
  "slack_channel_defaults",
  {
    teamId: text()
      .notNull()
      .references(() => slackInstalls.teamId, { onDelete: "cascade" }),
    channelId: text().notNull(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    setByUserId: text().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.channelId] })],
);

/** A person's default project for Slack, set in Mend under Settings → Slack. */
export const slackUserDefaults = pgTable("slack_user_defaults", {
  // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
  userId: text().primaryKey(),
  projectId: text()
    .$type<ProjectId>()
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * The Slack thread a session reports to. A thread holds many sessions, and a mention in it follows
 * up the most recent one. `request_ts` is the mention that started the session, and `status_ts`
 * the status message Mend edits in place (null until it is posted).
 */
export const slackThreads = pgTable(
  "slack_threads",
  {
    sessionId: text()
      .$type<SessionId>()
      .primaryKey()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    teamId: text().notNull(),
    channelId: text().notNull(),
    threadTs: text().notNull(),
    requestTs: text().notNull(),
    statusTs: text(),
    /** Who asked, in Slack. */
    slackUserId: text().notNull(),
    projectSource: text().$type<SlackProjectSource>().notNull(),
    /** A Slack Connect channel: only status and links, unless the install says otherwise. */
    external: boolean().notNull().default(true),
    /** The state and the status line the status message last showed. */
    reportedState: text().$type<SlackSessionState>(),
    reportedStatus: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("slack_threads_thread_idx").on(
      table.teamId,
      table.channelId,
      table.threadTs,
      table.createdAt.desc(),
    ),
  ],
);

/** Durable proof file delivery, independent of the ordinary reporter's claimed replies. */
export const slackProofDeliveries = pgTable(
  "slack_proof_deliveries",
  {
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    artifactId: text().$type<ProofArtifactId>().notNull(),
    slackFileId: text(),
    uploadUrl: text(),
    state: text()
      .$type<"reserved" | "uploaded" | "shared" | "withheld" | "failed">()
      .notNull()
      .default("reserved"),
    messageTs: text(),
    errorCode: text(),
    attempts: integer().notNull().default(0),
    completionStartedAt: timestamp({ mode: "date", withTimezone: true }),
    replyStartedAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.artifactId] })],
);

/** A reply the thread reporter posted, by key: the first worker to insert the key posts it. */
export const slackThreadPosts = pgTable(
  "slack_thread_posts",
  {
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => slackThreads.sessionId, { onDelete: "cascade" }),
    key: text().notNull(),
    postedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.key] })],
);

/** A Slack event some worker has claimed. The first claim acts; old claims are swept by age. */
export const slackEventClaims = pgTable(
  "slack_event_claims",
  {
    eventId: text().primaryKey(),
    teamId: text().notNull(),
    claimedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("slack_event_claims_claimed_at_idx").on(table.claimedAt)],
);

export const contextSnapshots = pgTable("context_snapshots", {
  id: text().$type<ContextSnapshotId>().primaryKey(),
  packName: text(),
  items: jsonb()
    .$type<ReadonlyArray<ContextItem>>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: text().$type<SessionId>().primaryKey(),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    /** The set the session runs in; `worktreeId` is the set's first repository's worktree. */
    worktreeSetId: text()
      .$type<WorktreeSetId>()
      .notNull()
      .references(() => worktreeSets.id, { onDelete: "cascade" }),
    /** The set's root, mirrored; null while the set is one checkout. */
    rootWorktreeId: text()
      .$type<WorktreeId>()
      .references(() => worktrees.id, { onDelete: "set null" }),
    harness: text().notNull(),
    /** The model and effort the session was started with, as the server resolved them (0101). */
    model: text(),
    effort: text().$type<EffortLevel>(),
    providerSessionId: text(),
    historyRevision: bigint({ mode: "number" }).notNull().default(0),
    label: text(),
    /** Mirror of the worktree row's `directory` (pre-worktree readers). */
    worktree: text().notNull(),
    /** Mirror of the worktree row's `branch`. */
    branch: text().notNull(),
    /** Mirror of the worktree row's `base_sha`. */
    baseSha: text().$type<Sha>().notNull(),
    /** Mirror of the worktree row's `base_ref`; null only for pre-column rows. */
    baseRef: text(),
    contextSnapshotId: text()
      .$type<ContextSnapshotId>()
      .references(() => contextSnapshots.id, { onDelete: "set null" }),
    referenceMounts: jsonb()
      .$type<ReadonlyArray<SessionReferenceMount>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    extraMounts: jsonb()
      .$type<ReadonlyArray<SessionExtraMount>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sealantRunId: text().$type<SealantRunId>(),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>(),
    sealantSessionId: text(),
    workspaceExpiresAt: timestamp({ mode: "date", withTimezone: true }),
    workspaceTtlRenewedAt: timestamp({ mode: "date", withTimezone: true }),
    workspaceTtlRenewalFailedAt: timestamp({
      mode: "date",
      withTimezone: true,
    }),
    workspaceTtlRenewalError: text(),
    /** Mode-switch backfill bookkeeping: how far the native transcript is ingested. */
    nativeIngestCursor: jsonb().$type<NativeIngestCursor | null>(),
    /** How the session's agent runs (SLNT-1235, `SessionMode`); null before any launch. */
    mode: text().$type<SessionMode>(),
    // The image this session actually launched with — stamped at launch, never rewritten by a
    // later project-setting change. NULL for sessions from before the column (or not launched).
    workspaceImage: jsonbOf(WorkspaceImage),
    // The dotfiles this session actually launched with — stamped at launch, same contract as
    // workspaceImage above.
    dotfiles: jsonbOf(SessionDotfiles),
    // Which Boat key the session's workspace was created on (0220); NULL off Boat.
    boatKey: text().$type<BoatKeyChoice>(),
    // Requested compute placement for this session (0245, ADR 0030): server or paired node.
    requestedPlacement: jsonbOf(ComputePlacementTarget),
    // Paired compute node hosting the session's current workspace (0245, ADR 0030).
    executorNodeId: text(),
    executorNodeName: text(),
    executorNodeRuntime: text().$type<ComputeNodeRuntime>(),
    // Who provisioned the session — whose dotfiles apply. NULL for pre-column rows.
    ownerUserId: text(),
    // Where it was started from (0062): Mend's own surfaces, or a mention in Slack.
    origin: text().$type<SessionOrigin>().notNull().default("mend"),
    // Automatic landing for this session alone (0064): null follows the project and Settings.
    autoLand: boolean(),
    purpose: text().$type<SessionPurpose>(),
    // Shared control (0060): both set while the owner lets others steer, both null otherwise.
    sharedControlEnabledByUserId: text(),
    sharedControlEnabledAt: timestamp({ mode: "date", withTimezone: true }),
    // When shared control was first turned on, never cleared (0116, docs/adr/0016 decision 9).
    sharedControlEverAt: timestamp({ mode: "date", withTimezone: true }),
    // The people holding shared control one by one (0228, docs/adr/0026 decision 7): a mirror of
    // `session_shared_control`'s granted rows, written in the same transaction, so every rule
    // that reads a session reads who may steer it.
    sharedControlUserIds: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // Null until settle classifies it (0050); false = a dead end the dashboard hides.
    hasTranscript: boolean(),
    // The idle stop's claim (0072): set when Mend stops an idle protocol agent, null on reopen.
    idleStoppedAt: timestamp({ mode: "date", withTimezone: true }),
    // A client last attached to, left, typed into or watched one of its terminals (0215): the
    // terminal idle stop's clock on Boat.
    terminalActiveAt: timestamp({ mode: "date", withTimezone: true }),
    // The summary a stop asked for (0216): every settle writes it until the session runs again.
    stopSummary: text(),
    // Capture mode (0075): the executor's last flush answer as Mend observed it, and a drain under
    // way — the durable intent a restart takes up again (docs/adr/0002, "Stop drains, then
    // terminates").
    capturePending: integer(),
    capturePendingBytes: bigint({ mode: "number" }),
    captureRefused: integer(),
    captureRegisteredAt: timestamp({ mode: "date", withTimezone: true }),
    captureObservedAt: timestamp({ mode: "date", withTimezone: true }),
    captureDrain: text().$type<CaptureDrainReason>(),
    captureDrainRequestedAt: timestamp({ mode: "date", withTimezone: true }),
    captureDrainProgressAt: timestamp({ mode: "date", withTimezone: true }),
    captureNotSavedAt: timestamp({ mode: "date", withTimezone: true }),
    // Why the last final flush did not complete, as sealantd said (0077).
    captureIncompleteReason: text(),
    // What sealantd named behind it: the snap's error, the first unreadable path (0078).
    captureIncompleteDetail: text(),
    // A running executor whose snaps are failing: since when, and sealantd's error (0078).
    captureFailingSince: timestamp({ mode: "date", withTimezone: true }),
    captureFailingError: text(),
    // A capture step the executor reported past its bound: what, since when, how long, its
    // bound (0093).
    captureOverdueStep: text(),
    captureOverdueSince: timestamp({ mode: "date", withTimezone: true }),
    captureOverdueRunningMs: bigint({ mode: "number" }),
    captureOverdueBoundMs: bigint({ mode: "number" }),
    // The owner discarded what the executor had not saved: when, and who (0078).
    captureDiscardedAt: timestamp({ mode: "date", withTimezone: true }),
    captureDiscardedBy: text(),
    // The harness a relaunch resumes with once its drain has terminated the old executor (0077).
    captureDrainResume: text(),
    // The executor a final flush was sent to: it admits nothing more (0077).
    captureFinalWorkspaceId: text(),
    // The executor that said its final flush completed, when Mend observed it, and at which
    // chain position (0079).
    captureSavedWorkspaceId: text(),
    captureSavedAt: timestamp({ mode: "date", withTimezone: true }),
    captureSavedN: integer(),
    captureSavedEpoch: bigint({ mode: "number" }),
    // The latest answer of an executor that said it held unsaved work: which executor, when Mend
    // took it, and its words (0084). Taken after a save, it revokes that save.
    captureUnsavedWorkspaceId: text(),
    captureUnsavedAt: timestamp({ mode: "date", withTimezone: true }),
    captureUnsavedDetail: text(),
    // Where in its own history the executor made the last answer this session took (its
    // `origin`, 0088): what orders the queue reading above against the executor's seal.
    captureObservedPosition: jsonb().$type<CapturePosition>(),
    // The current executor's runtime identity (`details().runtime.resourceId`, 0081).
    executorResourceId: text(),
    // The idempotency key of an executor create not yet answered on the row (0082).
    executorCreateKey: text(),
    // The current executor's launch identity — its create's idempotency key, what its channel
    // token and its `final_seal.executor` name (0083).
    executorLaunchId: text(),
    // When the current executor started: what the platform's cap counts from (0075).
    executorStartedAt: timestamp({ mode: "date", withTimezone: true }),
    // Removal asked while the workspace was up; the row goes once it has (0075).
    removalRequestedAt: timestamp({ mode: "date", withTimezone: true }),
    status: text().$type<SessionStatus>().notNull().default("starting"),
    // Where the latest write of a live status falls, in one sequence shared by every session
    // (0134): the insert's `starting` and every `running` or `waiting` after it take the next one.
    liveMark: bigint({ mode: "number" })
      .notNull()
      .default(sql`nextval('session_live_marks')`),
    summary: text(),
    lastSeenSequence: bigint({ mode: "bigint" }).notNull().default(0n),
    recordHistoryComplete: boolean().notNull().default(false),
    startedAt: timestamp({ mode: "date", withTimezone: true }),
    settledAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("agent_sessions_project_idx").on(table.projectId, table.createdAt),
    index("agent_sessions_status_idx").on(table.status),
    index("agent_sessions_worktree_idx").on(table.worktreeId, table.createdAt),
    index("agent_sessions_worktree_set_idx").on(table.worktreeSetId, table.createdAt),
    index("agent_sessions_project_owner_idx").on(
      table.projectId,
      table.ownerUserId,
      table.createdAt.desc(),
    ),
    // Who created a workspace: the row naming it under a launch of its own (0114).
    index("agent_sessions_executor_workspace_idx")
      .on(table.sealantWorkspaceId)
      .where(sql`${table.executorLaunchId} IS NOT NULL`),
  ],
);

export const sessionRuns = pgTable(
  "session_runs",
  {
    sealantRunId: text().$type<SealantRunId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    ordinal: integer().notNull(),
    harness: text().notNull(),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>().notNull(),
    sealantSessionId: text(),
    status: text().$type<SessionStatus>().notNull(),
    summary: text(),
    lastSeenSequence: bigint({ mode: "bigint" }).notNull().default(0n),
    // Safe project-environment launch manifest: aggregate revision + name-sorted variable NAMES
    // (never values, never hashes). Both NULL = explicit legacy/unknown, never inferred.
    environmentRevision: integer(),
    environmentVariableNames: jsonb().$type<ReadonlyArray<string>>(),
    secretRevision: integer(),
    secretNames: jsonb().$type<ReadonlyArray<string>>(),
    // Cluster-binding launch manifest: aggregate revision + `kind/objectName` strings + the
    // workspace ServiceAccount name. All NULL = explicit legacy/unknown, never inferred.
    clusterBindingRevision: integer(),
    clusterBindingNames: jsonb().$type<ReadonlyArray<string>>(),
    clusterServiceAccount: text(),
    startedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("session_runs_session_id_ordinal_key").on(table.sessionId, table.ordinal),
    index("session_runs_session_idx").on(table.sessionId, table.ordinal),
    uniqueIndex("session_runs_one_active_idx")
      .on(table.sessionId)
      .where(sql`${table.settledAt} IS NULL`),
  ],
);

export const services = pgTable(
  "services",
  {
    id: text().$type<ServiceId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    name: text().notNull(),
    declarationSource: text().$type<ServiceDeclarationSource>().notNull(),
    workspacePort: integer().notNull(),
    transport: text().$type<ServiceTransport>().notNull().default("tcp"),
    browserScheme: text().$type<NonNullable<ServiceBrowserScheme>>(),
    bindAddresses: jsonb().$type<ReadonlyArray<string>>(),
    preferredHostPort: integer(),
    currentAttemptId: text().$type<SessionProcessId>(),
    currentForwardId: text().$type<ServiceForwardId>(),
    attemptHistoryComplete: boolean().notNull().default(true),
    forwardHistoryComplete: boolean().notNull().default(true),
    observationHistoryComplete: boolean().notNull().default(true),
    // Who started it, recorded in a person executor only (docs/adr/0016, decision 1; 0113): a
    // restart runs as them. Null: the session's owner, as before.
    startedBy: text(),
    /** The Host a preview's requests carry (docs/adr/0017, delivery 9; 0143). */
    hostPolicy: text().$type<ServiceHostPolicy>().notNull().default("rewrite"),
    /** Where it listens: the workspace's loopback, or a port Docker publishes (0143). */
    address: text().$type<ServiceAddress>().notNull().default("loopback"),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("services_session_created_idx").on(table.sessionId, table.createdAt)],
);

export const sessionProcesses = pgTable(
  "session_processes",
  {
    id: text().$type<SessionProcessId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>().notNull(),
    sealantSessionId: text(),
    sealantRunId: text().$type<SealantRunId>(),
    launchCorrelationId: text(),
    serviceId: text()
      .$type<ServiceId>()
      .references(() => services.id, { onDelete: "set null" }),
    attemptOrdinal: integer(),
    kind: text().$type<SessionProcessKind>().notNull(),
    harness: text(),
    providerSessionId: text(),
    /** agent-protocol rows: persisted adapter options a rehydrate or relaunch reopens with. */
    protocolOptions: jsonb().$type<ProtocolLaunchOptions | null>(),
    /** Next pipe-output sequence after the last newline-boundary projection. */
    protocolOutputSeq: bigint({ mode: "bigint" }).notNull().default(0n),
    label: text(),
    argv: jsonb()
      .$type<ReadonlyArray<string>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text().$type<SessionProcessStatus>().notNull().default("starting"),
    exitCode: integer(),
    workspacePort: integer(),
    protocol: text().$type<"tcp" | "udp">().notNull().default("tcp"),
    hostPort: integer(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** When the process's record first carried output; null until then (0095). */
    firstOutputAt: timestamp({ mode: "date", withTimezone: true }),
    /** When a probe first saw this Service attempt answer on its port; null until then (0139). */
    reachedAt: timestamp({ mode: "date", withTimezone: true }),
    exitedAt: timestamp({ mode: "date", withTimezone: true }),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** The account whose Linux user the process runs as (docs/adr/0016); null: root (0117). */
    runsAs: text(),
    /** agent-pty rows: why the agent waits, as its hooks reported it; null otherwise (0132). */
    waiting: jsonb().$type<typeof AgentWait.Encoded | null>(),
    /**
     * Service attempts: the directory, the recipe's own environment and the readiness rule it was
     * launched with, which a restart replays; null on other kinds and older rows (0143).
     */
    launchCwd: text().$type<RepoRelativePath>(),
    launchEnv: jsonb().$type<RecipeEnv>(),
    launchReady: jsonb().$type<RecipeReady>(),
    /** The session dependencies it was started with, bound again at a restart; null: none. */
    launchDepends: jsonb().$type<ReadonlyArray<ServiceDependency>>(),
  },
  (table) => [
    index("session_processes_session_idx").on(table.sessionId, table.createdAt),
    index("session_processes_service_created_idx").on(table.serviceId, table.createdAt),
    uniqueIndex("session_processes_service_ordinal_idx")
      .on(table.serviceId, table.attemptOrdinal)
      .where(sql`${table.serviceId} IS NOT NULL AND ${table.attemptOrdinal} IS NOT NULL`),
    uniqueIndex("session_processes_one_live_service_attempt_idx")
      .on(table.serviceId)
      .where(
        sql`${table.serviceId} IS NOT NULL AND ${table.attemptOrdinal} IS NOT NULL AND ${table.exitedAt} IS NULL`,
      ),
    uniqueIndex("session_processes_launch_correlation_idx")
      .on(table.launchCorrelationId)
      .where(sql`${table.launchCorrelationId} IS NOT NULL`),
    // Live rows are workspace leases — the reap path queries by workspace.
    index("session_processes_live_idx")
      .on(table.sealantWorkspaceId)
      .where(sql`${table.exitedAt} IS NULL`),
  ],
);

export const agentTurns = pgTable(
  "agent_turns",
  {
    id: text().$type<AgentTurnId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    /** Null only for an imported turn (`imported`), which no process ran (0222). */
    processId: text()
      .$type<SessionProcessId>()
      .references(() => sessionProcesses.id, { onDelete: "cascade" }),
    /** Came with a conversation the person imported (0222, SLNT-895): never run or billed here. */
    imported: boolean().notNull().default(false),
    ordinal: integer().notNull(),
    bornHistoryRevision: bigint({ mode: "number" }).notNull().default(0),
    withdrawnHistoryRevision: bigint({ mode: "number" }),
    withdrawnByOperationId: text(),
    author: text(),
    /** `request` (sent by Mend) or `harness` (opened by the agent itself); 0105. */
    origin: text().$type<AgentTurnOrigin>().notNull().default("request"),
    selection: jsonb().$type<TurnSelection>(),
    input: text().notNull(),
    mergeBack: jsonbOf(Schema.Array(MergeBackContext)).notNull().default([]),
    status: text().$type<AgentTurnStatus>().notNull().default("queued"),
    providerTurnId: text(),
    /** Idempotency correlation for a system-authored follow-up turn. */
    launchCorrelationId: text(),
    /**
     * The W3C trace context the turn was accepted in (`{ traceparent, tracestate? }`, 0244):
     * dispatch, delivery and completion continue it. Read as untrusted (`spanOfCarrier`).
     */
    traceContext: jsonb(),
    error: text(),
    usage: jsonb().$type<AgentTurnUsage>(),
    // What the request asked for (0064, docs/adr/0007-landing.md); CHECKed as a pair.
    intent: text().$type<RequestIntent>(),
    intentSource: text().$type<RequestIntentSource>(),
    // Automatic landing's claim and decision (0065, docs/adr/0007-landing.md). `landingId` is a
    // FK to change_landings ON DELETE SET NULL, declared in the migration.
    landingClaimedAt: timestamp({ mode: "date", withTimezone: true }),
    landing: text().$type<TurnLanding>(),
    landingId: text().$type<ChangeLandingId>(),
    // Whose login the turn ran on (0107, docs/adr/0013-whoever-sends-a-turn-pays.md).
    // `billedUserId` is a FK to "user"(id) ON DELETE RESTRICT, declared in the migration.
    billedUserId: text(),
    billedAccountId: text(),
    billedAccountName: text(),
    // Why a turn on a login with an endpoint could not connect (0211, docs/adr/0018 decision 11).
    unreachable: text().$type<UnreachableCause>(),
    // The workspace reached its memory limit during the turn (0236, SLNT-1233).
    memoryLimit: jsonb().$type<MemoryLimitHit>(),
    // The dispatch that claimed the turn (0168): only it moves the turn while it is unsent.
    dispatchAttemptId: uuid().$type<DispatchAttemptId>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ mode: "date", withTimezone: true }),
    endedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    unique("agent_turns_session_ordinal_key").on(table.sessionId, table.ordinal),
    uniqueIndex("agent_turns_session_provider_key")
      .on(table.sessionId, table.providerTurnId)
      .where(sql`${table.providerTurnId} IS NOT NULL`),
    uniqueIndex("agent_turns_session_correlation_key")
      .on(table.sessionId, table.launchCorrelationId)
      .where(sql`${table.launchCorrelationId} IS NOT NULL`),
    uniqueIndex("agent_turns_one_running_process_idx")
      .on(table.processId)
      .where(sql`${table.status} = 'running'`),
    index("agent_turns_session_created_idx").on(table.sessionId, table.ordinal),
    index("agent_turns_process_status_idx").on(table.processId, table.status, table.ordinal),
  ],
);

/**
 * How many of a workspace's out-of-memory kills Mend has said in its session (0236, SLNT-1233):
 * the workspace's own count only grows, so a look that reads more says the difference once.
 */
export const workspaceMemoryKills = pgTable(
  "workspace_memory_kills",
  {
    sealantWorkspaceId: text().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    kills: integer().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("workspace_memory_kills_session_idx").on(table.sessionId)],
);

export const agentTurnSteers = pgTable(
  "agent_turn_steers",
  {
    id: uuid().$type<AgentTurnSteerId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    processId: text()
      .$type<SessionProcessId>()
      .notNull()
      .references(() => sessionProcesses.id, { onDelete: "cascade" }),
    turnId: text()
      .$type<AgentTurnId>()
      .notNull()
      .references(() => agentTurns.id, { onDelete: "cascade" }),
    author: text().notNull(),
    ordinal: integer().notNull(),
    selection: jsonb().$type<TurnSelection>(),
    input: text().notNull(),
    delivery: jsonb().$type<AgentTurnSteerDelivery>().notNull(),
    queuedTurnId: text()
      .$type<AgentTurnId>()
      .references(() => agentTurns.id),
    clientSteerId: uuid(),
    /** When the agent took the words into its turn (migration 0235); null until it did. */
    takenAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("agent_turn_steers_turn_ordinal_key").on(table.turnId, table.ordinal),
    unique("agent_turn_steers_author_client_key").on(table.author, table.clientSteerId),
    index("agent_turn_steers_session_idx").on(table.sessionId, table.turnId, table.ordinal),
    index("agent_turn_steers_process_idx").on(table.processId),
  ],
);

export const agentProtocolControlJournal = pgTable(
  "agent_protocol_control_journal",
  {
    processId: text()
      .$type<SessionProcessId>()
      .notNull()
      .references(() => sessionProcesses.id, { onDelete: "cascade" }),
    ordinal: integer().notNull(),
    controlId: text().notNull(),
    providerTurnId: text().notNull(),
    afterOutputLine: integer().notNull(),
    action: text().$type<AgentProtocolControl["action"]>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.processId, table.ordinal] }),
    unique("agent_protocol_control_journal_control_key").on(
      table.processId,
      table.controlId,
      table.action,
    ),
  ],
);

export const agentItems = pgTable(
  "agent_items",
  {
    id: text().$type<AgentItemId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    /** Null only for an item of an imported turn (0222). */
    processId: text()
      .$type<SessionProcessId>()
      .references(() => sessionProcesses.id, { onDelete: "cascade" }),
    turnId: text()
      .$type<AgentTurnId>()
      .notNull()
      .references(() => agentTurns.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    providerItemId: text().notNull(),
    /** Pipe output position of the latest applied provider event for replay deduplication. */
    providerOutputProcessId: text().$type<SessionProcessId>().notNull(),
    providerOutputSeq: bigint({ mode: "bigint" }).notNull(),
    providerEventIndex: integer().notNull(),
    kind: text().$type<AgentItemKind>().notNull(),
    status: text().$type<AgentItemStatus>().notNull(),
    title: text(),
    text: text(),
    data: jsonb().$type<unknown>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("agent_items_session_seq_key").on(table.sessionId, table.seq),
    // Per process, not per session: a fresh process (thread/resume falling back to thread/start)
    // may reuse provider item ids and must not overwrite the previous process's items.
    unique("agent_items_process_provider_key").on(table.processId, table.providerItemId),
    index("agent_items_session_seq_idx").on(table.sessionId, table.seq),
    index("agent_items_turn_seq_idx").on(table.turnId, table.seq),
  ],
);

export const proofArtifacts = pgTable(
  "proof_artifacts",
  {
    id: text().$type<ProofArtifactId>().primaryKey(),
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    worktreeId: text().$type<WorktreeId>().notNull(),
    projectId: text().$type<ProjectId>().notNull(),
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "set null" }),
    turnId: text()
      .$type<AgentTurnId>()
      .references(() => agentTurns.id, { onDelete: "set null" }),
    callKey: text(),
    title: text().notNull(),
    caption: text().notNull(),
    source: jsonbOf(ProofSource).notNull(),
    capture: jsonbOf(ProofCapture).notNull(),
    launch: text(),
    differences: text(),
    observedFrom: timestamp({ mode: "date", withTimezone: true }).notNull(),
    observedTo: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("proof_artifacts_session_call_key").on(table.sessionId, table.callKey),
    index("proof_artifacts_change_idx").on(table.changeId),
  ],
);

export const sessionPages = pgTable(
  "session_pages",
  {
    id: text().$type<PageId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    callKey: text().notNull(),
    accountId: text(),
    title: text().notNull(),
    height: integer().notNull(),
    html: text().notNull(),
    sha256: text().notNull(),
    bytes: integer().notNull(),
    publishedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("session_pages_session_call_key").on(table.sessionId, table.callKey),
    index("session_pages_session_published_idx").on(table.sessionId, table.publishedAt),
  ],
);

/**
 * A session's screen in one workspace (docs/adr/0020): its display, held from the session's first
 * launch there until `releasedAt`, the live process, and who holds the input.
 */
export const screens = pgTable(
  "screens",
  {
    id: text().$type<ScreenId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    workspaceId: text().$type<SealantWorkspaceId>().notNull(),
    display: integer().notNull(),
    processId: text()
      .$type<SessionProcessId>()
      .references(() => sessionProcesses.id, { onDelete: "set null" }),
    life: jsonbOf(ScreenLife).notNull(),
    input: jsonbOf(ScreenInput).notNull(),
    /** The seq of the screen's latest log entry; the next takes the one after (0152). */
    lastSeq: integer().notNull().default(0),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("screens_workspace_display_idx")
      .on(table.workspaceId, table.display)
      .where(sql`${table.releasedAt} IS NULL`),
    uniqueIndex("screens_session_held_idx")
      .on(table.sessionId)
      .where(sql`${table.releasedAt} IS NULL`),
    index("screens_session_created_idx").on(table.sessionId, table.createdAt),
  ],
);

/** A screen's log (docs/adr/0020): append-only but for a frame's state, a stream per screen. */
export const screenLog = pgTable(
  "screen_log",
  {
    screenId: text()
      .$type<ScreenId>()
      .notNull()
      .references(() => screens.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    at: timestamp({ mode: "date", withTimezone: true }).notNull(),
    actor: jsonbOf(ScreenActor).notNull(),
    body: jsonbOf(ScreenLogBody).notNull(),
    frameId: text().$type<ScreenFrameId>(),
    frameDigest: text().$type<FrameDigest>(),
    frameState: text().$type<"stored" | "expired" | "missing">(),
    /** ObservedAfter: the worktree's latest checkpoint when the entry was written. */
    checkpointId: text()
      .$type<CheckpointId>()
      .references(() => checkpoints.id, { onDelete: "set null" }),
  },
  (table) => [primaryKey({ columns: [table.screenId, table.seq] })],
);

/** A screen tool call's durable claim: its arguments' hash, never their typed text. */
export const screenCalls = pgTable(
  "screen_calls",
  {
    screenId: text()
      .$type<ScreenId>()
      .notNull()
      .references(() => screens.id, { onDelete: "cascade" }),
    callKey: text().notNull(),
    argsSha256: text().notNull(),
    /** Null while the call is open. */
    outcome: text().$type<ScreenCallOutcome>(),
    logSeq: integer(),
    claimedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.screenId, table.callKey] }),
    foreignKey({
      columns: [table.screenId, table.logSeq],
      foreignColumns: [screenLog.screenId, screenLog.seq],
    }),
    index("screen_calls_open_idx")
      .on(table.screenId)
      .where(sql`${table.outcome} IS NULL`),
  ],
);

export const agentRequests = pgTable(
  "agent_requests",
  {
    id: text().$type<AgentRequestId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    processId: text()
      .$type<SessionProcessId>()
      .notNull()
      .references(() => sessionProcesses.id, { onDelete: "cascade" }),
    turnId: text()
      .$type<AgentTurnId>()
      .notNull()
      .references(() => agentTurns.id, { onDelete: "cascade" }),
    kind: text().$type<AgentRequestKind>().notNull(),
    providerRequestId: text().notNull(),
    providerItemId: text(),
    title: text(),
    detail: jsonb().$type<unknown>(),
    questions: jsonb().$type<ReadonlyArray<AgentInputQuestion>>(),
    status: text().$type<AgentRequestStatus>().notNull().default("pending"),
    decision: text().$type<AgentApprovalDecision>(),
    decidedBy: text(),
    answers: jsonb().$type<AgentInputAnswers>(),
    /** Internal delivery state for crash-safe provider responses. */
    responseDelivery: text()
      .$type<"none" | "sending" | "delivered" | "failed">()
      .notNull()
      .default("none"),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    unique("agent_requests_process_provider_key").on(table.processId, table.providerRequestId),
    index("agent_requests_session_status_idx").on(table.sessionId, table.status, table.createdAt),
    index("agent_requests_process_status_idx").on(table.processId, table.status),
  ],
);

export const serviceForwards = pgTable(
  "service_forwards",
  {
    id: text().$type<ServiceForwardId>().primaryKey(),
    serviceId: text()
      .$type<ServiceId>()
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    sealantWorkspaceId: text().$type<SealantWorkspaceId>().notNull(),
    preferredHostPort: integer(),
    hostPort: integer(),
    boundAddresses: jsonb().$type<ReadonlyArray<string>>(),
    state: text().$type<ServiceForwardState>().notNull().default("binding"),
    error: text(),
    supersedesForwardId: text().$type<ServiceForwardId>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    boundAt: timestamp({ mode: "date", withTimezone: true }),
    closedAt: timestamp({ mode: "date", withTimezone: true }),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("service_forwards_service_created_idx").on(table.serviceId, table.createdAt),
    index("service_forwards_workspace_state_idx").on(table.sealantWorkspaceId, table.state),
  ],
);

export const serviceObservations = pgTable(
  "service_observations",
  {
    id: text().$type<ServiceObservationId>().primaryKey(),
    serviceId: text()
      .$type<ServiceId>()
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    forwardId: text()
      .$type<ServiceForwardId>()
      .notNull()
      .references(() => serviceForwards.id, { onDelete: "cascade" }),
    state: text().$type<ServiceTargetState>().notNull(),
    source: text().$type<ServiceObservationSource>().notNull(),
    error: text(),
    httpStatus: integer(),
    firstObservedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    lastObservedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("service_observations_service_observed_idx").on(table.serviceId, table.lastObservedAt),
    index("service_observations_forward_observed_idx").on(table.forwardId, table.lastObservedAt),
  ],
);

export const previewPreparations = pgTable(
  "preview_preparations",
  {
    turnId: text()
      .$type<AgentTurnId>()
      .primaryKey()
      .references(() => agentTurns.id, { onDelete: "cascade" }),
    sessionId: text().$type<SessionId>().notNull(),
    worktreeId: text().$type<WorktreeId>().notNull(),
    state: text().$type<PreviewPreparationStateColumn>().notNull(),
    reason: text(),
    note: text().$type<PreviewPreparationNote>(),
    serviceName: text(),
    previewId: text()
      .$type<PreviewId>()
      .references(() => previews.id, { onDelete: "set null" }),
    startId: text(),
    phase: text().$type<PreviewPhase>(),
    claimId: uuid().notNull(),
    claimedAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    leaseUntil: timestamp({ mode: "date", withTimezone: true }).notNull(),
    decidedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    index("preview_preparations_worktree_idx").on(table.worktreeId, table.decidedAt.desc()),
    index("preview_preparations_session_idx").on(table.sessionId),
    uniqueIndex("preview_preparations_one_start_idx")
      .on(table.worktreeId, table.serviceName)
      .where(sql`${table.state} = 'starting'`),
  ],
);

export type PreviewPreparationStateColumn =
  | "claimed"
  | "starting"
  | "skipped"
  | "superseded"
  | "no-change"
  | "not-captured"
  | "no-preview"
  | "session-ended"
  | "stopped"
  | "refused"
  | "running"
  | "started";

/** At most one `running` row per site, whatever its fingerprint (ADR 0017, decision 4). */
export const setupRuns = pgTable(
  "setup_runs",
  {
    siteKey: text().notNull(),
    fingerprint: text().notNull(),
    // A removed worktree takes its stamps with it: a new checkout at the same path starts bare.
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    state: text().$type<"running" | "done" | "failed">().notNull(),
    claimId: uuid().notNull(),
    // Where the run's processes are, so a later claimant can stop them once its lease lapses.
    workspaceId: text().notNull(),
    runsAs: text(),
    claimedAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    leaseUntil: timestamp({ mode: "date", withTimezone: true }).notNull(),
    finishedAt: timestamp({ mode: "date", withTimezone: true }),
    exitCode: integer(),
    outputTail: text(),
  },
  (table) => [
    primaryKey({ columns: [table.siteKey, table.fingerprint] }),
    uniqueIndex("setup_runs_one_running_idx")
      .on(table.siteKey)
      .where(sql`${table.state} = 'running'`),
    index("setup_runs_worktree_idx").on(table.worktreeId),
    index("setup_runs_running_workspace_idx")
      .on(table.workspaceId)
      .where(sql`${table.state} = 'running'`),
  ],
);

/**
 * Every remote git operation a workspace routed through the transport shim
 * (docs/GIT-ACCESS.md): the host opened the authenticated connection, so the
 * host records it. `refUpdates` carries the push's ref commands when the
 * pack stream offered them cheaply; a null exit code is an op still running
 * (or one whose end was lost to a restart).
 */
export const sessionGitOps = pgTable(
  "session_git_ops",
  {
    id: text().$type<SessionGitOpId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    projectId: text().$type<ProjectId>().notNull(),
    host: text().notNull(),
    port: integer(),
    kind: text().$type<GitTransportKind>().notNull(),
    command: text().notNull(),
    authMode: text().$type<RecordedGitAuthMode>().notNull(),
    refUpdates: jsonb().$type<ReadonlyArray<string>>(),
    exitCode: integer(),
    startedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [index("session_git_ops_session_idx").on(table.sessionId, table.startedAt)],
);

export const projectServiceRecipes = pgTable(
  "project_service_recipes",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    command: text(),
    port: integer().notNull(),
    protocol: text().$type<"tcp" | "udp">().notNull().default("tcp"),
    browserScheme: text().$type<"http" | "https">(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.name] })],
);

/**
 * One change per worktree (plan §5.6); git owns the diff, this row the identity.
 * Physically still named `worktree_changes` after the 0046 rename; the pre-rename
 * constraint names (`session_changes_pkey` etc.) are historical.
 */
export const worktreeChanges = pgTable("worktree_changes", {
  id: text().$type<ChangeId>().primaryKey(),
  projectId: text()
    .$type<ProjectId>()
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  worktreeId: text()
    .$type<WorktreeId>()
    .notNull()
    .unique("worktree_changes_worktree_id_key")
    .references(() => worktrees.id, { onDelete: "cascade" }),
  /** Last contributing session — a maintained mirror for pre-worktree clients. */
  sessionId: text()
    .$type<SessionId>()
    .references(() => agentSessions.id, { onDelete: "set null" }),
  branch: text().notNull(),
  baseSha: text().$type<Sha>().notNull(),
  headSha: text().$type<Sha>(),
  /**
   * How many files the change has against its base, counted when the engine last refreshed
   * `headSha` (0226), so a list can say whether a change has files without reading the worktree.
   * Null until a head was counted.
   */
  fileCount: integer(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * The repositories a session holds beside its own worktree (docs/adr/0011): each a worktree of
 * another project at `/workspace/repos/<name>`, with the state of its arrival and how it is saved.
 */
export const sessionRepositories = pgTable(
  "session_repositories",
  {
    id: text().$type<SessionRepositoryId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    name: text().notNull(),
    path: text().notNull(),
    branch: text().notNull(),
    baseSha: text().$type<Sha>().notNull(),
    baseRef: text(),
    state: text().$type<SessionRepositoryState>().notNull().default("adding"),
    error: text(),
    capture: text().$type<SessionRepositoryCapture>().notNull(),
    source: text().$type<SessionRepositorySource>().notNull(),
    addedByUserId: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    unique("session_repositories_session_name_key").on(table.sessionId, table.name),
    unique("session_repositories_session_worktree_key").on(table.sessionId, table.worktreeId),
    index("session_repositories_worktree_idx").on(table.worktreeId),
  ],
);

export const followUps = pgTable(
  "follow_ups",
  {
    id: text().$type<FollowUpId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    reviewSliceId: text().$type<ReviewSliceId>(),
    checkpointAId: text().$type<CheckpointId>(),
    checkpointBId: text().$type<CheckpointId>(),
    diffDigest: text().$type<DiffDigest>(),
    commentIds: jsonb()
      .$type<ReadonlyArray<ReviewCommentId>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    idempotencyKey: text(),
    instruction: text().notNull(),
    status: text().$type<FollowUpStatus>().notNull().default("pending"),
    deliveryProcessId: text()
      .$type<SessionProcessId>()
      .references(() => sessionProcesses.id, { onDelete: "set null" }),
    deliverySealantRunId: text().$type<SealantRunId>(),
    deliveryError: text(),
    deliveryStartedAt: timestamp({ mode: "date", withTimezone: true }),
    /** Internal claim token and renewable lease; clients observe status, never ownership. */
    deliveryAttemptId: text(),
    deliveryLeaseExpiresAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp({ mode: "date", withTimezone: true }),
    /**
     * Who sent the comments (0232); null on follow-ups from before it that started no turn. A FK
     * to "user"(id) ON DELETE SET NULL, declared in the migration.
     */
    requestedBy: text(),
  },
  (table) => [
    index("follow_ups_session_idx").on(table.sessionId, table.createdAt),
    index("follow_ups_change_requester_idx").on(table.changeId, table.requestedBy, table.createdAt),
    uniqueIndex("follow_ups_session_key_idx")
      .on(table.sessionId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ],
);

export const reviewComments = pgTable(
  "review_comments",
  {
    id: text().$type<ReviewCommentId>().primaryKey(),
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    file: text(),
    line: integer(),
    authorKind: text().$type<CommentAuthor>().notNull(),
    authorName: text().notNull(),
    body: text().notNull(),
    state: text().$type<CommentState>().notNull().default("open"),
    sentToSessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "set null" }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    endLine: integer(),
    evidence: jsonbArrayOf(RecordLink)
      .notNull()
      .default(sql`'[]'::jsonb`),
    kind: text().$type<CommentKind>().notNull().default("note"),
    suggestion: text(),
    anchor: jsonbOf(ReviewCommentAnchor),
    /**
     * The comment a reply hangs under, one level deep (0232); null on a comment. A self-reference,
     * ON DELETE CASCADE, declared in the migration.
     */
    parentId: text().$type<ReviewCommentId>(),
  },
  (table) => [
    index("review_comments_change_idx").on(table.changeId, table.createdAt),
    index("review_comments_parent_idx")
      .on(table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
  ],
);

export const changeTours = pgTable("change_tours", {
  id: text().primaryKey(),
  changeId: text()
    .$type<ChangeId>()
    .notNull()
    .unique()
    .references(() => worktreeChanges.id, { onDelete: "cascade" }),
  /** Which conversation's record composed the tour (attribution); null after that session is deleted. */
  sessionId: text()
    .$type<SessionId>()
    .references(() => agentSessions.id, { onDelete: "set null" }),
  summary: text().notNull(),
  approach: text(),
  stops: jsonbArrayOf(TourStop).notNull(),
  diffDigest: text().notNull(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const changePasses = pgTable(
  "change_passes",
  {
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    kind: text().$type<PassKind>().notNull(),
    status: text().$type<PassStatus>().notNull(),
    detail: text(),
    findings: integer(),
    startedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.changeId, table.kind] })],
);

/** The diff of a change review prep last queued each pass for (`ChangePassesRepo.recordPrep`). */
export const changeReviewPreps = pgTable(
  "change_review_preps",
  {
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    kind: text().$type<PassKind>().notNull(),
    diffDigest: text().notNull(),
    preparedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.changeId, table.kind] })],
);

export const checkpoints = pgTable(
  "checkpoints",
  {
    id: text().$type<CheckpointId>().primaryKey(),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    /**
     * Provenance: the conversation whose activity triggered the snapshot. Null for
     * worktree-level triggers and after the triggering session is deleted — the chain
     * belongs to the worktree, so a deleted conversation must not sever it.
     */
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "set null" }),
    /** Position in the worktree's chain, dense from 0. */
    ordinal: integer().notNull(),
    /** Position across the worktree's set: one moment has one, whichever worktrees it took. */
    setOrdinal: integer().notNull(),
    ref: text().notNull(),
    sha: text().$type<Sha>().notNull(),
    sealantRunId: text()
      .$type<SealantRunId>()
      .references(() => sessionRuns.sealantRunId, { onDelete: "set null" }),
    seq: bigint({ mode: "bigint" }).notNull().default(0n),
    trigger: text().$type<CheckpointTrigger>().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Capture mode: the registered capture this checkpoint came from (ADR-0002); NULL co-located. */
    captureId: text().references(() => captures.id, { onDelete: "set null" }),
    /**
     * Taken during a Stop from the Stop's own flush (`CheckpointSource`, 0122): which reading, the
     * capture it reported and when Mend received it. NULL: observed for the checkpoint itself.
     */
    sourceKind: text().$type<CheckpointSourceKind>(),
    sourceCaptureN: integer(),
    sourceObservedAt: timestamp({ mode: "date", withTimezone: true }),
    /**
     * The conversation turn whose end this checkpoint was taken for (SLNT-1263, 0241); NULL for
     * every other checkpoint. Not a reference: a turn's row may go with its history, the chain
     * stays.
     */
    turnId: text().$type<AgentTurnId>(),
    /** Why Mend can't say a turn's checkpoint holds exactly that turn's files; NULL when it can. */
    unconfirmed: text().$type<CheckpointUnconfirmed>(),
  },
  (table) => [
    uniqueIndex("checkpoints_worktree_ordinal_idx").on(table.worktreeId, table.ordinal),
    uniqueIndex("checkpoints_worktree_set_ordinal_idx").on(table.worktreeId, table.setOrdinal),
    index("checkpoints_worktree_created_idx").on(table.worktreeId, table.createdAt),
    index("checkpoints_session_idx").on(table.sessionId, table.seq),
    index("checkpoints_session_created_idx").on(table.sessionId, table.createdAt),
  ],
);

/**
 * Going back to a checkpoint (SLNT-1259): who put the worktree's files back to `target`, the
 * checkpoint Mend saved of the files just before, and the one it took once they were back. The
 * ordinals stay when a checkpoint row goes, so the conversation can still say which it was.
 */
export const checkpointRestores = pgTable(
  "checkpoint_restores",
  {
    id: text().$type<CheckpointRestoreId>().primaryKey(),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    /** The session the person went back from; null once it is deleted. */
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "set null" }),
    actorId: text().notNull(),
    targetCheckpointId: text()
      .$type<CheckpointId>()
      .references(() => checkpoints.id, { onDelete: "set null" }),
    targetOrdinal: integer().notNull(),
    savedCheckpointId: text()
      .$type<CheckpointId>()
      .references(() => checkpoints.id, { onDelete: "set null" }),
    savedOrdinal: integer().notNull(),
    resultCheckpointId: text()
      .$type<CheckpointId>()
      .references(() => checkpoints.id, { onDelete: "set null" }),
    resultOrdinal: integer().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("checkpoint_restores_worktree_idx").on(table.worktreeId, table.createdAt)],
);

/**
 * The note each session in the worktree owes its agent after a restore: it rides ahead of the
 * next message a person sends that session. `carrier` names what carried it (a turn's id, or a
 * terminal message's key) and stays null while the note waits.
 */
export const checkpointRestoreNotes = pgTable(
  "checkpoint_restore_notes",
  {
    restoreId: text()
      .$type<CheckpointRestoreId>()
      .notNull()
      .references(() => checkpointRestores.id, { onDelete: "cascade" }),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    carrier: text(),
    deliveredAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.restoreId, table.sessionId] }),
    index("checkpoint_restore_notes_session_idx").on(table.sessionId, table.carrier),
  ],
);

/**
 * One landing of a change (docs/adr/0007-landing.md, "What Mend records and shows"): the
 * checkpoint landed, the commit Mend wrote, what was pushed where, the pull request as `gh` last
 * reported it, and how it ended. The session and checkpoint go null when they are removed, so the
 * record of a push outlives them; the pull request's four columns are set together or not at all.
 */
export const changeLandings = pgTable(
  "change_landings",
  {
    id: text().$type<ChangeLandingId>().primaryKey(),
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    sessionId: text()
      .$type<SessionId>()
      .references(() => agentSessions.id, { onDelete: "set null" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    checkpointId: text()
      .$type<CheckpointId>()
      .references(() => checkpoints.id, { onDelete: "set null" }),
    checkpointRef: text(),
    checkpointSha: text().$type<Sha>(),
    commitSha: text().$type<Sha>(),
    remoteBranch: text().notNull(),
    pushedSha: text().$type<Sha>(),
    // Made with `--no-pr` or a named `--branch` (0227): never moves where later landings push.
    oneOff: boolean().notNull().default(false),
    trigger: text().$type<LandingTrigger>().notNull(),
    pullRequestNumber: integer(),
    pullRequestUrl: text(),
    pullRequestState: text().$type<PullRequestState>(),
    // Its title as `gh` last reported it (0104); null on rows recorded before.
    pullRequestTitle: text(),
    prObservedAt: timestamp({ mode: "date", withTimezone: true }),
    // GitHub last said it can't merge without someone resolving a conflict (0263).
    prConflict: boolean().notNull().default(false),
    // The pull request's head is in another repository, and whose (0069): an adopted fork pull
    // request, which Mend never updates.
    prCrossRepository: boolean().notNull().default(false),
    prHeadOwner: text(),
    outcome: text().$type<LandingOutcome>().notNull(),
    message: text(),
    // FK to "user"(id) ON DELETE RESTRICT, declared in the migration: the owner who landed.
    userId: text().notNull(),
    // The tour whose summary Mend last wrote into this landing's pull request after the tour
    // completed (0066): the claim that makes each tour update a pull request once.
    describedTourId: text(),
    // Shared by the landings of one worktree's repositories made together (0263).
    togetherId: text(),
    // The Linear issue the pull request's body names, and how (0263); set together or not at all.
    issueKey: text(),
    issueRelation: text().$type<IssueRelation>(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("change_landings_change_created_idx").on(table.changeId, table.createdAt.desc()),
    index("change_landings_session_idx").on(table.sessionId, table.createdAt),
    // A project's lists read each change's newest pull request (0104).
    index("change_landings_project_pull_request_idx")
      .on(table.projectId, table.changeId, table.createdAt.desc())
      .where(sql`pull_request_number IS NOT NULL`),
  ],
);

export const reviewSlices = pgTable(
  "review_slices",
  {
    id: text().$type<ReviewSliceId>().primaryKey(),
    changeId: text()
      .$type<ChangeId>()
      .notNull()
      .references(() => worktreeChanges.id, { onDelete: "cascade" }),
    checkpointAId: text()
      .$type<CheckpointId>()
      .notNull()
      .references(() => checkpoints.id, { onDelete: "cascade" }),
    checkpointBId: text()
      .$type<CheckpointId>()
      .notNull()
      .references(() => checkpoints.id, { onDelete: "cascade" }),
    diffDigest: text().$type<DiffDigest>().notNull(),
    idempotencyKey: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("review_slices_change_key_idx").on(table.changeId, table.idempotencyKey),
    index("review_slices_change_created_idx").on(table.changeId, table.createdAt),
  ],
);

export type AgentTurnRow = typeof agentTurns.$inferSelect;
export type AgentItemRow = typeof agentItems.$inferSelect;
export type AgentRequestRow = typeof agentRequests.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type ChangeRow = typeof changes.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type BriefRow = typeof briefs.$inferSelect;
export type BriefVersionRow = typeof briefVersions.$inferSelect;
export type ReviewQuestionRow = typeof reviewQuestions.$inferSelect;
export type BriefCommentRow = typeof briefComments.$inferSelect;
export type ProjectMountRow = typeof projectMounts.$inferSelect;
export type ReferenceRepoRow = typeof referenceRepos.$inferSelect;
export type ProjectReferenceRow = typeof projectReferences.$inferSelect;
export type SettingsRow = typeof settings.$inferSelect;
export type InferenceCallRow = typeof inferenceCalls.$inferSelect;
export type DeviceTokenRow = typeof deviceTokens.$inferSelect;
export type PairingCodeRow = typeof pairingCodes.$inferSelect;
export type CliAuthRequestRow = typeof cliAuthRequests.$inferSelect;
export type ContextSnapshotRow = typeof contextSnapshots.$inferSelect;
export type AgentSessionRow = typeof agentSessions.$inferSelect;
export type WorktreeRow = typeof worktrees.$inferSelect;
export type SessionRunRow = typeof sessionRuns.$inferSelect;
export type WorktreeChangeRow = typeof worktreeChanges.$inferSelect;
export type FollowUpRow = typeof followUps.$inferSelect;
export type ReviewCommentRow = typeof reviewComments.$inferSelect;
export type ReviewSliceRow = typeof reviewSlices.$inferSelect;
export type ChangeTourRow = typeof changeTours.$inferSelect;
export type ChangePassRow = typeof changePasses.$inferSelect;
export type CheckpointRow = typeof checkpoints.$inferSelect;

// ─── Capture store (docs/adr/0002-session-capture-store.md) ─────────────────

export type CaptureKind = "auto" | "turn" | "checkpoint" | "suspend" | "final";
export type CaptureGitFsck = "verified" | "failed" | "unverified";
export type PackClass = "git" | "workspace" | "bulk";
export type PackState = "uploaded" | "verified" | "live" | "retired";
export type CaptureSummaryState = "claimed" | "observed";

/** Who holds a worktree; `epoch` is the fencing token every executor call carries. */
export const worktreeLeases = pgTable("worktree_leases", {
  worktreeId: text()
    .$type<WorktreeId>()
    .primaryKey()
    .references(() => worktrees.id, { onDelete: "cascade" }),
  executorId: text(),
  /** The physical launch the lease is bound to (0085); NULL for `mend:` and older claims. */
  launchId: text(),
  epoch: bigint({ mode: "number" }).notNull().default(0),
  /** NULL = never claimed; in the past = released or expired. */
  expiresAt: timestamp({ mode: "date", withTimezone: true }),
});

/** The chain head: the only pointer that means "truth". `head_n` is -1 before capture 0. */
export const worktreeChain = pgTable("worktree_chain", {
  worktreeId: text().$type<WorktreeId>().primaryKey(),
  headCapture: text(),
  headN: integer().notNull().default(-1),
  headEpoch: bigint({ mode: "number" }).notNull().default(0),
  /**
   * Bumped by every register for each chain whose objects it names and by retention when it
   * condemns this chain's objects; each writes only while it still reads what it read.
   */
  guard: bigint({ mode: "number" }).notNull().default(0),
  orphaned: boolean().notNull().default(false),
});

/**
 * Objects retention condemned (key → owning worktree): `deletedAt` null while their bytes may
 * still be going, set once they are gone. Permanent: a register naming a key here is refused for
 * good (cross-repo decision 6); the content comes back only under a new key.
 */
export const captureTombstones = pgTable(
  "capture_tombstones",
  {
    key: text().primaryKey(),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktreeChain.worktreeId, { onDelete: "cascade" }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [index("capture_tombstones_worktree_idx").on(table.worktreeId)],
);

/**
 * A retention pass's hold on a key it condemned (migration 0080): from the condemnation until the
 * pass has deleted the bytes and settled the tombstone. While one is live, no register brings the
 * key back.
 */
export const captureDeletionClaims = pgTable(
  "capture_deletion_claims",
  {
    key: text()
      .notNull()
      .references(() => captureTombstones.key, { onDelete: "cascade" }),
    token: text().notNull(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.key, table.token] }),
    index("capture_deletion_claims_token_idx").on(table.token),
  ],
);

/**
 * The `final_seal` a registered capture carried (migration 0080): sealantd's word that the final
 * flush of `executorId` under `epoch` completed. One per worktree and epoch.
 */
export const captureSeals = pgTable(
  "capture_seals",
  {
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    epoch: bigint({ mode: "number" }).notNull(),
    executorId: text().notNull(),
    captureId: text().notNull(),
    n: integer().notNull(),
    sealedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Where sealantd stamped the seal in its own order, when it did (0087). */
    bootId: text(),
    bootGeneration: bigint({ mode: "number" }),
    observation: bigint({ mode: "number" }),
    /**
     * When every object the sealed capture names was last read back and found to be what its
     * name says, at a moment no upload URL for its epoch could still replace one (0089, review
     * 2026-09-28 (7) #8). Null: never, since the seal was recorded.
     */
    reverifiedAt: timestamp({ mode: "date", withTimezone: true }),
    /** Why the seal never stands again: a named object read back as other bytes (0089). */
    voidReason: text(),
    /**
     * Every `captures/<worktree>/<epoch>/` prefix holding an object the sealed capture names, its
     * own epoch among them (0092, cross-repo decision 31): the write authority it stands over.
     */
    scopes: jsonb().$type<ReadonlyArray<{ readonly worktreeId: string; readonly epoch: number }>>(),
  },
  (table) => [
    primaryKey({ columns: [table.worktreeId, table.epoch] }),
    index("capture_seals_executor_idx").on(table.worktreeId, table.executorId),
    index("capture_seals_scopes_idx").using("gin", table.scopes.op("jsonb_path_ops")),
  ],
);

/**
 * The SHA-256 every bytes-bound upload URL of a pack index (`packs/<sha>.idx`, the one capture
 * key whose name does not say its digest) was signed for, and until when one of them could still
 * be used (migration 0099, ADR 0002 decision 48). A seal never stands over an index a live
 * binding names other bytes for. Kept here, not in the server's memory, so a restart forgets none.
 */
export const captureBoundIndexes = pgTable(
  "capture_bound_indexes",
  {
    key: text().primaryKey(),
    sha256: text().notNull(),
    until: timestamp({ mode: "date", withTimezone: true }).notNull(),
  },
  (table) => [index("capture_bound_indexes_until").on(table.until)],
);

/**
 * What each executor launch listed in `plan.get`'s `upload_answers` (migration 0100): the answer
 * shapes it reads. Kept so a Mend restart answers a running executor as it did before.
 */
export const captureLaunchAnswers = pgTable(
  "capture_launch_answers",
  {
    launchId: text().primaryKey(),
    answers: jsonb().$type<ReadonlyArray<string>>().notNull(),
    notedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("capture_launch_answers_noted_at").on(table.notedAt)],
);

/**
 * Until when a pack index URL bound by the server before migration 0099, which kept its bindings
 * in memory, could still be used: one row, written by the migration when the database already
 * had worktrees. Seals wait the store's start window out until then.
 */
export const captureBoundIndexCutover = pgTable("capture_bound_index_cutover", {
  onlyRow: boolean().primaryKey().default(true),
  until: timestamp({ mode: "date", withTimezone: true }).notNull(),
});

/**
 * Until when an upload URL Mend handed out under one worktree epoch's prefix could still write
 * to the bucket (migration 0089, review 2026-09-28 (7) #8): the latest expiry of every PUT and
 * part URL minted for `captures/<worktree>/<epoch>/…`, recorded before the URL is handed out. On
 * a bucket that ignores `If-None-Match` (Garage) no seal of that epoch stands before it, and one
 * stands after it only once its objects are read back as what their names say. The row is also
 * the lock issuing authority and marking a seal re-verified serialize on (0091, cross-repo
 * decision 26): `expires_at` is null while no URL was handed out.
 */
export const capturePutAuthority = pgTable(
  "capture_put_authority",
  {
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    epoch: bigint({ mode: "number" }).notNull(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.worktreeId, table.epoch] })],
);

/**
 * What a physical executor answered about its capture (migration 0086), whichever session asked:
 * the latest completed final flush and the latest answer that said it held unsaved work.
 */
/** One kept unsaved answer of an executor, as `executor_capture_evidence.unsaved_answers` holds it. */
export interface StoredUnsavedAnswer {
  /** When Mend took it (ISO 8601); display only. */
  readonly at: string;
  readonly words: string;
  readonly position: CapturePosition | null;
}

export const executorCaptureEvidence = pgTable(
  "executor_capture_evidence",
  {
    workspaceId: text().primaryKey(),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    launchId: text(),
    savedAt: timestamp({ mode: "date", withTimezone: true }),
    savedN: integer(),
    savedEpoch: bigint({ mode: "number" }),
    unsavedAt: timestamp({ mode: "date", withTimezone: true }),
    unsavedDetail: text(),
    /** Where the executor made each kept answer (0087); what orders them, never `*_at`. */
    savedPosition: jsonb().$type<CapturePosition>(),
    unsavedPosition: jsonb().$type<CapturePosition>(),
    /**
     * Every unsaved answer no other kept one was made after (0090, cross-repo decision 25): an
     * antichain in the executor's own order, the latest received last. `unsaved_*` repeat the
     * latest received, for display.
     */
    unsavedAnswers: jsonb().$type<ReadonlyArray<StoredUnsavedAnswer>>().notNull().default([]),
    /** Bumped by every answer taken (0087): what a decision's compare-and-set reads. */
    version: bigint({ mode: "number" }).notNull().default(0),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("executor_capture_evidence_worktree_idx").on(table.worktreeId)],
);

/**
 * Answers asked of an executor and not yet published as its evidence (migration 0088, cross-repo
 * decision 18, review 2026-09-28 (7) #3): a row from the moment Mend asks until the answer is
 * published in the same transaction that deletes it, or until the ask comes back with no answer.
 * An answer that arrived and could not be published keeps its row (`unpublished`) until an answer
 * asked after it is published. While any row names an executor, its evidence is unknown: no seal
 * stands for it and nothing reads it saved — whichever engine process asks, across restarts.
 */
export const executorEvidenceFences = pgTable(
  "executor_evidence_fences",
  {
    ticket: bigserial({ mode: "number" }).primaryKey(),
    workspaceId: text().notNull(),
    /** The engine process that asked (one id per engine start). */
    holder: text().notNull(),
    /** An answer arrived and was not published: only a later answer's publication clears it. */
    unpublished: boolean().notNull().default(false),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("executor_evidence_fences_workspace_idx").on(table.workspaceId)],
);

/** One row per registered capture; `id` is the sha256 of the manifest bytes. */
export const captures = pgTable(
  "captures",
  {
    id: text().primaryKey(),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    n: integer().notNull(),
    parent: text(),
    epoch: bigint({ mode: "number" }).notNull(),
    seq: bigint({ mode: "bigint" }).notNull(),
    kind: text().$type<CaptureKind>().notNull(),
    manifestKey: text().notNull(),
    sections: jsonb().$type<unknown>().notNull().default({}),
    gitFsck: text().$type<CaptureGitFsck>().notNull().default("unverified"),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("captures_worktree_n_key").on(table.worktreeId, table.n)],
);

/** Pack lifecycle; the indirection compaction and retirement update. */
export const packs = pgTable(
  "packs",
  {
    id: text().primaryKey(),
    key: text().notNull().unique(),
    class: text().$type<PackClass>().notNull(),
    state: text().$type<PackState>().notNull().default("uploaded"),
    bytes: bigint({ mode: "number" }).notNull().default(0),
    worktreeId: text()
      .$type<WorktreeId>()
      .references(() => worktrees.id, { onDelete: "set null" }),
    epoch: bigint({ mode: "number" }),
    platform: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("packs_worktree_epoch_idx").on(table.worktreeId, table.epoch)],
);

/** The change summary an executor posted for a capture; `observed` once a runner recomputed it. */
export const captureSummaries = pgTable("capture_summaries", {
  captureId: text()
    .primaryKey()
    .references(() => captures.id, { onDelete: "cascade" }),
  worktreeId: text()
    .$type<WorktreeId>()
    .notNull()
    .references(() => worktrees.id, { onDelete: "cascade" }),
  key: text().notNull(),
  state: text().$type<CaptureSummaryState>().notNull().default("claimed"),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** A repository's refs, written only by Mend, moved by versioned compare-and-swap. */
export const storeRefs = pgTable(
  "store_refs",
  {
    repositoryId: text()
      .$type<ProjectRepositoryId>()
      .notNull()
      .references(() => projectRepositories.id, { onDelete: "cascade" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text().notNull(),
    sha: text().$type<Sha>().notNull(),
    version: integer().notNull().default(1),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.repositoryId, table.name] })],
);

export type CaptureRow = typeof captures.$inferSelect;
export type PackRow = typeof packs.$inferSelect;
export type CaptureSummaryRow = typeof captureSummaries.$inferSelect;
export type StoreRefRow = typeof storeRefs.$inferSelect;

export const userMessageSettings = pgTable("user_message_settings", {
  userId: text().primaryKey(),
  sendSteersRunningTurn: boolean().notNull().default(true),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** What settling a thread in T3 Code does for one person (`SettleSettings`); no row is the default. */
export const userSettleSettings = pgTable("user_settle_settings", {
  userId: text().primaryKey(),
  stopSessionOnSettle: boolean().notNull().default(true),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * A person's own automation switches (`PersonSettings`): plain values, nothing inherited
 * (docs/adr/0025-one-home-per-setting.md). No row is a person who never saved, with Mend's defaults;
 * migration 0229 wrote a row for every account that existed, with what it resolved to then.
 */
export const userAutomationSettings = pgTable("user_automation_settings", {
  userId: text().primaryKey(),
  autoTour: boolean().notNull().default(true),
  autoSuggest: boolean().notNull().default(true),
  autoName: boolean().notNull().default(true),
  autoLand: boolean().notNull().default(false),
  backgroundSessions: boolean().notNull().default(true),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** No row until this person first picks their colors. */
export const userAppearance = pgTable("user_appearance", {
  userId: text().primaryKey(),
  appearance: jsonbOf(AccountAppearance).notNull(),
});

/** A person's new-session defaults (`SessionDefaults`); no row means they chose nothing yet. */
export const userSessionDefaults = pgTable("user_session_defaults", {
  userId: text().primaryKey(),
  harness: text(),
  byHarness: jsonbOf(SessionDefaults.fields.byHarness).notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Default compute placement per user and optional paired device (0245, ADR 0030).
 * `deviceId = ""` holds the account-wide default; a non-empty `deviceId` overrides it for that
 * paired device.
 */
export const computePlacementPreferences = pgTable(
  "compute_placement_preferences",
  {
    userId: text().notNull(),
    deviceId: text().notNull().default(""),
    target: jsonbOf(ComputePlacementTarget).notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.deviceId] })],
);

export const sessionMessages = pgTable(
  "session_messages",
  {
    id: uuid().$type<SessionMessageId>().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    author: text().notNull(),
    clientMessageId: uuid().$type<ClientMessageId>(),
    queueRequested: boolean().notNull(),
    turnReason: text().$type<MessageTurnReason>(),
    turnId: text()
      .$type<AgentTurnId>()
      .references(() => agentTurns.id, { onDelete: "cascade" }),
    steerId: uuid()
      .$type<AgentTurnSteerId>()
      .references(() => agentTurnSteers.id, { onDelete: "cascade" }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("session_messages_author_client_key").on(table.author, table.clientMessageId),
    unique("session_messages_turn_key").on(table.turnId),
    unique("session_messages_steer_key").on(table.steerId),
    index("session_messages_session_idx").on(table.sessionId),
  ],
);

/** Personal Doppler token, encrypted with SecretCipher, never returned by HTTP. */
export const userDopplerConnections = pgTable("user_doppler_connections", {
  userId: text().primaryKey(),
  sealedToken: text().notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Mend's sealed copy of one of a person's GitHub logins (docs/adr/0028): the Sealant connected
 * account it came from, the GitHub login it names when known, and the token as `SecretCipher`
 * sealed it. One row per connected account.
 */
export const userGithubLogins = pgTable(
  "user_github_logins",
  {
    userId: text().notNull(),
    accountId: text().notNull(),
    login: text(),
    sealedToken: text().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.accountId] })],
);

/** Executor credentials and incomplete PKCE exchanges stay sealed on Mend's server. */
export const organizationExecutors = pgTable("organization_executors", {
  organizationId: text()
    .$type<OrganizationId>()
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  id: text().notNull().unique(),
  mode: text().$type<"own" | "mend-run">().notNull(),
  url: text().notNull(),
});
/** Retained service identity and sealed first-start secrets survive failed or interrupted starts. */
export const executorInstances = pgTable("executor_instances", {
  organizationId: text()
    .$type<OrganizationId>()
    .primaryKey()
    .references(() => organizations.id),
  scopeKey: text().notNull().unique(),
  sealedState: text().notNull(),
  appliedSpec: text(),
  image: text(),
  backupAt: timestamp({ mode: "date", withTimezone: true }),
  executorOrganizationId: text(),
});
export const executorLinks = pgTable(
  "executor_links",
  {
    id: text().primaryKey(),
    configurationId: text()
      .notNull()
      .references(() => organizationExecutors.id, { onDelete: "cascade" }),
    subject: text().notNull(),
    userId: text(),
    state: text().$type<"active" | "refused">().notNull(),
    sealedCredentials: text().notNull(),
    observedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("executor_links_configuration_subject_key").on(t.configurationId, t.subject)],
);
export const executorLinkFlows = pgTable("executor_link_flows", {
  stateHash: text().primaryKey(),
  configurationId: text()
    .notNull()
    .references(() => organizationExecutors.id, { onDelete: "cascade" }),
  actorId: text().notNull(),
  subject: text().notNull(),
  sealedFlow: text().notNull(),
  expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
});
/** A pending service sign-in is bound to the exact Mend actor and grant that started it. */
export const executorServiceConnections = pgTable("executor_service_connections", {
  id: text().primaryKey(),
  configurationId: text()
    .notNull()
    .references(() => organizationExecutors.id, { onDelete: "cascade" }),
  linkId: text()
    .notNull()
    .references(() => executorLinks.id, { onDelete: "cascade" }),
  actorId: text().notNull(),
  connectionId: text().notNull(),
  method: text().notNull(),
  target: text().$type<"person" | "member">().notNull(),
  stateHash: text().unique(),
  expiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
});
export const executorCalls = pgTable(
  "executor_calls",
  {
    id: text().primaryKey(),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    linkId: text().references(() => executorLinks.id, { onDelete: "set null" }),
    asUserId: text(),
    asMember: boolean().notNull(),
    approverId: text(),
    service: text().notNull(),
    tool: text().notNull(),
    outcome: text().$type<ExecutorCallOutcome>().notNull(),
    message: text().notNull(),
    observations: jsonb().$type<ReadonlyArray<ExecutorToolObservation>>().notNull().default([]),
    sealedResult: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    observedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (t) => [index("executor_calls_session_id_idx").on(t.sessionId, t.id)],
);
export const userDopplerProjects = pgTable(
  "user_doppler_projects",
  {
    userId: text()
      .notNull()
      .references(() => userDopplerConnections.userId, { onDelete: "cascade" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    dopplerProject: text().notNull(),
    config: text().notNull(),
  },
  (table) => [unique("user_doppler_projects_user_project_key").on(table.userId, table.projectId)],
);

/** A source label and resumable phase only, never a URL or its credentials. */
export const resourceLoads = pgTable("resource_loads", {
  id: text().$type<ResourceLoadId>().primaryKey(),
  projectId: text()
    .$type<ProjectId>()
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  definitionId: text()
    .$type<ResourceDefinitionId>()
    .notNull()
    .references(() => resourceDefinitions.id, { onDelete: "cascade" }),
  worktreeId: text().$type<WorktreeId>(),
  instanceKey: text().notNull(),
  database: text().notNull(),
  target: text().$type<"shared" | "own">().notNull(),
  label: text().notNull(),
  startedBy: text().notNull(),
  phase: text().$type<ResourceLoadPhase>().notNull(),
  bytesDone: bigint({ mode: "number" }).notNull().default(0),
  bytesTotal: bigint({ mode: "number" }),
  savedPath: text(),
  savedAt: timestamp({ mode: "date", withTimezone: true }),
  message: text(),
  createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const pullRequestProofUploads = pgTable(
  "pull_request_proof_uploads",
  {
    artifactId: text()
      .$type<ProofArtifactId>()
      .notNull()
      .references(() => proofArtifacts.id, { onDelete: "cascade" }),
    repository: text().notNull(),
    url: text().notNull(),
    pullRequest: integer().notNull(),
    uploadedBy: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.artifactId, table.repository] })],
);

/** Immutable conversation seeds are retained by boundaries and admitted children. */
export const sessionNativeSeeds = pgTable("session_native_seeds", {
  id: text().primaryKey(),
  manifest: jsonbOf(NativeHistorySeed).notNull(),
});
/** Only allowlisted conversation bytes enter this private table. */
export const sessionNativeSeedFiles = pgTable(
  "session_native_seed_files",
  {
    seedId: text()
      .notNull()
      .references(() => sessionNativeSeeds.id, { onDelete: "restrict" }),
    relativePath: text().notNull(),
    content: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.seedId, table.relativePath] })],
);
/**
 * A person's own agent conversation imported into one session (0222, SLNT-895): kept
 * until the session's first agent starts, when it is written into the workspace, and gone with
 * the session. One per person, project and native conversation, so an import repeats as itself.
 */
export const sessionImportedConversations = pgTable(
  "session_imported_conversations",
  {
    sessionId: text()
      .$type<SessionId>()
      .primaryKey()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** A FK to "user"(id) ON DELETE CASCADE, declared in the migration. */
    ownerUserId: text().notNull(),
    harness: text().$type<ImportedHarness>().notNull(),
    nativeId: text().notNull(),
    sourceCheckout: text().notNull(),
    sourceHome: text().notNull(),
    /** Each file's path, size and digest, in the order they arrived. */
    threadState: jsonbOf(ImportedThreadState),
    files: jsonb().$type<ReadonlyArray<ConversationArchiveFile>>().notNull(),
    byteLength: bigint({ mode: "number" }).notNull(),
    permissionMode: text().$type<"bypass" | "ask">(),
    /** When the session's first agent started over the delivered files; null until then. */
    deliveredAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("session_imported_conversations_native_key").on(
      table.ownerUserId,
      table.projectId,
      table.harness,
      table.nativeId,
    ),
  ],
);
/** The imported conversation's bytes, sealed by the digests in its row. */
export const sessionImportedConversationFiles = pgTable(
  "session_imported_conversation_files",
  {
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => sessionImportedConversations.sessionId, {
        onDelete: "cascade",
      }),
    relativePath: text().notNull(),
    content: bytea().notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.relativePath] })],
);
/** Source identities are historical and deliberately survive deletion of the source session. */
export const sessionTurnBoundaries = pgTable(
  "session_turn_boundaries",
  {
    id: text().primaryKey(),
    sessionId: text().notNull(),
    turnId: text(),
    checkpointId: text().references(() => checkpoints.id, {
      onDelete: "set null",
    }),
    seedId: text().references(() => sessionNativeSeeds.id, {
      onDelete: "restrict",
    }),
    observation: jsonbOf(BoundaryObservation).notNull(),
  },
  (table) => [unique().on(table.sessionId, table.turnId)],
);
/** A preparation lease fences file/native bootstrap progress and never claims an AgentTurn. */
export const sessionHistoryOperations = pgTable(
  "session_history_operations",
  {
    id: text().primaryKey(),
    organizationId: text().notNull(),
    actorId: text().notNull(),
    commandId: text().notNull(),
    intentDigest: text().notNull(),
    operation: jsonbOf(HistoryOperation).notNull(),
    leaseToken: text(),
    leaseUntil: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [unique().on(table.organizationId, table.actorId, table.commandId)],
);
/** Inherited display evidence never becomes executable AgentTurn rows. */
export const sessionForks = pgTable("session_forks", {
  childSessionId: text().primaryKey(),
  operationId: text()
    .notNull()
    .unique()
    .references(() => sessionHistoryOperations.id, { onDelete: "restrict" }),
  sourceBoundaryId: text()
    .notNull()
    .references(() => sessionTurnBoundaries.id, { onDelete: "restrict" }),
  seedId: text()
    .notNull()
    .references(() => sessionNativeSeeds.id, { onDelete: "restrict" }),
  provenance: jsonbOf(ForkProvenance).notNull(),
  inheritedHistory: jsonbOf(InheritedHistory).notNull(),
});

/** Selected child context is retained under the parent's lifetime, independently of the child. */
export const sessionMergeBacks = pgTable("session_merge_backs", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  actorId: text().notNull(),
  commandId: text().notNull(),
  sourceSessionId: text().notNull(),
  targetSessionId: text()
    .notNull()
    .references(() => agentSessions.id, { onDelete: "cascade" }),
  request: jsonb().notNull(),
  context: jsonbOf(MergeBackContext).notNull(),
  status: text().$type<"pending" | "consumed" | "superseded">().notNull().default("pending"),
  targetTurnId: text(),
  consumedAt: timestamp({ mode: "date", withTimezone: true }),
});

/**
 * One embed link and the grant it is traded for (docs/adr/0031). The link's secret and the grant
 * are stored only as their sha256. A row is minted by `credential` (a sign-in, device or access
 * key) for one session and one frame origin; it is spent once, and its grant acts as `credential`
 * narrowed to that session until `grantExpiresAt`.
 */
export const sessionEmbeds = pgTable(
  "session_embeds",
  {
    id: text().$type<SessionEmbedId>().primaryKey(),
    // FK to "user"(id) ON DELETE CASCADE, declared in the migration.
    userId: text().notNull(),
    credential: text().notNull(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    worktreeId: text().$type<WorktreeId>().notNull(),
    frameOrigin: text().notNull(),
    client: text().notNull(),
    linkHash: text().notNull().unique(),
    linkExpiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    grantHash: text().unique(),
    grantExpiresAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    redeemedAt: timestamp({ mode: "date", withTimezone: true }),
    revokedAt: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("session_embeds_user_idx").on(table.userId, table.grantExpiresAt),
    index("session_embeds_session_idx").on(table.sessionId),
  ],
);

export type FencedNodePreservationStatus =
  | "pending_fence"
  | "cleaned"
  | "preserved"
  | "exported"
  | "discarded";

/**
 * Tracks fenced offline paired-node workspaces awaiting `fence-notice` delivery on wake-up and
 * any preserved unsaved tail edits kept non-destructively on the paired PC (ADR 0030 §5.C–§5.D).
 */
export const fencedNodePreservations = pgTable(
  "fenced_node_preservations",
  {
    id: text().primaryKey(),
    organizationId: text()
      .$type<OrganizationId>()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sessionId: text()
      .$type<SessionId>()
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    worktreeId: text()
      .$type<WorktreeId>()
      .notNull()
      .references(() => worktrees.id, { onDelete: "cascade" }),
    ownerUserId: text().notNull(),
    nodeId: text().notNull(),
    nodeName: text(),
    fencedWorkspaceId: text().notNull(),
    fencedLaunchId: text(),
    fencedRunId: text(),
    fencedEpoch: bigint({ mode: "number" }).notNull(),
    baseCaptureN: integer(),
    baseCaptureId: text(),
    status: text().$type<FencedNodePreservationStatus>().notNull(),
    preservationId: text(),
    changedFileCount: integer(),
    changedFiles: jsonb().$type<ReadonlyArray<string>>(),
    byteSize: integer(),
    summary: text(),
    baseCommitSha: text(),
    exportedBranch: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp({ mode: "date", withTimezone: true }),
  },
  (table) => [index("fenced_node_preservations_session_idx").on(table.sessionId, table.status)],
);

/** Organization-level Linear API key, encrypted with SecretCipher, never returned by HTTP. */
export const organizationLinearConnections = pgTable("organization_linear_connections", {
  organizationId: text()
    .$type<OrganizationId>()
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  sealedToken: text().notNull(),
  workspaceName: text(),
  workspaceUrlKey: text(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** Maps a Mend project to one Linear team (and optional Linear project) in its organization. */
export const projectLinearMappings = pgTable("project_linear_mappings", {
  projectId: text()
    .$type<ProjectId>()
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  organizationId: text()
    .$type<OrganizationId>()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  teamId: text().notNull(),
  teamKey: text().notNull(),
  teamName: text().notNull(),
  linearProjectId: text(),
  linearProjectName: text(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** Organization-level Jira Cloud credentials, token encrypted with SecretCipher, never returned by HTTP. */
export const organizationJiraConnections = pgTable("organization_jira_connections", {
  organizationId: text()
    .$type<OrganizationId>()
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  siteUrl: text().notNull(),
  siteName: text(),
  email: text().notNull(),
  accountName: text(),
  sealedToken: text().notNull(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** Maps a Mend project to one Jira project/space (and optional Epic) in its organization. */
export const projectJiraMappings = pgTable("project_jira_mappings", {
  projectId: text()
    .$type<ProjectId>()
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  organizationId: text()
    .$type<OrganizationId>()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  jiraProjectId: text().notNull(),
  jiraProjectKey: text().notNull(),
  jiraProjectName: text().notNull(),
  jiraEpicKey: text(),
  jiraEpicSummary: text(),
  updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** One API surface of a project's feature map: its OpenAPI 3.1 document and its operations. */
export const featureMapApiSurfaces = pgTable(
  "feature_map_api_surfaces",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    id: text().notNull(),
    commit: text().notNull(),
    /** The commit of each repository of the project; null when it had one. */
    commits: jsonb().$type<unknown>(),
    sessionId: text().notNull(),
    name: text().notNull(),
    kind: text().notNull(),
    source: text().notNull(),
    mode: text().notNull(),
    operations: jsonb().$type<unknown>().notNull(),
    document: json().$type<unknown>().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.id] })],
);

/** One database query of a project's feature map. */
export const featureMapQueries = pgTable(
  "feature_map_queries",
  {
    projectId: text()
      .$type<ProjectId>()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    id: text().notNull(),
    commit: text().notNull(),
    /** The commit of each repository of the project; null when it had one. */
    commits: jsonb().$type<unknown>(),
    sessionId: text().notNull(),
    name: text().notNull(),
    engine: text().notNull(),
    layer: text().notNull(),
    operation: text().notNull(),
    tables: jsonb().$type<unknown>().notNull(),
    statement: text().notNull(),
    file: text().notNull(),
    line: integer().notNull(),
    features: jsonb().$type<unknown>().notNull(),
    operations: jsonb().$type<unknown>().notNull(),
    notes: jsonb().$type<unknown>().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.id] })],
);
