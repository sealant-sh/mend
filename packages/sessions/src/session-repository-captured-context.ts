import {
  CaptureRetentionRepo,
  CaptureChainsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionHistoryRepo,
  StoreRefsRepo,
  WorktreesRepo,
} from "@mend/db";
import { BlobStore, GitOpsRunner, StoreWorktrees } from "@mend/store";

import { CaptureChannel } from "./capture-channel.ts";

/** What the captured session repository's steps read: the store, the capture channel, the bucket and the repos that record worktrees and their history. */
export interface CapturedRepositoryContext {
  readonly storeWorktrees: StoreWorktrees["Service"];
  readonly projects: ProjectsRepo["Service"];
  readonly projectRepositories: ProjectRepositories["Service"];
  readonly worktrees: WorktreesRepo["Service"];
  readonly history: SessionHistoryRepo["Service"];
  readonly blobs: BlobStore["Service"];
  readonly captureRetention: CaptureRetentionRepo["Service"];
  readonly captureChains: CaptureChainsRepo["Service"];
  readonly refs: StoreRefsRepo["Service"];
  readonly runner: GitOpsRunner["Service"];
  readonly channel: CaptureChannel["Service"];
}
