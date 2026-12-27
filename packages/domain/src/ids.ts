import { Schema } from "effect";

export const IssueId = Schema.String.pipe(Schema.brand("IssueId"));
export type IssueId = typeof IssueId.Type;

export const ChangeId = Schema.String.pipe(Schema.brand("ChangeId"));
export type ChangeId = typeof ChangeId.Type;

export const RunId = Schema.String.pipe(Schema.brand("RunId"));
export type RunId = typeof RunId.Type;

export const BriefId = Schema.String.pipe(Schema.brand("BriefId"));
export type BriefId = typeof BriefId.Type;

export const ReviewQuestionId = Schema.String.pipe(Schema.brand("ReviewQuestionId"));
export type ReviewQuestionId = typeof ReviewQuestionId.Type;

export const InferenceCallId = Schema.String.pipe(Schema.brand("InferenceCallId"));
export type InferenceCallId = typeof InferenceCallId.Type;

/** The run id on the Sealant platform — evidence pointers address recordings through it. */
export const SealantRunId = Schema.String.pipe(Schema.brand("SealantRunId"));
export type SealantRunId = typeof SealantRunId.Type;

export const SealantWorkspaceId = Schema.String.pipe(Schema.brand("SealantWorkspaceId"));
export type SealantWorkspaceId = typeof SealantWorkspaceId.Type;

export const Sha = Schema.String.pipe(Schema.brand("Sha"));
export type Sha = typeof Sha.Type;

export const BriefCommentId = Schema.String.pipe(Schema.brand("BriefCommentId"));
export type BriefCommentId = typeof BriefCommentId.Type;

// ── Workbench ids (the product model in apps/docs concepts/product-model.md) ──────────────────────────

export const ProjectId = Schema.String.pipe(Schema.brand("ProjectId"));
export type ProjectId = typeof ProjectId.Type;

/** A repository of a project (docs/adr/0032). The first repository's id is its project's id. */
export const ProjectRepositoryId = Schema.String.pipe(Schema.brand("ProjectRepositoryId"));
export type ProjectRepositoryId = typeof ProjectRepositoryId.Type;

export const SessionId = Schema.String.pipe(Schema.brand("SessionId"));
export type SessionId = typeof SessionId.Type;

/**
 * A session started while its project still clones, before it has a session row: the client
 * chooses it, so a request sent twice queues the session once.
 */
export const QueuedSessionId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("QueuedSessionId"),
);
export type QueuedSessionId = typeof QueuedSessionId.Type;

export const AgentTurnSteerId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("AgentTurnSteerId"),
);
export type AgentTurnSteerId = typeof AgentTurnSteerId.Type;

export const SessionMessageId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("SessionMessageId"),
);
export type SessionMessageId = typeof SessionMessageId.Type;

export const ClientMessageId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("ClientMessageId"),
);
export type ClientMessageId = typeof ClientMessageId.Type;

export const WorktreeId = Schema.String.pipe(Schema.brand("WorktreeId"));
export type WorktreeId = typeof WorktreeId.Type;

/** The product's worktree: one name over a checkout of each of its project's repositories. */
export const WorktreeSetId = Schema.String.pipe(Schema.brand("WorktreeSetId"));
export type WorktreeSetId = typeof WorktreeSetId.Type;

export const PreviewId = Schema.String.pipe(Schema.brand("PreviewId"));
export type PreviewId = typeof PreviewId.Type;

/**
 * One embed link and the grant it is traded for (docs/adr/0031). Random and unguessable, because
 * the web front answers a live row's frame origin to anyone who names its id; it is not a secret.
 */
export const SessionEmbedId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("SessionEmbedId"),
);
export type SessionEmbedId = typeof SessionEmbedId.Type;

/** A resource definition a project declared in its settings (ADR 0019). */
export const ResourceDefinitionId = Schema.String.pipe(Schema.brand("ResourceDefinitionId"));
export type ResourceDefinitionId = typeof ResourceDefinitionId.Type;

const base32 = "abcdefghijklmnopqrstuvwxyz234567";
const lastOf128Bits = [...base32].filter((_, value) => value % 4 === 0).join("");

export const PreviewLabel = Schema.String.check(
  Schema.isPattern(new RegExp(`^[${base32}]{25}[${lastOf128Bits}]$`)),
).pipe(Schema.brand("PreviewLabel"));
export type PreviewLabel = typeof PreviewLabel.Type;

export const encodePreviewLabel = (bytes: Uint8Array): PreviewLabel => {
  let bits = 0;
  let value = 0;
  let label = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      label += base32[(value >>> bits) & 31];
    }
  }
  if (bits > 0) label += base32[(value << (5 - bits)) & 31];
  return PreviewLabel.make(label);
};

export const CheckpointId = Schema.String.pipe(Schema.brand("CheckpointId"));
export type CheckpointId = typeof CheckpointId.Type;

/** One going-back of a worktree's files to a checkpoint (SLNT-1259). */
export const CheckpointRestoreId = Schema.String.pipe(Schema.brand("CheckpointRestoreId"));
export type CheckpointRestoreId = typeof CheckpointRestoreId.Type;

export const ReviewCommentId = Schema.String.pipe(Schema.brand("ReviewCommentId"));
export type ReviewCommentId = typeof ReviewCommentId.Type;

export const ReviewSliceId = Schema.String.pipe(Schema.brand("ReviewSliceId"));
export type ReviewSliceId = typeof ReviewSliceId.Type;

export const ContextSnapshotId = Schema.String.pipe(Schema.brand("ContextSnapshotId"));
export type ContextSnapshotId = typeof ContextSnapshotId.Type;

export const FollowUpId = Schema.String.pipe(Schema.brand("FollowUpId"));
export type FollowUpId = typeof FollowUpId.Type;

export const ReferenceId = Schema.String.pipe(Schema.brand("ReferenceId"));
export type ReferenceId = typeof ReferenceId.Type;

export const ProjectMountId = Schema.String.pipe(Schema.brand("ProjectMountId"));
export type ProjectMountId = typeof ProjectMountId.Type;

export const ProjectLinkId = Schema.String.pipe(Schema.brand("ProjectLinkId"));
export type ProjectLinkId = typeof ProjectLinkId.Type;

/** A repository a session holds beside its own worktree (docs/adr/0011). */
export const SessionRepositoryId = Schema.String.pipe(Schema.brand("SessionRepositoryId"));
export type SessionRepositoryId = typeof SessionRepositoryId.Type;

export const SkillId = Schema.String.pipe(Schema.brand("SkillId"));
export type SkillId = typeof SkillId.Type;

export const SessionProcessId = Schema.String.pipe(Schema.brand("SessionProcessId"));
export type SessionProcessId = typeof SessionProcessId.Type;

/** One turn in a protocol-mode conversation: a user input and the agent's response to it. */
export const AgentTurnId = Schema.String.pipe(Schema.brand("AgentTurnId"));
export type AgentTurnId = typeof AgentTurnId.Type;

/**
 * One dispatch's claim of a turn: while the turn is unsent, only the dispatch that stamped it moves
 * it (binds, puts back or fails it).
 */
export const DispatchAttemptId = Schema.String.pipe(Schema.brand("DispatchAttemptId"));
export type DispatchAttemptId = typeof DispatchAttemptId.Type;

/** One item within a turn — assistant text, a tool call, a file change, a plan. */
export const AgentItemId = Schema.String.pipe(Schema.brand("AgentItemId"));
export type AgentItemId = typeof AgentItemId.Type;

/** One pending agent→human request — an approval or a user-input question — awaiting a decision. */
export const AgentRequestId = Schema.String.pipe(Schema.brand("AgentRequestId"));
export type AgentRequestId = typeof AgentRequestId.Type;

export const ServiceId = Schema.String.pipe(Schema.brand("ServiceId"));
export type ServiceId = typeof ServiceId.Type;

export const ServiceForwardId = Schema.String.pipe(Schema.brand("ServiceForwardId"));
export type ServiceForwardId = typeof ServiceForwardId.Type;

export const ServiceObservationId = Schema.String.pipe(Schema.brand("ServiceObservationId"));
export type ServiceObservationId = typeof ServiceObservationId.Type;

export const SessionGitOpId = Schema.String.pipe(Schema.brand("SessionGitOpId"));
export type SessionGitOpId = typeof SessionGitOpId.Type;

export const ProjectEnvironmentVariableId = Schema.String.pipe(
  Schema.brand("ProjectEnvironmentVariableId"),
);
export type ProjectEnvironmentVariableId = typeof ProjectEnvironmentVariableId.Type;

export const ProjectSecretId = Schema.String.pipe(Schema.brand("ProjectSecretId"));
export type ProjectSecretId = typeof ProjectSecretId.Type;

export const ProjectClusterBindingId = Schema.String.pipe(Schema.brand("ProjectClusterBindingId"));
export type ProjectClusterBindingId = typeof ProjectClusterBindingId.Type;

/** A person's secret file (docs/adr/0010-secret-files.md). */
export const SecretFileId = Schema.String.pipe(Schema.brand("SecretFileId"));
export type SecretFileId = typeof SecretFileId.Type;

/** One of a person's own MCP servers. */
export const McpServerId = Schema.String.pipe(Schema.brand("McpServerId"));
export type McpServerId = typeof McpServerId.Type;

/** One of a person's saved layouts of a workspace's tiles (ADR 0026, "Layouts"). */
export const SavedLayoutId = Schema.String.pipe(Schema.brand("SavedLayoutId"));
export type SavedLayoutId = typeof SavedLayoutId.Type;

// ── Organizations (docs/adr/0003-organizations-and-tenancy.md) ───────────────

export const OrganizationId = Schema.String.pipe(Schema.brand("OrganizationId"));
export type OrganizationId = typeof OrganizationId.Type;

export const InvitationId = Schema.String.pipe(Schema.brand("InvitationId"));
export type InvitationId = typeof InvitationId.Type;

export const FolderId = Schema.String.pipe(Schema.brand("FolderId"));
export type FolderId = typeof FolderId.Type;

/** An organization's Access policy template; `standard` is the built-in one. */
export const AccessPolicyId = Schema.String.pipe(Schema.brand("AccessPolicyId"));
export type AccessPolicyId = typeof AccessPolicyId.Type;

export const AuditEventId = Schema.String.pipe(Schema.brand("AuditEventId"));
export type AuditEventId = typeof AuditEventId.Type;

export const SessionControlEventId = Schema.String.pipe(Schema.brand("SessionControlEventId"));
export type SessionControlEventId = typeof SessionControlEventId.Type;

// ── Landing (docs/adr/0007-landing.md) ───────────────────────────────────────

export const ChangeLandingId = Schema.String.pipe(Schema.brand("ChangeLandingId"));
export type ChangeLandingId = typeof ChangeLandingId.Type;

export const PageId = Schema.String.pipe(Schema.brand("PageId"));
export type PageId = typeof PageId.Type;

// ── Screens (docs/adr/0020-guis-in-sessions.md) ──────────────────────────────

export const ScreenId = Schema.String.pipe(Schema.brand("ScreenId"));
export type ScreenId = typeof ScreenId.Type;

export const ScreenFrameId = Schema.String.pipe(Schema.brand("ScreenFrameId"));
export type ScreenFrameId = typeof ScreenFrameId.Type;

export const ViewerConnectionId = Schema.String.pipe(Schema.brand("ViewerConnectionId"));
export type ViewerConnectionId = typeof ViewerConnectionId.Type;

// ── Proof artifacts (docs/adr/0021-setup-session-and-proof-artifacts.md) ────

export const ProofArtifactId = Schema.String.pipe(Schema.brand("ProofArtifactId"));
export type ProofArtifactId = typeof ProofArtifactId.Type;

/** One attempt to replace a resource database. */
export const ResourceLoadId = Schema.String.pipe(Schema.brand("ResourceLoadId"));
export type ResourceLoadId = typeof ResourceLoadId.Type;
