import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { SessionCaptureDrainsRepo } from "./session-capture-drains.ts";
import { SessionCaptureObservationsRepo } from "./session-capture-observations.ts";
import { SessionExecutorEvidenceRepo } from "./session-executor-evidence.ts";
import { SessionExecutorsRepo } from "./session-executors.ts";
import { SessionLaunchRecordsRepo } from "./session-launch-records.ts";
import { SessionLifecycleRepo } from "./session-lifecycle.ts";
import { SessionListsRepo } from "./session-lists.ts";
import { SessionRecoveryReadsRepo } from "./session-recovery-reads.ts";
import { SessionsRepo } from "./sessions.ts";

export * from "./sessions.ts";
export * from "./session-lists.ts";
export * from "./session-lifecycle.ts";
export * from "./session-launch-records.ts";
export * from "./session-launch-log.ts";
export * from "./session-capture-drains.ts";
export * from "./session-capture-observations.ts";
export * from "./session-executor-evidence.ts";
export * from "./session-executors.ts";
export * from "./session-recovery-reads.ts";

/** Every session repository over one database: rows, lists, lifecycle, launch records, capture drains and observations, executors, and the reads that wait storage out. */
export const SessionReposLayer: Layer.Layer<
  | SessionsRepo
  | SessionListsRepo
  | SessionLifecycleRepo
  | SessionLaunchRecordsRepo
  | SessionCaptureDrainsRepo
  | SessionCaptureObservationsRepo
  | SessionExecutorEvidenceRepo
  | SessionExecutorsRepo
  | SessionRecoveryReadsRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(
  SessionsRepo.layer,
  SessionListsRepo.layer,
  SessionLifecycleRepo.layer,
  SessionLaunchRecordsRepo.layer,
  SessionCaptureDrainsRepo.layer,
  SessionCaptureObservationsRepo.layer,
  SessionExecutorEvidenceRepo.layer,
  SessionExecutorsRepo.layer,
  SessionRecoveryReadsRepo.layer,
);
