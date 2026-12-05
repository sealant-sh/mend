import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import { SessionHistoryRepo } from "./session-history.ts";
import { SessionMergeBacksRepo } from "./session-merge-backs.ts";
import { SessionRollbackWorkersRepo } from "./session-rollback-workers.ts";
import { SessionRollbacksRepo } from "./session-rollbacks.ts";

export * from "./session-history.ts";
export * from "./session-rollbacks.ts";
export * from "./session-rollback-workers.ts";
export * from "./session-merge-backs.ts";

/** Every session history repository over one database: evidence and forks, rollbacks, their workers, and merge-backs. */
export const SessionHistoryReposLayer: Layer.Layer<
  SessionHistoryRepo | SessionRollbacksRepo | SessionRollbackWorkersRepo | SessionMergeBacksRepo,
  never,
  PgClient.PgClient
> = Layer.mergeAll(
  SessionHistoryRepo.layer,
  SessionRollbacksRepo.layer,
  SessionRollbackWorkersRepo.layer,
  SessionMergeBacksRepo.layer,
);
