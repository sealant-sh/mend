import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { AgentMemoryHomesRepo } from "./agent-memory-homes.ts";
import { AgentMemoryImportsRepo } from "./agent-memory-imports.ts";
import { AgentMemoryRepo } from "./agent-memory.ts";

export * from "./agent-memory.ts";
export * from "./agent-memory-imports.ts";
export * from "./agent-memory-homes.ts";

/** Every agent memory repository over one database: the stored files, imports from a person's machine, and capture-mode homes. */
export const AgentMemoryReposLayer: Layer.Layer<
  AgentMemoryRepo | AgentMemoryImportsRepo | AgentMemoryHomesRepo,
  never,
  MendDB
> = Layer.mergeAll(AgentMemoryRepo.layer, AgentMemoryImportsRepo.layer, AgentMemoryHomesRepo.layer);
