import { Schema } from "effect";

import { ProjectId, ProjectRepositoryId, Sha } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";
import { GitAuthMode } from "./project.ts";

/**
 * A Git repository adopted into the store under a project (docs/adr/0032). A project owns one or
 * more, in `position` order; a repository added to one session (docs/adr/0011) is another
 * project's and is never one of these.
 */
export class ProjectRepository extends Schema.Class<ProjectRepository>("ProjectRepository")({
  id: ProjectRepositoryId,
  projectId: ProjectId,
  /** Its directory's name in a workspace; unique within the project. */
  name: Schema.String,
  /** Null for a repository created in Mend: it has no remote. */
  originUrl: Schema.NullOr(Schema.String),
  /** Absolute path of the bare repository inside the store. */
  storePath: Schema.String,
  defaultBranch: Schema.String,
  /** HEAD of the default branch at adoption, for display; git is the source of truth. */
  adoptedSha: Schema.NullOr(Sha),
  /** How host-side git authenticates to this repository's remote. */
  gitAuthMode: GitAuthMode,
  /** The command that builds its dependency tree; null reads it off the base tree's lockfile. */
  installCommand: Schema.NullOr(Schema.String),
  position: Schema.Int,
  createdAt: Timestamp,
  updatedAt: Timestamp,
}) {}
