import {
  type ProjectId,
  SequenceNumber,
  type SessionId,
  type Sha,
  type WorktreeId,
} from "@mend/domain";
import { Session } from "@mend/domain/workbench";

const now = new Date("2026-12-24T00:00:00.000Z");

interface SessionRowOf {
  readonly projectId: ProjectId;
  readonly worktreeId: WorktreeId;
  readonly baseSha: Sha;
}

/** A running Codex session of a project, for a test that only needs one to exist. */
export const sessionRow = (id: SessionId, { projectId, worktreeId, baseSha }: SessionRowOf) =>
  new Session({
    id,
    projectId,
    worktreeId,
    harness: "codex",
    providerSessionId: null,
    label: null,
    worktree: "wt",
    branch: "mend/wt",
    baseSha,
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: "yiannis",
    hasTranscript: null,
    status: "running",
    summary: null,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    startedAt: now,
    settledAt: null,
    createdAt: now,
    updatedAt: now,
  });
