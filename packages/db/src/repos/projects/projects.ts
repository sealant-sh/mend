import { PgClient } from "@effect/sql-pg";
import { type OrganizationId, type ProjectId } from "@mend/domain";
import {
  Project,
  redactNullableUrlCredentials,
  type ProjectVisibility,
  type Viewer,
} from "@mend/domain/workbench";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent, tryNotifyEvent } from "../../events.ts";
import { projects, organizationMembers } from "../../schema/workbench.ts";
import {
  type InitializedProject,
  type NewProject,
  ProjectMembershipChanged,
  ProjectNameTakenError,
  ProjectNotFoundError,
  ProjectNotPublished,
  ProjectPublicationUnconfirmed,
  type RetainedProject,
  ScratchProjectExistsError,
  ScratchProjectPrivate,
  projectListed,
} from "../projects.ts";
import { revokeUnseenEmbeds } from "../session-embeds.ts";
import { isUniqueViolation, uniqueViolationConstraint } from "../unique-violation.ts";
import { toProject } from "./internal.ts";

/** Null for a listed row: the queries below read removed rows only. */
const retained = (row: typeof projects.$inferSelect): RetainedProject | null => {
  if (row.removedAt === null) return null;
  return {
    project: toProject(row),
    removedAt: row.removedAt,
    removedByUserId: row.removedByUserId,
    state: row.removalLegacy
      ? "recovery-required"
      : row.removalPhase === "deleting"
        ? "purging"
        : "removed",
  };
};

interface MemberProject {
  readonly project: Project;
  readonly viewer: Viewer;
  readonly removed: RetainedProject["state"] | null;
}

/** The projects adopted into the instance: created, found, listed, renamed, shared or handed over, and the removed ones still retained. */
export interface ProjectsRepoShape {
  readonly create: (
    project: NewProject,
  ) => Effect.Effect<Project, ProjectNameTakenError | ProjectMembershipChanged>;
  readonly byId: (id: ProjectId) => Effect.Effect<Project, ProjectNotFoundError>;
  /** Names are unique within an organization, not across the instance. */
  readonly byName: (organizationId: OrganizationId, name: string) => Effect.Effect<Project | null>;
  /** Every project on the instance, for machine work (sweeps, pools). Never a caller's list. */
  readonly listAll: () => Effect.Effect<ReadonlyArray<Project>>;
  /** The organization's projects, by name, before any visibility filter. */
  readonly listForOrganization: (
    organizationId: OrganizationId,
  ) => Effect.Effect<ReadonlyArray<Project>>;
  /** All listed projects in the person's organizations, or one by id including removal state. */
  readonly forMember: (
    userId: string,
    id?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<MemberProject>>;
  readonly removedById: (id: ProjectId) => Effect.Effect<RetainedProject | null>;
  readonly removedForOrganization: (
    id: OrganizationId,
  ) => Effect.Effect<ReadonlyArray<RetainedProject>>;
  /** Whether any row, in any state, claims the store directory. */
  readonly storeClaimed: (storePath: string) => Effect.Effect<boolean>;
  readonly byScratchOwner: (userId: string) => Effect.Effect<Project | null>;
  readonly publishInitialized: (
    project: InitializedProject,
  ) => Effect.Effect<
    Project,
    | ProjectNameTakenError
    | ScratchProjectExistsError
    | ProjectNotPublished
    | ProjectPublicationUnconfirmed
    | ProjectMembershipChanged
  >;
  /** Rename within the organization; the store path and project identity stay fixed. */
  readonly setName: (
    id: ProjectId,
    name: string,
  ) => Effect.Effect<Project, ProjectNotFoundError | ProjectNameTakenError>;
  /** `private` (creator only) or `shared` (the organization). */
  readonly setVisibility: (
    id: ProjectId,
    visibility: ProjectVisibility,
  ) => Effect.Effect<Project, ProjectNotFoundError | ScratchProjectPrivate>;
  /** Hand a project to another account: an owner taking over a departed member's project. */
  readonly setCreatedBy: (
    id: ProjectId,
    userId: string,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
}

/** The projects adopted into the instance: created, found, listed, renamed, shared or handed over, and the removed ones still retained. */
export class ProjectsRepo extends Context.Service<ProjectsRepo, ProjectsRepoShape>()(
  "@mend/db/repos/projects/ProjectsRepo",
) {
  static readonly make: Effect.Effect<ProjectsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const sql = yield* PgClient.PgClient;
      const removedById = Effect.fnUntraced(function* (id: ProjectId) {
        const [row] = yield* db
          .select()
          .from(projects)
          .where(and(eq(projects.id, id), isNotNull(projects.removedAt)))
          .pipe(Effect.orDie);
        return row === undefined ? null : retained(row);
      });
      const removedForOrganization = Effect.fnUntraced(function* (id: OrganizationId) {
        const rows = yield* db
          .select()
          .from(projects)
          .where(and(eq(projects.organizationId, id), isNotNull(projects.removedAt)))
          .orderBy(asc(projects.removedAt), asc(projects.id))
          .pipe(Effect.orDie);
        return rows.flatMap((row) => retained(row) ?? []);
      });
      const storeClaimed = Effect.fnUntraced(function* (storePath: string) {
        const rows = yield* db
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.storePath, storePath))
          .limit(1)
          .pipe(Effect.orDie);
        return rows.length > 0;
      });
      /** A clone can take minutes. Recheck the creator under the same lock as publication. */
      const holdMembership = Effect.fnUntraced(function* (
        project: Pick<NewProject, "organizationId" | "createdByUserId">,
      ) {
        const [member] = yield* db
          .select()
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.userId, project.createdByUserId),
              eq(organizationMembers.organizationId, project.organizationId),
            ),
          )
          .for("share");
        if (member === undefined) return yield* new ProjectMembershipChanged({});
      });
      const create = Effect.fnUntraced(function* (project: NewProject) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* holdMembership(project);
              const [row] = yield* db
                .insert(projects)
                .values({ ...project, originUrl: redactNullableUrlCredentials(project.originUrl) })
                .returning()
                .pipe(
                  Effect.catchTag("EffectDrizzleQueryError", (error) =>
                    isUniqueViolation(error)
                      ? Effect.fail(new ProjectNameTakenError({ name: project.name }))
                      : Effect.die(error),
                  ),
                );
              if (row === undefined)
                return yield* Effect.die(new Error("project insert returned no row"));
              const created = toProject(row);
              yield* notifyEvent(sql, { type: "project", projectId: created.id });
              return created;
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: Effect.die,
              EffectDrizzleQueryError: Effect.die,
            }),
          );
      });
      const byId = Effect.fnUntraced(function* (id: ProjectId) {
        const [row] = yield* db
          .select()
          .from(projects)
          .where(and(eq(projects.id, id), projectListed))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        return toProject(row);
      });
      const byName = Effect.fnUntraced(function* (organizationId: OrganizationId, name: string) {
        const [row] = yield* db
          .select()
          .from(projects)
          .where(
            and(
              projectListed,
              eq(projects.organizationId, organizationId),
              eq(projects.name, name),
            ),
          )
          .limit(1)
          .pipe(Effect.orDie);
        return row === undefined ? null : toProject(row);
      });
      const byScratchOwner = Effect.fnUntraced(function* (userId: string) {
        const [row] = yield* db
          .select()
          .from(projects)
          .where(and(projectListed, eq(projects.scratchOwnerUserId, userId)))
          .limit(1)
          .pipe(Effect.orDie);
        return row === undefined ? null : toProject(row);
      });
      const publishInitialized = Effect.fnUntraced(function* (project: InitializedProject) {
        const { purpose, headSha, ...input } = project;
        // Set when the body succeeds: only a failure after that can be a COMMIT with an unknown
        // outcome, and an uncertain COMMIT must never cause the caller to delete a registered store.
        let commitRequested = false;
        const confirm = (cause: unknown) =>
          db
            .select()
            .from(projects)
            .where(eq(projects.id, project.id))
            .limit(1)
            .pipe(
              Effect.mapError(
                (readCause) =>
                  new ProjectPublicationUnconfirmed({
                    projectId: project.id,
                    cause: { publication: cause, read: readCause },
                  }),
              ),
              Effect.flatMap(([row]) =>
                row === undefined ||
                row.organizationId !== project.organizationId ||
                row.createdByUserId !== project.createdByUserId ||
                row.name !== project.name ||
                row.storePath !== project.storePath
                  ? Effect.fail(new ProjectPublicationUnconfirmed({ projectId: project.id, cause }))
                  : Effect.succeed(toProject(row)),
              ),
            );
        // Some row holds a colliding key, so the store it names may be registered after all.
        const unpublished = (
          cause: unknown,
        ): Effect.Effect<Project, ProjectNotPublished | ProjectPublicationUnconfirmed> =>
          commitRequested || uniqueViolationConstraint(cause) !== null
            ? confirm(cause)
            : Effect.fail(new ProjectNotPublished({ projectId: project.id, cause }));
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (purpose === "scratch")
                yield* sql`SELECT 1 FROM "user" WHERE id = ${project.createdByUserId} FOR UPDATE`;
              yield* holdMembership(project);
              const [row] = yield* db
                .insert(projects)
                .values({
                  ...input,
                  visibility: "private",
                  originUrl: null,
                  adoptedSha: headSha,
                  scratchOwnerUserId: purpose === "scratch" ? project.createdByUserId : null,
                })
                .returning();
              if (row === undefined)
                return yield* Effect.die(new Error("project insert returned no row"));
              const created = toProject(row);
              yield* tryNotifyEvent(sql, { type: "project", projectId: created.id });
              commitRequested = true;
              return created;
            }),
          )
          .pipe(
            Effect.catch(
              (
                cause,
              ): Effect.Effect<
                Project,
                | ProjectNameTakenError
                | ScratchProjectExistsError
                | ProjectMembershipChanged
                | ProjectNotPublished
                | ProjectPublicationUnconfirmed
              > => {
                if (cause instanceof ProjectMembershipChanged) return Effect.fail(cause);
                switch (uniqueViolationConstraint(cause)) {
                  case "projects_organization_name_key":
                    return Effect.fail(new ProjectNameTakenError({ name: project.name }));
                  case "projects_scratch_owner_key":
                    return Effect.fail(
                      new ScratchProjectExistsError({ userId: project.createdByUserId }),
                    );
                  default:
                    return unpublished(cause);
                }
              },
            ),
          );
      });
      const listAll = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(projects)
          .where(projectListed)
          .orderBy(asc(projects.name))
          .pipe(Effect.orDie);
        return rows.map(toProject);
      });
      const forMember = Effect.fnUntraced(function* (userId: string, id?: ProjectId) {
        const rows = yield* db
          .select({ project: projects, role: organizationMembers.role })
          .from(projects)
          .innerJoin(
            organizationMembers,
            and(
              eq(organizationMembers.organizationId, projects.organizationId),
              eq(organizationMembers.userId, userId),
            ),
          )
          .where(id === undefined ? projectListed : eq(projects.id, id))
          .orderBy(asc(projects.name), asc(projects.id))
          .pipe(Effect.orDie);
        return rows.map(({ project, role }) => ({
          project: toProject(project),
          viewer: { userId, organizationId: project.organizationId, role },
          removed: retained(project)?.state ?? null,
        }));
      });
      const listForOrganization = Effect.fnUntraced(function* (organizationId: OrganizationId) {
        const rows = yield* db
          .select()
          .from(projects)
          .where(and(projectListed, eq(projects.organizationId, organizationId)))
          .orderBy(asc(projects.name))
          .pipe(Effect.orDie);
        return rows.map(toProject);
      });
      const setName = Effect.fnUntraced(function* (id: ProjectId, name: string) {
        const [row] = yield* db
          .update(projects)
          .set({ name, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(
            Effect.catch((cause) =>
              isUniqueViolation(cause)
                ? Effect.fail(new ProjectNameTakenError({ name }))
                : Effect.die(cause),
            ),
          );
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setVisibility = Effect.fnUntraced(function* (
        id: ProjectId,
        visibility: ProjectVisibility,
      ) {
        const current = yield* byId(id);
        if (visibility === "shared" && current.scratchOwnerUserId !== null)
          return yield* new ScratchProjectPrivate({});
        // The change and the end of the embeds it hides commit together (docs/adr/0031): a failure
        // between them would leave a grant that sharing the project again revives.
        const updated = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* db
                .update(projects)
                .set({ visibility, updatedAt: yield* DateTime.nowAsDate })
                .where(and(eq(projects.id, id), projectListed))
                .returning();
              if (row === undefined) return null;
              yield* revokeUnseenEmbeds(id).pipe(Effect.provideService(MendDB, db));
              return toProject(row);
            }),
          )
          .pipe(Effect.orDie);
        if (updated === null) return yield* new ProjectNotFoundError({ projectId: id });
        yield* notifyEvent(sql, { type: "project", projectId: updated.id });
        return updated;
      });
      const setCreatedBy = Effect.fnUntraced(function* (id: ProjectId, userId: string) {
        // Recovery transfers the content, not the departed person's scratch identity. A removed
        // project is taken over too: only its new creator can then Restore or purge it.
        // The new hands and the end of the embeds they hide commit together (docs/adr/0031).
        const updated = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* db
                .update(projects)
                .set({
                  createdByUserId: userId,
                  scratchOwnerUserId: null,
                  updatedAt: yield* DateTime.nowAsDate,
                })
                .where(eq(projects.id, id))
                .returning();
              if (row === undefined) return null;
              yield* revokeUnseenEmbeds(id).pipe(Effect.provideService(MendDB, db));
              return toProject(row);
            }),
          )
          .pipe(Effect.orDie);
        if (updated === null) return yield* new ProjectNotFoundError({ projectId: id });
        yield* notifyEvent(sql, { type: "project", projectId: updated.id });
        return updated;
      });
      return ProjectsRepo.of({
        create,
        byId,
        byName,
        listAll,
        listForOrganization,
        forMember,
        removedById,
        removedForOrganization,
        storeClaimed,
        byScratchOwner,
        publishInitialized,
        setName,
        setVisibility,
        setCreatedBy,
      });
    });
  static readonly layer: Layer.Layer<ProjectsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
