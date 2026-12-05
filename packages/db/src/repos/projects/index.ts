import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { ProjectSettingsRepo } from "./project-settings.ts";
import { ProjectsRepo } from "./projects.ts";

export * from "./projects.ts";
export * from "./project-settings.ts";

/** Both project repositories over one database: the projects themselves and each project's settings. */
export const ProjectReposLayer: Layer.Layer<
  ProjectsRepo | ProjectSettingsRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(ProjectsRepo.layer, ProjectSettingsRepo.layer);
