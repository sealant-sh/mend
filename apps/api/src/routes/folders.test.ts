import { FolderNameTakenError, FoldersRepo } from "@mend/db";
import { FolderId, OrganizationId } from "@mend/domain";
import { Folder } from "@mend/domain/workbench";
import { FolderStore, StoreConfig } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { describe, expect } from "vitest";

import { createFolderWithDirectory } from "./folders.ts";

const input = {
  id: FolderId.make("folder-1"),
  organizationId: OrganizationId.make("org-1"),
  name: "notes",
  createdByUserId: "user-1",
};

/** A disk that records which directories exist, and a repo whose insert the test decides. */
const world = (options: {
  readonly create?: Effect.Effect<void>;
  readonly insert: (
    folder: Parameters<FoldersRepo["Service"]["create"]>[0],
  ) => Effect.Effect<Folder, FolderNameTakenError>;
}) => {
  const directories = new Set<string>();
  const layer = Layer.mergeAll(
    Layer.mock(FolderStore, {
      create: (directory) =>
        Effect.sync(() => directories.add(directory)).pipe(
          Effect.andThen(options.create ?? Effect.void),
          Effect.as(directory),
        ),
      remove: (directory) => Effect.sync(() => void directories.delete(directory)),
    }),
    Layer.mock(FoldersRepo, { create: options.insert }),
    Layer.succeed(StoreConfig, { root: "/store" }),
  );
  return { directories, layer };
};

const folderOf = (folder: Parameters<FoldersRepo["Service"]["create"]>[0]): Folder =>
  new Folder({ ...folder, createdAt: new Date(0), updatedAt: new Date(0) });

describe("createFolderWithDirectory", () => {
  it.effect("keeps the directory once the folder's row exists", () =>
    Effect.gen(function* () {
      const { directories, layer } = world({
        insert: (folder) => Effect.succeed(folderOf(folder)),
      });
      yield* createFolderWithDirectory(input).pipe(Effect.provide(layer));
      expect(directories.size).toBe(1);
    }),
  );

  it.effect("removes the directory when the name is taken", () =>
    Effect.gen(function* () {
      const { directories, layer } = world({
        insert: () => Effect.fail(new FolderNameTakenError({ name: input.name })),
      });
      const exit = yield* createFolderWithDirectory(input).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(directories.size).toBe(0);
    }),
  );

  it.effect("removes the directory when the insert dies (a database outage)", () =>
    Effect.gen(function* () {
      const { directories, layer } = world({
        insert: () => Effect.die(new Error("connection refused")),
      });
      const exit = yield* createFolderWithDirectory(input).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(directories.size).toBe(0);
    }),
  );

  it.effect("removes the directory when the request is interrupted before the row exists", () =>
    Effect.gen(function* () {
      const making = yield* Deferred.make<void>();
      const { directories, layer } = world({
        create: Deferred.succeed(making, undefined).pipe(Effect.andThen(Effect.never)),
        insert: (folder) => Effect.succeed(folderOf(folder)),
      });
      const fiber = yield* createFolderWithDirectory(input).pipe(
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* Deferred.await(making);
      expect(directories.size).toBe(1);
      yield* Fiber.interrupt(fiber);
      expect(directories.size).toBe(0);
    }),
  );
});
