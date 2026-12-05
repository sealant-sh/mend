import { Layer } from "effect";

import type { StoreConfig } from "./store.ts";
import { StoreReads } from "./store-reads.ts";
import { StoreRemotes } from "./store-remotes.ts";
import { StoreRepositories } from "./store-repositories.ts";
import { StoreWorktrees } from "./store-worktrees.ts";

/** Every store service: what a process that keeps project repositories provides. */
export type StoreServices = StoreRepositories | StoreWorktrees | StoreReads | StoreRemotes;

/** Every store service over one `StoreConfig`: the composition root's and a test's store. */
export const StoreServicesLayer: Layer.Layer<StoreServices, never, StoreConfig> = Layer.mergeAll(
  StoreRepositories.layer,
  StoreWorktrees.layer,
  StoreReads.layer,
  StoreRemotes.layer,
);
