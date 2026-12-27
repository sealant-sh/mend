import { ProjectId, ProjectRepositoryId } from "@mend/domain";
import { ProjectRepository, RemovalBlocker, RequestedGitAuthMode } from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import { ProjectBranch } from "./projects.ts";
import {
  ProjectInstallCommandRequest,
  RemovalInProgress,
  RemovalRefused,
  StoreFailure,
} from "./workbench-views.ts";

const { storePath: _onServer, ...repositoryFields } = ProjectRepository.fields;

/** One repository of a project (docs/adr/0032), as everyone who can see the project reads it. */
export class ProjectRepositoryEntry extends Schema.Class<ProjectRepositoryEntry>(
  "ProjectRepositoryEntry",
)({
  ...repositoryFields,
  /**
   * What Mend would run with no saved command, from the lockfile on its default branch; null when
   * there is none, or the branch could not be read.
   */
  detectedInstallCommand: Schema.NullOr(Schema.String),
  /** Worktrees with a checkout of it, and the sessions with no other checkout: what removing it takes. */
  worktrees: Schema.Int,
  sessions: Schema.Int,
}) {}

/**
 * Where a repository comes from: cloned from a Git URL, as `AdoptProject` clones one, or copied
 * from the store of a project the caller can see, without fetching from its origin.
 * `repositoryId` says which one when that project has several.
 */
export const RepositorySource = Schema.Union([
  Schema.Struct({
    from: Schema.Literal("url"),
    url: Schema.String,
    /** Omitted: the caller's own default. `ambient` is refused with `AMBIENT_REMOVED_GUIDANCE`. */
    gitAuthMode: Schema.optional(RequestedGitAuthMode),
  }),
  Schema.Struct({
    from: Schema.Literal("project"),
    projectId: ProjectId,
    repositoryId: Schema.optional(ProjectRepositoryId),
  }),
]);
export type RepositorySource = typeof RepositorySource.Type;

export class AddProjectRepository extends Schema.Class<AddProjectRepository>(
  "AddProjectRepository",
)({
  source: RepositorySource,
  /** Its directory's name in a workspace; omitted, it is named after its source. */
  name: Schema.optional(Schema.String),
  /** As `AdoptProject.adoptionId`: with one, the clone's progress is read at `GET /adoptions/:id`. */
  adoptionId: Schema.optional(Schema.String.check(Schema.isUUID())),
}) {}

/** An absent field keeps its value; a null `installCommand` goes back to the lockfile's. */
export class UpdateProjectRepository extends Schema.Class<UpdateProjectRepository>(
  "UpdateProjectRepository",
)({
  name: Schema.optional(Schema.String),
  defaultBranch: Schema.optional(Schema.String),
  gitAuthMode: Schema.optional(RequestedGitAuthMode),
  installCommand: Schema.optional(ProjectInstallCommandRequest.fields.installCommand),
}) {}

export class RepositoryRemovalReport extends Schema.Class<RepositoryRemovalReport>(
  "RepositoryRemovalReport",
)({
  removed: Schema.Literal(true),
  name: Schema.String,
  /** The worktrees that lost their checkout of it; one with no other is deleted. */
  worktrees: Schema.Int,
  /** The work `force` dropped, one entry per worktree and kind; empty when nothing was unlanded. */
  dropped: Schema.Array(RemovalBlocker),
  /** A path that would not delete. */
  leftover: Schema.NullOr(Schema.String),
  resourceStatusLines: Schema.Array(Schema.String),
}) {}

const inProject = { id: ProjectId, repositoryId: ProjectRepositoryId };

export const projectRepositoriesGroup = HttpApiGroup.make("projectRepositories")
  .add(
    HttpApiEndpoint.get("list", "/projects/:id/repositories", {
      params: { id: ProjectId },
      success: Schema.Array(ProjectRepositoryEntry),
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/projects/:id/repositories", {
      params: { id: ProjectId },
      payload: AddProjectRepository,
      success: ProjectRepositoryEntry,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/projects/:id/repositories/:repositoryId", {
      params: inProject,
      payload: UpdateProjectRepository,
      success: ProjectRepositoryEntry,
      error: [NotFound, StoreFailure, RemovalInProgress],
    }),
  )
  .add(
    // Never stops anything: refused with every blocker while a worktree has a live session, a save
    // under way or an unlanded change in the repository. `force` drops only unlanded changes the
    // caller may discard. A project's only repository is refused as a `StoreFailure`.
    HttpApiEndpoint.delete("remove", "/projects/:id/repositories/:repositoryId", {
      params: inProject,
      query: { force: Schema.optional(Schema.Literals(["true", "false"])) },
      success: RepositoryRemovalReport,
      error: [NotFound, StoreFailure, RemovalRefused, RemovalInProgress],
    }),
  )
  .add(
    // What the store holds now; never fetches.
    HttpApiEndpoint.get("branches", "/projects/:id/repositories/:repositoryId/branches", {
      params: inProject,
      success: Schema.Array(ProjectBranch),
      error: [NotFound, StoreFailure],
    }),
  )
  .middleware(AuthMiddleware);
