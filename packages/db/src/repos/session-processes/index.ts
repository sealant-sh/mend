import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { SessionProcessObservationsRepo } from "./session-process-observations.ts";
import { SessionProcessesRepo } from "./session-processes.ts";

export * from "./session-processes.ts";
export * from "./session-process-observations.ts";

/** Both session process repositories over one database: the rows and what was observed of each live process. */
export const SessionProcessReposLayer: Layer.Layer<
  SessionProcessesRepo | SessionProcessObservationsRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(SessionProcessesRepo.layer, SessionProcessObservationsRepo.layer);
