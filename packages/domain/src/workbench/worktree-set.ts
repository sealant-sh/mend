import { Schema } from "effect";

import { ProjectId, WorktreeSetId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";
import { WorktreeAccessPolicyPin } from "./access-policy.ts";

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
