import { type OrganizationId, type ProjectId, WorkspaceImage, type Sha } from "@mend/domain";
import { Project, type GitAuthMode, type ProjectVisibility } from "@mend/domain/workbench";
import { type Column, eq, inArray, isNull } from "drizzle-orm";
import { Schema } from "effect";

import { type MendDatabase } from "../client.ts";
import { agentSessions, projects } from "../schema/workbench.ts";

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  {
    projectId: Schema.String,
  },
) {}

/** The organization already has a project with that name. */
export class ProjectNameTakenError extends Schema.TaggedError<ProjectNameTakenError>()(
  "ProjectNameTakenError",
  { name: Schema.String },
) {}

export class ScratchProjectExistsError extends Schema.TaggedError<ScratchProjectExistsError>()(
  "ScratchProjectExistsError",
  { userId: Schema.String },
) {}

export class ProjectPublicationUnconfirmed extends Schema.TaggedError<ProjectPublicationUnconfirmed>()(
  "ProjectPublicationUnconfirmed",
  { projectId: Schema.String, cause: Schema.Defect() },
) {}

/** Publication rolled back before COMMIT was sent: nothing is registered, so the store may go. */
export class ProjectNotPublished extends Schema.TaggedError<ProjectNotPublished>()(
  "ProjectNotPublished",
  { projectId: Schema.String, cause: Schema.Defect() },
) {}

export class ProjectMembershipChanged extends Schema.TaggedError<ProjectMembershipChanged>()(
  "ProjectMembershipChanged",
  {},
) {}

export class ScratchProjectPrivate extends Schema.TaggedError<ScratchProjectPrivate>()(
  "ScratchProjectPrivate",
  {},
) {}

export const projectListed = isNull(projects.removedAt);

/** `sessionId` names a session of a listed project: what a sweep over sessions' work reads. */
export const sessionInListedProject = (db: Pick<MendDatabase, "select">, sessionId: Column) =>
  inArray(
    sessionId,
    db
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .innerJoin(projects, eq(projects.id, agentSessions.projectId))
      .where(projectListed),
  );

export interface RetainedProject {
  readonly project: Project;
  readonly removedAt: Date;
  readonly removedByUserId: string | null;
  readonly state: "removed" | "purging" | "recovery-required";
}

export interface InitializedProject {
  /** The project's own image: a copy of its organization's starting image (docs/adr/0025). */
  readonly workspaceImage: WorkspaceImage;
  readonly id: ProjectId;
  readonly organizationId: OrganizationId;
  readonly createdByUserId: string;
  readonly name: string;
  readonly storePath: string;
  /** The branch and commit the store created; the commit is the README's. */
  readonly defaultBranch: string;
  readonly headSha: Sha;
  readonly gitAuthMode: GitAuthMode;
  readonly purpose: "named" | "scratch";
}

export interface NewProject {
  /** The project's own image: a copy of its organization's starting image (docs/adr/0025). */
  readonly workspaceImage: WorkspaceImage;
  /** Minted by the caller: new stores are laid out by project id. */
  readonly id: ProjectId;
  readonly organizationId: OrganizationId;
  readonly visibility: ProjectVisibility;
  readonly createdByUserId: string;
  readonly name: string;
  readonly originUrl: string | null;
  readonly storePath: string;
  readonly defaultBranch: string;
  readonly adoptedSha: Sha | null;
  readonly gitAuthMode: GitAuthMode;
}
