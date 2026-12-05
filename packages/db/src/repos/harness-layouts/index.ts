import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import { ExecutorRetirementsRepo } from "./executor-retirements.ts";
import { HarnessLayoutsRepo } from "./harness-layouts.ts";
import { LinuxIdentitiesRepo } from "./linux-identities.ts";
import { SharedConversationsRepo } from "./shared-conversations.ts";

export * from "./harness-layouts.ts";
export * from "./linux-identities.ts";
export * from "./shared-conversations.ts";
export * from "./executor-retirements.ts";
export * from "./memory.ts";

/** Every harness layout repository over one database: layouts, Linux identities, shared conversations and executor retirements. */
export const HarnessLayoutReposLayer: Layer.Layer<
  HarnessLayoutsRepo | LinuxIdentitiesRepo | SharedConversationsRepo | ExecutorRetirementsRepo,
  never,
  PgClient.PgClient
> = Layer.mergeAll(
  HarnessLayoutsRepo.layer,
  LinuxIdentitiesRepo.layer,
  SharedConversationsRepo.layer,
  ExecutorRetirementsRepo.layer,
);
