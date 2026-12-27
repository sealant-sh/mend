import { Schema } from "effect";

import { ProjectId, type WorktreeId, WorktreeSetId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";
import { WorktreeAccessPolicyPin } from "./access-policy.ts";
import type { ProjectRepository } from "./project-repository.ts";
import type { Worktree } from "./worktree.ts";

/**
 * What people call a worktree (docs/adr/0032): one name over a checkout of each of its project's
 * repositories. Each checkout is a `Worktree`, which keeps the branch, base, change, checkpoints
 * and captures of its own repository.
 */
export class WorktreeSet extends Schema.Class<WorktreeSet>("WorktreeSet")({
  id: WorktreeSetId,
  projectId: ProjectId,
  /** Unique within the project. */
  name: Schema.String,
  /** The Access policy rules every checkout in the set shares; null reads as Standard. */
  accessPolicy: Schema.NullOr(WorktreeAccessPolicyPin),
  /** The owner of the set's first session, kept when that session is deleted. */
  changeOwnerUserId: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}) {}

/** One repository's checkout in a worktree. */
export interface WorktreeCheckout {
  readonly worktree: Worktree;
  readonly repository: ProjectRepository;
}

/**
 * A worktree as the engine works in it: its checkouts in repository order, and its root. The root
 * is the folder around the checkouts, saved on a chain of its own. A worktree has one from the
 * launch that first gave it a second repository, and keeps it; without one, its only checkout is
 * the whole workspace directory.
 */
export interface WorktreeCheckouts {
  readonly setId: WorktreeSetId;
  readonly rootId: WorktreeId | null;
  readonly checkouts: ReadonlyArray<WorktreeCheckout>;
}
