import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { ExecutorCallsRepo } from "./executor-calls.ts";
import { ExecutorConfigurationsRepo } from "./executor-configurations.ts";
import { ExecutorLinksRepo } from "./executor-links.ts";

export * from "./executor-configurations.ts";
export * from "./executor-links.ts";
export * from "./executor-calls.ts";

/** Every Executor repository over one database: configurations, links and calls. */
export const ExecutorReposLayer: Layer.Layer<
  ExecutorConfigurationsRepo | ExecutorLinksRepo | ExecutorCallsRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(
  ExecutorConfigurationsRepo.layer,
  ExecutorLinksRepo.layer,
  ExecutorCallsRepo.layer,
);
