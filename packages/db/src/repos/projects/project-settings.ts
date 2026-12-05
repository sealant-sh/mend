import { PgClient } from "@effect/sql-pg";
import { type ProjectId, WorkspaceImage } from "@mend/domain";
import { Project, type AutomationChoice, type GitAuthMode } from "@mend/domain/workbench";
import { and, eq } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { projects } from "../../schema/workbench.ts";
import { ProjectNotFoundError, projectListed } from "../projects.ts";
import { toProject } from "./internal.ts";

/** A project's own settings: automation, landing, git access, workspace image, dotfiles, shell profile, resources, skills, hot workspaces and install. */
export interface ProjectSettingsRepoShape {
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
      const setGitAuthMode = Effect.fnUntraced(function* (id: ProjectId, mode: GitAuthMode) {
        const [row] = yield* db
          .update(projects)
          .set({ gitAuthMode: mode, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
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
      const setInstallCommand = Effect.fnUntraced(function* (
        id: ProjectId,
        installCommand: string | null,
      ) {
        const [row] = yield* db
          .update(projects)
          .set({ installCommand, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(projects.id, id), projectListed))
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId: id });
        const updated = toProject(row);
        yield* notifyEvent(sql, { type: "project", projectId: id });
        return updated;
      });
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
