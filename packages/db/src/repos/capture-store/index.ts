import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { CaptureChainsRepo } from "./capture-chains.ts";
import { CaptureRetentionRepo } from "./capture-retention.ts";
import { CaptureSealsRepo } from "./capture-seals.ts";
import { CaptureSummariesRepo } from "./capture-summaries.ts";
import { CaptureUploadAuthorityRepo } from "./capture-upload-authority.ts";

export * from "./capture-chains.ts";
export * from "./capture-seals.ts";
export * from "./capture-summaries.ts";
export * from "./capture-upload-authority.ts";
export * from "./capture-retention.ts";

/** Every capture store repository over one database: chains and leases, seals, summaries, upload authority and retention. */
export const CaptureStoreReposLayer: Layer.Layer<
  | CaptureChainsRepo
  | CaptureSealsRepo
  | CaptureSummariesRepo
  | CaptureUploadAuthorityRepo
  | CaptureRetentionRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(
  CaptureChainsRepo.layer,
  CaptureSealsRepo.layer,
  CaptureSummariesRepo.layer,
  CaptureUploadAuthorityRepo.layer,
  CaptureRetentionRepo.layer,
);
