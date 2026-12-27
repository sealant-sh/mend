import { Effect, Layer } from "effect";

import { StoreReads, type StoreReadsShape } from "./store-reads.ts";
import { StoreRemotes, type StoreRemotesShape } from "./store-remotes.ts";
import { StoreRepositories, type StoreRepositoriesShape } from "./store-repositories.ts";
import type { StoreServices } from "./store-services.ts";
import { StoreWorktrees, type StoreWorktreesShape } from "./store-worktrees.ts";

/** Every store verb as one object: what a test that writes its store whole implements. */
export type StoreShape = StoreRepositoriesShape &
  StoreWorktreesShape &
  StoreReadsShape &
  StoreRemotesShape;

/** The verbs each store service carries: what splits one test store into its services. */
const VERBS = {
  Repositories: [
    "createRepository",
    "settleCreatedRepository",
    "unsettledRepositories",
    "adopt",
    "copyRepository",
    "setDefaultBranch",
    "removeRepository",
    "removeProjectDirectory",
    "refreshFromOrigin",
    "listBranches",
    "retainedStoreProblem",
    "projectDiskUsage",
    "removeProjectStore",
    "freshenBase",
  ],
  Worktrees: [
    "createWorktree",
    "forkWorktree",
    "createLocalWorktree",
    "resolveBase",
    "renameBranch",
    "resetWorktree",
    "removeWorktree",
    "removeWorktreeForce",
    "checkpoint",
    "headSha",
  ],
  Reads: [
    "diffRange",
    "diffWorktree",
    "worktreeMatchesCommit",
    "changedFiles",
    "diffFileFacts",
    "diffFileFactsBounded",
    "listWorktreeFiles",
    "readBlob",
    "openRawWorktreeFile",
    "readWorktreeFile",
    "grep",
    "listTreeFiles",
    "listSubtreeBlobs",
    "listTopLevel",
  ],
  Remotes: [
    "cloneReference",
    "refreshReference",
    "removeReference",
    "landingCommit",
    "push",
    "probeRemote",
    "bundle",
    "admitHandoff",
    "sweepHandoffQuarantines",
  ],
} as const;

const only = (verbs: ReadonlyArray<string>, partial: Partial<StoreShape>) =>
  Object.fromEntries(Object.entries(partial).filter(([verb]) => verbs.includes(verb)));

/** Every store service from one test store whole. */
export const storeLayerOf = (store: StoreShape): Layer.Layer<StoreServices> =>
  Layer.mergeAll(
    Layer.succeed(StoreRepositories, store),
    Layer.succeed(StoreWorktrees, store),
    Layer.succeed(StoreReads, store),
    Layer.succeed(StoreRemotes, store),
  );

/** Every store service mocked from the verbs a test writes; any other verb dies when called. */
export const storeMock = (partial: Partial<StoreShape>): Layer.Layer<StoreServices> =>
  Layer.mergeAll(
    Layer.mock(StoreRepositories, only(VERBS.Repositories, partial)),
    Layer.mock(StoreWorktrees, only(VERBS.Worktrees, partial)),
    Layer.mock(StoreReads, only(VERBS.Reads, partial)),
    Layer.mock(StoreRemotes, only(VERBS.Remotes, partial)),
  );

/** The store services in context, read back as one object: what a test calls. */
export const testStore: Effect.Effect<StoreShape, never, StoreServices> = Effect.gen(function* () {
  return {
    ...(yield* StoreRepositories),
    ...(yield* StoreWorktrees),
    ...(yield* StoreReads),
    ...(yield* StoreRemotes),
  };
});
