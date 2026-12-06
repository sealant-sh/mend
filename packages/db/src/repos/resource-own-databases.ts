import type { ProjectId, ResourceDefinitionId, WorktreeId } from "@mend/domain";
import type { OwnDatabaseOrigin, OwnDatabaseRemoval } from "@mend/domain/workbench";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { resourceDefinitions, resourceOwnDatabases, worktrees } from "../schema/workbench.ts";

/**
 * A worktree's own databases on a project's database servers (ADR 0019): which it holds, how each
 * was made, and the dump, check and removal its worktree's removal runs before letting one go.
 */
export interface ResourceOwnDatabasesRepoShape {
  readonly ownSelections: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyMap<ResourceDefinitionId, number>>;
  readonly ownDatabases: (
    worktreeId: WorktreeId,
  ) => Effect.Effect<ReadonlyMap<ResourceDefinitionId, OwnDatabaseOrigin>>;
  readonly ownDatabaseRemovals: (
    worktreeId: WorktreeId,
  ) => Effect.Effect<ReadonlyArray<OwnDatabaseRemoval>>;
  /** Active own databases on one project server, including the worktree names for refusals. */
  readonly ownDatabasesForResource: (
    definitionId: ResourceDefinitionId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly worktreeId: WorktreeId; readonly worktreeName: string }>
  >;
  /** Reserves a retry path; archive refresh invalidates an earlier check before saving live data. */
  readonly reserveRemovalDump: (
    worktreeId: WorktreeId,
    definitionId: ResourceDefinitionId,
    dumpName: string,
    at: Date,
    refresh?: boolean,
  ) => Effect.Effect<void>;
  readonly checkRemovalDump: (
    worktreeId: WorktreeId,
    definitionId: ResourceDefinitionId,
    at: Date,
  ) => Effect.Effect<void>;
  readonly removeOwnDatabase: (
    worktreeId: WorktreeId,
    definitionId: ResourceDefinitionId,
    at: Date,
  ) => Effect.Effect<void>;
  readonly recordOwnDatabase: (
    worktreeId: WorktreeId,
    definitionId: ResourceDefinitionId,
    origin: OwnDatabaseOrigin["kind"],
  ) => Effect.Effect<void>;
}

export class ResourceOwnDatabasesRepo extends Context.Service<
  ResourceOwnDatabasesRepo,
  ResourceOwnDatabasesRepoShape
>()("@mend/db/repos/resource-own-databases/ResourceOwnDatabasesRepo") {
  static readonly make: Effect.Effect<ResourceOwnDatabasesRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const ownDatabases = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const rows = yield* db
          .select()
          .from(resourceOwnDatabases)
          .where(
            and(
              eq(resourceOwnDatabases.worktreeId, worktreeId),
              isNull(resourceOwnDatabases.removedAt),
            ),
          )
          .pipe(Effect.orDie);
        return new Map(
          rows.map((row): readonly [ResourceDefinitionId, OwnDatabaseOrigin] => [
            row.definitionId,
            { kind: row.origin, at: row.madeAt },
          ]),
        );
      });

      const ownDatabaseRemovals = (worktreeId: WorktreeId) =>
        db
          .select()
          .from(resourceOwnDatabases)
          .where(eq(resourceOwnDatabases.worktreeId, worktreeId))
          .pipe(
            Effect.orDie,
            Effect.map((rows) =>
              rows.map((row) => ({
                worktreeId: row.worktreeId,
                definitionId: row.definitionId,
                dumpName: row.removalDumpName,
                dumpAt: row.removalDumpAt,
                checkedAt: row.removalCheckedAt,
                removedAt: row.removedAt,
              })),
            ),
          );
      const ownDatabasesForResource = (definitionId: ResourceDefinitionId) =>
        db
          .select({ worktreeId: worktrees.id, worktreeName: worktrees.name })
          .from(resourceOwnDatabases)
          .innerJoin(worktrees, eq(worktrees.id, resourceOwnDatabases.worktreeId))
          .where(
            and(
              eq(resourceOwnDatabases.definitionId, definitionId),
              isNull(resourceOwnDatabases.removedAt),
            ),
          )
          .orderBy(asc(worktrees.name), asc(worktrees.id))
          .pipe(Effect.orDie);
      const reserveRemovalDump = (
        worktreeId: WorktreeId,
        definitionId: ResourceDefinitionId,
        dumpName: string,
        at: Date,
        refresh = false,
      ) =>
        db
          .update(resourceOwnDatabases)
          .set({
            removalDumpName: dumpName,
            removalDumpAt: at,
            ...(refresh ? { removalCheckedAt: null } : {}),
          })
          .where(
            and(
              ownKey(worktreeId, definitionId),
              isNull(resourceOwnDatabases.removedAt),
              ...(refresh ? [] : [isNull(resourceOwnDatabases.removalDumpName)]),
            ),
          )
          .pipe(Effect.orDie, Effect.asVoid);
      const checkRemovalDump = (
        worktreeId: WorktreeId,
        definitionId: ResourceDefinitionId,
        at: Date,
      ) =>
        db
          .update(resourceOwnDatabases)
          .set({ removalCheckedAt: at })
          .where(
            and(ownKey(worktreeId, definitionId), isNull(resourceOwnDatabases.removalCheckedAt)),
          )
          .pipe(Effect.orDie, Effect.asVoid);
      const removeOwnDatabase = (
        worktreeId: WorktreeId,
        definitionId: ResourceDefinitionId,
        at: Date,
      ) =>
        db
          .update(resourceOwnDatabases)
          .set({ removedAt: at })
          .where(and(ownKey(worktreeId, definitionId), isNull(resourceOwnDatabases.removedAt)))
          .pipe(Effect.orDie, Effect.asVoid);

      const recordOwnDatabase = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        definitionId: ResourceDefinitionId,
        origin: OwnDatabaseOrigin["kind"],
      ) {
        yield* db
          .insert(resourceOwnDatabases)
          .values({ worktreeId, definitionId, origin })
          .onConflictDoUpdate({
            target: [resourceOwnDatabases.worktreeId, resourceOwnDatabases.definitionId],
            set: { origin, madeAt: sql`now()` },
          })
          .pipe(Effect.orDie);
      });

      const ownSelections = (projectId: ProjectId) =>
        db
          .select({
            definitionId: resourceOwnDatabases.definitionId,
            n: sql<number>`count(*)::int`,
          })
          .from(resourceOwnDatabases)
          .innerJoin(
            resourceDefinitions,
            eq(resourceDefinitions.id, resourceOwnDatabases.definitionId),
          )
          .where(
            and(
              eq(resourceDefinitions.projectId, projectId),
              isNull(resourceOwnDatabases.removedAt),
            ),
          )
          .groupBy(resourceOwnDatabases.definitionId)
          .pipe(
            Effect.orDie,
            Effect.map((rows) => new Map(rows.map((row) => [row.definitionId, row.n]))),
          );
      return ResourceOwnDatabasesRepo.of({
        ownSelections,
        ownDatabases,
        recordOwnDatabase,
        ownDatabaseRemovals,
        ownDatabasesForResource,
        reserveRemovalDump,
        checkRemovalDump,
        removeOwnDatabase,
      });
    },
  );

  static readonly layer: Layer.Layer<ResourceOwnDatabasesRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}

const ownKey = (worktreeId: WorktreeId, definitionId: ResourceDefinitionId) =>
  and(
    eq(resourceOwnDatabases.worktreeId, worktreeId),
    eq(resourceOwnDatabases.definitionId, definitionId),
  );
