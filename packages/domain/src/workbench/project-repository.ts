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

/** A repository's name is its directory's name in a workspace, under the rule its column checks. */
export const REPOSITORY_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The name a repository gets when nobody chose one: its origin's last segment
 * (`git@host:team/API.git` is `api`), else its project's name. The database names a project's first
 * repository by the same rule (`project_repository_name`).
 */
export const repositoryNameOf = (originUrl: string | null, projectName: string): string => {
  const segment = (originUrl ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/^.*[/:]/, "")
    .replace(/\.git$/, "");
  for (const source of [segment, projectName]) {
    const name = source
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 64);
    if (name !== "") return name;
  }
  return "repository";
};

/** Why a project can't take a repository of this name, in words, or null when it can. */
export const repositoryNameIssue = (name: string, taken: ReadonlyArray<string>): string | null => {
  if (name === "") return "Give the repository a directory name.";
  if (!REPOSITORY_NAME_PATTERN.test(name))
    return `"${name}" can't be a directory name. Use lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit.`;
  if (taken.includes(name)) return `The project already has a repository named ${name}.`;
  return null;
};
