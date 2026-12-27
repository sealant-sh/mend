import { PgClient } from "@effect/sql-pg";
import { type ProjectId, WorkspaceImage } from "@mend/domain";
import {
  FeatureMap,
  emptyFeatureMap,
  splitMapFiles,
  type FeatureMapSnapshot,
  Project,
  type AutomationChoice,
  type GitAuthMode,
} from "@mend/domain/workbench";
import { and, eq, asc, inArray } from "drizzle-orm";
import { Schema, DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { projects, projectRepositories } from "../../schema/workbench.ts";
import { ProjectNotFoundError, projectListed } from "../projects.ts";
import { toProject } from "./internal.ts";

/** A project's own settings: automation, landing, git access, workspace image, dotfiles, shell profile, resources, skills, hot workspaces and install. */
export interface ProjectSettingsRepoShape {
  readonly featureFile: (id: ProjectId, file: string) => Effect.Effect<string | null>;
  readonly runningFeatureMaps: () => Effect.Effect<readonly ProjectId[]>;
  readonly featureMap: (id: ProjectId) => Effect.Effect<FeatureMapSnapshot>;
  readonly featureMapsForProjects: (
    ids: ReadonlyArray<ProjectId>,
  ) => Effect.Effect<ReadonlyArray<{ readonly projectId: ProjectId; readonly map: FeatureMap }>>;
  /** A stale editor gets null and retains its draft. */
  readonly saveFeatureMap: (
    id: ProjectId,
    snapshot: FeatureMapSnapshot,
  ) => Effect.Effect<number | null>;
  /** The project's stance on the cascade switches (instance → organization → project), replaced together. */
  readonly setAutomation: (
    id: ProjectId,
    choices: {
      readonly autoTour: AutomationChoice;
      readonly autoSuggest: AutomationChoice;
      readonly autoName: AutomationChoice;
      readonly backgroundSessions: AutomationChoice;
      /** "Land when a turn completes"; absent keeps the project's stance. */
      readonly autoLand?: AutomationChoice;
    },
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** "Land when a turn completes" (docs/adr/0007-landing.md), over the Settings default. */
  readonly setAutoLand: (
    id: ProjectId,
    choice: AutomationChoice,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** How host-side git authenticates to this project's remote (docs/GIT-ACCESS.md). */
  readonly setGitAuthMode: (
    id: ProjectId,
    mode: GitAuthMode,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** Replace the project's own workspace image. */
  readonly setWorkspaceImage: (
    id: ProjectId,
    image: WorkspaceImage,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** Whether sessions here receive the launching user's dotfiles. */
  readonly setApplyDotfiles: (
    id: ProjectId,
    applyDotfiles: boolean,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** Whether a zsh launch writes Mend's default shell profile where no file exists. */
  readonly setDefaultShellProfile: (
    id: ProjectId,
    defaultShellProfile: boolean,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  readonly setNewWorktreesUseProjectResources: (
    id: ProjectId,
    newWorktreesUseProjectResources: boolean,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** Whether sessions inherit the launching user's skills in addition to project skills. */
  readonly setInheritUserSkills: (
    id: ProjectId,
    inheritUserSkills: boolean,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** How many hot workspaces to keep ready for new sessions (0 = none). */
  readonly setHotSessions: (
    id: ProjectId,
    hotSessions: number,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** The install command (null = detect from the base tree's lockfile). */
  readonly setInstallCommand: (
    id: ProjectId,
    installCommand: string | null,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
  /** "Automatic install": whether Mend runs an install command for this project at all. */
  readonly setInstallEnabled: (
    id: ProjectId,
    installEnabled: boolean,
  ) => Effect.Effect<Project, ProjectNotFoundError>;
}

/** A project's own settings: automation, landing, git access, workspace image, dotfiles, shell profile, resources, skills, hot workspaces and install. */
export class ProjectSettingsRepo extends Context.Service<
  ProjectSettingsRepo,
  ProjectSettingsRepoShape
>()("@mend/db/repos/projects/ProjectSettingsRepo") {
  static readonly make: Effect.Effect<ProjectSettingsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const sql = yield* PgClient.PgClient;
      const setAutomation = Effect.fnUntraced(function* (
        id: ProjectId,
        choices: {
          readonly autoTour: AutomationChoice;
          readonly autoSuggest: AutomationChoice;
          readonly autoName: AutomationChoice;
          readonly backgroundSessions: AutomationChoice;
          readonly autoLand?: AutomationChoice;
        },
      ) {
        const { autoLand, ...cascade } = choices;
        const [row] = yield* db
          .update(projects)
          .set({
            ...cascade,
            ...(autoLand === undefined ? {} : { autoLand }),
            updatedAt: yield* DateTime.nowAsDate,
          })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setAutoLand = Effect.fnUntraced(function* (id: ProjectId, choice: AutomationChoice) {
        const [row] = yield* db
          .update(projects)
          .set({ autoLand: choice, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      /** What the first repository holds and the project mirrors, written to both or neither. */
      const setOnFirstRepository = Effect.fnUntraced(function* (
        id: ProjectId,
        change: { readonly gitAuthMode: GitAuthMode } | { readonly installCommand: string | null },
      ) {
        const at = { ...change, updatedAt: yield* DateTime.nowAsDate };
        const row = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [project] = yield* db
                .update(projects)
                .set(at)
                .where(and(eq(projects.id, id), projectListed))
                .returning();
              if (project === undefined) return null;
              const first = db
                .select({ id: projectRepositories.id })
                .from(projectRepositories)
                .where(eq(projectRepositories.projectId, id))
                .orderBy(asc(projectRepositories.position))
                .limit(1);
              yield* db
                .update(projectRepositories)
                .set(at)
                .where(inArray(projectRepositories.id, first));
              return project;
            }),
          )
          .pipe(Effect.orDie);
        if (row === null) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setGitAuthMode = (id: ProjectId, gitAuthMode: GitAuthMode) =>
        setOnFirstRepository(id, { gitAuthMode });
      const setWorkspaceImage = Effect.fnUntraced(function* (id: ProjectId, image: WorkspaceImage) {
        const [row] = yield* db
          .update(projects)
          .set({ workspaceImage: image, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setApplyDotfiles = Effect.fnUntraced(function* (id: ProjectId, applyDotfiles: boolean) {
        const [row] = yield* db
          .update(projects)
          .set({ applyDotfiles, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setDefaultShellProfile = Effect.fnUntraced(function* (
        id: ProjectId,
        defaultShellProfile: boolean,
      ) {
        const [row] = yield* db
          .update(projects)
          .set({ defaultShellProfile, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setNewWorktreesUseProjectResources = Effect.fnUntraced(function* (
        id: ProjectId,
        newWorktreesUseProjectResources: boolean,
      ) {
        const [row] = yield* db
          .update(projects)
          .set({ newWorktreesUseProjectResources, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setInheritUserSkills = Effect.fnUntraced(function* (
        id: ProjectId,
        inheritUserSkills: boolean,
      ) {
        const [row] = yield* db
          .update(projects)
          .set({ inheritUserSkills, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setHotSessions = Effect.fnUntraced(function* (id: ProjectId, hotSessions: number) {
        const [row] = yield* db
          .update(projects)
          .set({ hotSessions, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      const setInstallCommand = (id: ProjectId, installCommand: string | null) =>
        setOnFirstRepository(id, { installCommand });
      const setInstallEnabled = Effect.fnUntraced(function* (
        id: ProjectId,
        installEnabled: boolean,
      ) {
        const [row] = yield* db
          .update(projects)
          .set({ installEnabled, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
      return ProjectSettingsRepo.of({
        featureFile: (id, file) =>
          sql<{
            data: string | null;
          }>`SELECT attachments ->> ${file}::text AS data FROM project_feature_maps WHERE project_id=${id}`.pipe(
            Effect.map((rows) => rows[0]?.data ?? null),
            Effect.orDie,
          ),
        runningFeatureMaps: () =>
          sql<{ id: ProjectId }>`SELECT project_id AS id FROM project_feature_maps
          WHERE document @? '$.changes[*].run.id'`.pipe(
            Effect.map((rows) => rows.map((r) => r.id)),
            Effect.orDie,
          ),
        featureMapsForProjects: Effect.fnUntraced(function* (ids) {
          if (ids.length === 0) return [];
          const rows = yield* sql<{
            id: ProjectId;
            document: unknown;
          }>`SELECT m.project_id AS id, m.document
            FROM project_feature_maps m JOIN projects p ON p.id=m.project_id
            WHERE m.project_id IN ${sql.in([...ids])} AND p.removed_at IS NULL`.pipe(Effect.orDie);
          const decoded: Array<{ readonly projectId: ProjectId; readonly map: FeatureMap }> = [];
          for (const row of rows) {
            const map = yield* Schema.decodeUnknownEffect(FeatureMap)(row.document).pipe(
              Effect.orDie,
            );
            decoded.push({ projectId: row.id, map });
          }
          return decoded;
        }),
        featureMap: Effect.fnUntraced(function* (id) {
          const [row] = yield* sql<{
            revision: number;
            document: unknown;
            environment: string;
            configuration: string;
          }>`SELECT m.revision, m.document,
              concat(p.environment_revision, '/', p.secret_revision) AS environment,
              encode(sha256(convert_to(jsonb_build_array(p.workspace_image, p.install_enabled,
                r.install_command, p.apply_dotfiles, p.default_shell_profile, p.inherit_user_skills,
                p.workspace_service_account, p.cluster_binding_revision, r.default_branch, r.adopted_sha)::text, 'UTF8')), 'hex') AS configuration
            FROM project_feature_maps m JOIN projects p ON p.id=m.project_id
              JOIN project_repositories r ON r.project_id=p.id
            WHERE m.project_id = ${id} AND p.removed_at IS NULL ORDER BY r.position LIMIT 1`.pipe(
            Effect.orDie,
          );
          if (!row) return { revision: 0, map: emptyFeatureMap };
          const map = yield* Schema.decodeUnknownEffect(FeatureMap)(row.document).pipe(
            Effect.orDie,
          );
          return {
            revision: row.revision,
            map,
            context: { environment: row.environment, configuration: row.configuration },
          };
        }),
        saveFeatureMap: Effect.fnUntraced(function* (id, { revision, map }) {
          const { document, uploads } = splitMapFiles(map);
          const body = JSON.stringify(document);
          const files = JSON.stringify(uploads);
          const [row] = yield* (
            revision === 0
              ? sql<{
                  revision: number;
                }>`INSERT INTO project_feature_maps (project_id, revision, document,attachments)
               VALUES (${id}, 1, ${body}::jsonb,${files}::jsonb) ON CONFLICT DO NOTHING RETURNING revision`
              : sql<{
                  revision: number;
                }>`UPDATE project_feature_maps SET revision=revision+1, document=${body}::jsonb,attachments=CASE WHEN ${files} = '{}' THEN attachments ELSE ${files}::jsonb || attachments END
               WHERE project_id=${id} AND revision=${revision} RETURNING revision`
          ).pipe(Effect.orDie);
          return row?.revision ?? null;
        }),
        setAutomation,
        setAutoLand,
        setGitAuthMode,
        setWorkspaceImage,
        setApplyDotfiles,
        setDefaultShellProfile,
        setNewWorktreesUseProjectResources,
        setInheritUserSkills,
        setHotSessions,
        setInstallCommand,
        setInstallEnabled,
      });
    });
  static readonly layer: Layer.Layer<ProjectSettingsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
