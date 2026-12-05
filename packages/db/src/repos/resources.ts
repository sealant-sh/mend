import { ProjectId, ResourceDefinitionId, WorktreeId } from "@mend/domain";
import {
  type ImageDigest,
  type OwnDatabaseOrigin,
  type OwnDatabaseRemoval,
  pinImage,
  ResourceDefinition,
  ResourceRefusal,
  type ResourceBindingRows,
  ResourceSpecDigest,
  resourceSpecDigest,
  resourceDefinitionRefusals,
  envCollisionRefusals,
  type WorktreeChoice,
  choiceInEffect,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import {
  projects,
  resourceDefinitions,
  resourceInstances,
  resourceOwnDatabases,
  resourceSelections,
  worktrees,
} from "../schema/workbench.ts";

/** A resource's stable project/name identity, also the base of its Sealant keys. */
export interface StoredResourceIdentity {
  readonly id: ResourceDefinitionId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly createdAt: Date;
}

/** The definition and image that an explicit start remembered at one level. */
export interface StoredResourceInstance {
  readonly id: ResourceDefinitionId;
  readonly projectId: ProjectId;
  readonly worktreeId: WorktreeId | null;
  readonly spec: ResourceDefinition;
  readonly specDigest: ResourceSpecDigest;
  readonly imageDigest: ImageDigest;
  readonly image: string;
  readonly startedBy: string;
  readonly startedAt: Date;
  readonly updatedAt: Date;
}

/** One remembered instance and the worktree's effective choice of its resource. */
export interface DefinitionWithChoice {
  readonly definition: StoredResourceInstance;
  readonly choice: WorktreeChoice;
}

/** Stored inputs for one worktree's status, sharing a project's definitions across a batch. */
export interface ResourceWorktreeFacts {
  readonly listed: ReadonlyArray<DefinitionWithChoice>;
  readonly bindings: ResourceBindingRows;
  readonly owns: ReadonlyMap<ResourceDefinitionId, OwnDatabaseOrigin>;
}

/** The choice persisted for a single worktree and identity. */
export interface StoredSelection {
  readonly worktreeId: WorktreeId;
  readonly definitionId: ResourceDefinitionId;
  readonly mode: WorktreeChoice;
  readonly chosenBy: string | null;
  readonly chosenAt: Date;
}

export class ResourceDefinitionRefusedError extends Schema.TaggedError<ResourceDefinitionRefusedError>()(
  "ResourceDefinitionRefusedError",
  { name: Schema.String, refusals: Schema.Array(ResourceRefusal) },
) {}
export class ResourceDefinitionNotFoundError extends Schema.TaggedError<ResourceDefinitionNotFoundError>()(
  "ResourceDefinitionNotFoundError",
  { id: ResourceDefinitionId },
) {}
export class ResourceSelectionRefusedError extends Schema.TaggedError<ResourceSelectionRefusedError>()(
  "ResourceSelectionRefusedError",
  { definitionId: ResourceDefinitionId, name: Schema.String, refusal: ResourceRefusal },
) {}

/** Stored resource identities, remembered instances, selections and retained own-database inventory. */
export class ResourcesRepo extends Context.Service<
  ResourcesRepo,
  {
    readonly ensureIdentity: (
      projectId: ProjectId,
      name: string,
    ) => Effect.Effect<StoredResourceIdentity, ResourceDefinitionRefusedError>;
    readonly remember: (
      projectId: ProjectId,
      resourceId: ResourceDefinitionId,
      worktreeId: WorktreeId | null,
      spec: ResourceDefinition,
      imageDigest: ImageDigest,
      by: string,
    ) => Effect.Effect<StoredResourceInstance, ResourceDefinitionRefusedError>;
    readonly removeInstance: (
      resourceId: ResourceDefinitionId,
      worktreeId: WorktreeId | null,
    ) => Effect.Effect<void>;
    readonly listForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<StoredResourceInstance>>;
    readonly listIdentities: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<StoredResourceIdentity>>;
    readonly listWithChoices: (
      projectId: ProjectId,
      worktreeId: WorktreeId | null,
    ) => Effect.Effect<ReadonlyArray<DefinitionWithChoice>>;
    /** Reads the project's instances once and all requested worktrees' stored facts in batches. */
    readonly listForWorktrees: (
      projectId: ProjectId,
      worktreeIds: ReadonlyArray<WorktreeId>,
    ) => Effect.Effect<ReadonlyMap<WorktreeId, ResourceWorktreeFacts>>;
    readonly bindingRows: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
    ) => Effect.Effect<ResourceBindingRows>;
    /** Project server, or a legacy worktree instance when no project instance exists. */
    readonly byName: (
      projectId: ProjectId,
      name: string,
    ) => Effect.Effect<StoredResourceInstance | null>;
    readonly declaredNames: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
    readonly setSelection: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
      definitionId: ResourceDefinitionId,
      mode: WorktreeChoice,
      chosenBy: string,
    ) => Effect.Effect<
      StoredSelection,
      ResourceDefinitionNotFoundError | ResourceSelectionRefusedError
    >;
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
>()("@mend/db/ResourcesRepo") {
  /** Writes serialize with project removal; no database lock spans a registry or sealant call. */
  static readonly layer: Layer.Layer<ResourcesRepo, never, MendDB> = Layer.effect(
    ResourcesRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;
      const fence = (tx: Pick<typeof db, "select">, projectId: ProjectId, name: string) =>
        Effect.gen(function* () {
          const [project] = yield* tx
            .select({
              marked: sql<boolean>`removal_fence_marked(${projects.removalPhase}, ${projects.removalSince})`,
              removed: projects.removedAt,
            })
            .from(projects)
            .where(eq(projects.id, projectId))
            .for("no key update");
          if (project === undefined || project.marked || project.removed !== null)
            return yield* new ResourceDefinitionRefusedError({
              name,
              refusals: [
                {
                  key: "project",
                  message: "is being removed or was removed · restore it before starting resources",
                },
              ],
            });
        });
      const queryErrorsDie = {
        EffectDrizzleQueryError: (error: unknown) => Effect.die(error),
        SqlError: (error: unknown) => Effect.die(error),
      };
      const listIdentities = (projectId: ProjectId) =>
        db
          .select()
          .from(resourceDefinitions)
          .where(eq(resourceDefinitions.projectId, projectId))
          .orderBy(asc(resourceDefinitions.createdAt), asc(resourceDefinitions.name))
          .pipe(Effect.orDie);
      const ensureIdentity = (projectId: ProjectId, name: string) =>
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* fence(tx, projectId, name);
              const [row] = yield* tx
                .insert(resourceDefinitions)
                .values({
                  id: ResourceDefinitionId.make(`rdef_${crypto.randomUUID()}`),
                  projectId,
                  name,
                })
                .onConflictDoUpdate({
                  target: [resourceDefinitions.projectId, resourceDefinitions.name],
                  set: { name },
                })
                .returning();
              if (row === undefined)
                return yield* Effect.die(new Error("resource identity insert returned no row"));
              return row;
            }),
          )
          .pipe(Effect.catchTags(queryErrorsDie));
      const remember = (
        projectId: ProjectId,
        resourceId: ResourceDefinitionId,
        worktreeId: WorktreeId | null,
        spec: ResourceDefinition,
        imageDigest: ImageDigest,
        by: string,
      ) =>
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* fence(tx, projectId, spec.name);
              const [identity] = yield* tx
                .select()
                .from(resourceDefinitions)
                .where(
                  and(
                    eq(resourceDefinitions.id, resourceId),
                    eq(resourceDefinitions.projectId, projectId),
                  ),
                )
                .for("update");
              if (identity === undefined)
                return yield* Effect.die(new Error("resource identity is absent"));
              const others = yield* tx
                .select({ spec: resourceInstances.spec })
                .from(resourceInstances)
                .innerJoin(
                  resourceDefinitions,
                  eq(resourceInstances.resourceId, resourceDefinitions.id),
                )
                .where(eq(resourceDefinitions.projectId, projectId));
              const definitions = yield* Effect.forEach(others, (row) =>
                decodeSpec(row.spec).pipe(Effect.orDie),
              );
              const refusals = [
                ...resourceDefinitionRefusals(spec),
                ...envCollisionRefusals([
                  ...definitions.filter((other) => other.name !== spec.name),
                  spec,
                ])
                  .filter((entry) => entry.resource === spec.name)
                  .map((entry) => entry.refusal),
              ];
              if (pinImage(spec.image, imageDigest) === null)
                refusals.push({
                  key: "image",
                  message: `names another digest than ${imageDigest}`,
                });
              if (refusals.length > 0)
                return yield* new ResourceDefinitionRefusedError({ name: spec.name, refusals });
              const values = {
                spec: yield* Schema.encodeEffect(ResourceDefinition)(spec).pipe(Effect.orDie),
                specDigest: resourceSpecDigest(spec),
                imageDigest,
                startedBy: by,
              };
              const [held] = yield* tx
                .select()
                .from(resourceInstances)
                .where(instanceWhere(resourceId, worktreeId));
              const [row] =
                held === undefined
                  ? yield* tx
                      .insert(resourceInstances)
                      .values({ resourceId, worktreeId, ...values })
                      .returning()
                  : yield* tx
                      .update(resourceInstances)
                      .set({ ...values, startedAt: sql`now()`, updatedAt: sql`now()` })
                      .where(instanceWhere(resourceId, worktreeId))
                      .returning();
              if (row === undefined)
                return yield* Effect.die(new Error("resource instance write returned no row"));
              return yield* toInstance(identity, row);
            }),
          )
          .pipe(Effect.catchTags(queryErrorsDie));
      const removeInstance = (resourceId: ResourceDefinitionId, worktreeId: WorktreeId | null) =>
        db
          .delete(resourceInstances)
          .where(instanceWhere(resourceId, worktreeId))
          .pipe(Effect.orDie, Effect.asVoid);
      const listForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .select({ identity: resourceDefinitions, instance: resourceInstances })
          .from(resourceDefinitions)
          .innerJoin(resourceInstances, eq(resourceDefinitions.id, resourceInstances.resourceId))
          .where(eq(resourceDefinitions.projectId, projectId))
          .orderBy(asc(resourceDefinitions.createdAt))
          .pipe(Effect.orDie);
        return yield* Effect.forEach(rows, ({ identity, instance }) =>
          toInstance(identity, instance),
        );
      });
      const byName = (projectId: ProjectId, name: string) =>
        listForProject(projectId).pipe(
          Effect.map(
            (rows) =>
              rows.find((row) => row.spec.name === name && row.worktreeId === null) ??
              rows.find((row) => row.spec.name === name) ??
              null,
          ),
        );
      const declaredNames = (projectId: ProjectId) =>
        listIdentities(projectId).pipe(Effect.map((rows) => rows.map((row) => row.name)));
      const setSelection = (
        projectId: ProjectId,
        worktreeId: WorktreeId,
        definitionId: ResourceDefinitionId,
        mode: WorktreeChoice,
        chosenBy: string,
      ) =>
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              const [identity] = yield* tx
                .select()
                .from(resourceDefinitions)
                .where(
                  and(
                    eq(resourceDefinitions.id, definitionId),
                    eq(resourceDefinitions.projectId, projectId),
                  ),
                )
                .for("update");
              if (identity === undefined)
                return yield* new ResourceDefinitionNotFoundError({ id: definitionId });
              const [worktree] = yield* tx
                .select()
                .from(worktrees)
                .where(and(eq(worktrees.id, worktreeId), eq(worktrees.projectId, projectId)));
              if (worktree === undefined)
                return yield* new ResourceSelectionRefusedError({
                  definitionId,
                  name: identity.name,
                  refusal: { key: "worktree", message: "is not a worktree of this project" },
                });
              const [row] = yield* tx
                .insert(resourceSelections)
                .values({ worktreeId, definitionId, mode, chosenBy })
                .onConflictDoUpdate({
                  target: [resourceSelections.worktreeId, resourceSelections.definitionId],
                  set: { mode, chosenBy, chosenAt: sql`now()` },
                })
                .returning();
              if (row === undefined)
                return yield* Effect.die(new Error("resource selection write returned no row"));
              return row;
            }),
          )
          .pipe(Effect.catchTags(queryErrorsDie));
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

      const ownDatabasesForWorktrees = Effect.fnUntraced(function* (
        worktreeIds: ReadonlyArray<WorktreeId>,
      ) {
        const result = new Map<WorktreeId, Map<ResourceDefinitionId, OwnDatabaseOrigin>>();
        if (worktreeIds.length === 0) return result;
        const rows = yield* db
          .select()
          .from(resourceOwnDatabases)
          .where(
            and(
              inArray(resourceOwnDatabases.worktreeId, [...new Set(worktreeIds)]),
              isNull(resourceOwnDatabases.removedAt),
            ),
          )
          .pipe(Effect.orDie);
        for (const row of rows) {
          let held = result.get(row.worktreeId);
          if (held === undefined) {
            held = new Map();
            result.set(row.worktreeId, held);
          }
          held.set(row.definitionId, { kind: row.origin, at: row.madeAt });
        }
        return result;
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

      const bindingRows = Effect.fnUntraced(function* (
        projectId: ProjectId,
        worktreeId: WorktreeId,
      ): Effect.fn.Return<ResourceBindingRows> {
        const resources = yield* listIdentities(projectId);
        const instances = yield* listForProject(projectId);
        const [worktree] = yield* db
          .select({ uses: worktrees.usesProjectResources })
          .from(worktrees)
          .where(and(eq(worktrees.id, worktreeId), eq(worktrees.projectId, projectId)))
          .pipe(Effect.orDie);
        const selections = yield* db
          .select()
          .from(resourceSelections)
          .where(eq(resourceSelections.worktreeId, worktreeId))
          .pipe(Effect.orDie);
        return {
          worktreeId,
          usesProjectResources: worktree?.uses ?? false,
          resources,
          instances: instances.map((row) => ({
            resourceId: row.id,
            worktreeId: row.worktreeId,
            spec: row.spec,
          })),
          selections: selections.map((row) => ({ resourceId: row.definitionId, mode: row.mode })),
          ownDatabases: new Set((yield* ownDatabases(worktreeId)).keys()),
        };
      });
      const choicesOf = (
        instances: ReadonlyArray<StoredResourceInstance>,
        rows: ResourceBindingRows,
      ): ReadonlyArray<DefinitionWithChoice> =>
        rows.resources.flatMap((identity): ReadonlyArray<DefinitionWithChoice> => {
          const choice = choiceInEffect(
            rows.selections.find((row) => row.resourceId === identity.id)?.mode ?? null,
            rows.usesProjectResources,
          );
          const project = instances.find(
            (row) => row.id === identity.id && row.worktreeId === null,
          );
          const own = instances.find(
            (row) => row.id === identity.id && row.worktreeId === rows.worktreeId,
          );
          const definition = choice === "worktree" ? (own ?? project) : (project ?? own);
          return definition === undefined ? [] : [{ definition, choice }];
        });

      const listWithChoices = Effect.fnUntraced(function* (
        projectId: ProjectId,
        worktreeId: WorktreeId | null,
      ) {
        const instances = yield* listForProject(projectId);
        if (worktreeId === null)
          return instances.map((definition) => ({
            definition,
            choice: definition.worktreeId === null ? ("project" as const) : ("worktree" as const),
          }));
        const rows = yield* bindingRows(projectId, worktreeId);
        return choicesOf(instances, rows);
      });
      const listForWorktrees = Effect.fnUntraced(function* (
        projectId: ProjectId,
        worktreeIds: ReadonlyArray<WorktreeId>,
      ) {
        const result = new Map<WorktreeId, ResourceWorktreeFacts>();
        const ids = [...new Set(worktreeIds)];
        if (ids.length === 0) return result;
        const [resources, instances, worktreeRows, selections, origins] = yield* Effect.all(
          [
            listIdentities(projectId),
            listForProject(projectId),
            db
              .select({ id: worktrees.id, uses: worktrees.usesProjectResources })
              .from(worktrees)
              .where(and(eq(worktrees.projectId, projectId), inArray(worktrees.id, ids)))
              .pipe(Effect.orDie),
            db
              .select({
                worktreeId: resourceSelections.worktreeId,
                resourceId: resourceSelections.definitionId,
                mode: resourceSelections.mode,
              })
              .from(resourceSelections)
              .innerJoin(
                resourceDefinitions,
                eq(resourceDefinitions.id, resourceSelections.definitionId),
              )
              .where(
                and(
                  eq(resourceDefinitions.projectId, projectId),
                  inArray(resourceSelections.worktreeId, ids),
                ),
              )
              .pipe(Effect.orDie),
            ownDatabasesForWorktrees(ids),
          ],
          { concurrency: 4 },
        );
        const uses = new Map(worktreeRows.map((row) => [row.id, row.uses]));
        for (const id of ids) {
          const owns = origins.get(id) ?? new Map<ResourceDefinitionId, OwnDatabaseOrigin>();
          const bindings: ResourceBindingRows = {
            worktreeId: id,
            usesProjectResources: uses.get(id) ?? false,
            resources,
            instances: instances.map((row) => ({
              resourceId: row.id,
              worktreeId: row.worktreeId,
              spec: row.spec,
            })),
            selections: selections.filter((row) => row.worktreeId === id),
            ownDatabases: new Set(owns.keys()),
          };
          result.set(id, { listed: choicesOf(instances, bindings), bindings, owns });
        }
        return result;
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
      return {
        ensureIdentity,
        remember,
        removeInstance,
        listForProject,
        listIdentities,
        listWithChoices,
        listForWorktrees,
        bindingRows,
        byName,
        declaredNames,
        setSelection,
        ownSelections,
        ownDatabases,
        recordOwnDatabase,
        ownDatabaseRemovals,
        ownDatabasesForResource,
        reserveRemovalDump,
        checkRemovalDump,
        removeOwnDatabase,
      };
    }),
  );
}

const instanceWhere = (id: ResourceDefinitionId, worktreeId: WorktreeId | null) =>
  and(
    eq(resourceInstances.resourceId, id),
    worktreeId === null
      ? isNull(resourceInstances.worktreeId)
      : eq(resourceInstances.worktreeId, worktreeId),
  );
const ownKey = (worktreeId: WorktreeId, definitionId: ResourceDefinitionId) =>
  and(
    eq(resourceOwnDatabases.worktreeId, worktreeId),
    eq(resourceOwnDatabases.definitionId, definitionId),
  );
const decodeSpec = Schema.decodeUnknownEffect(ResourceDefinition);
const toInstance = Effect.fnUntraced(function* (
  identity: StoredResourceIdentity,
  row: typeof resourceInstances.$inferSelect,
) {
  const spec = yield* decodeSpec(row.spec).pipe(Effect.orDie);
  const image = pinImage(spec.image, row.imageDigest);
  if (image === null)
    return yield* Effect.die(
      new Error(`resource ${identity.id} pins another digest than its image`),
    );
  return {
    id: identity.id,
    projectId: identity.projectId,
    worktreeId: row.worktreeId,
    spec,
    image,
    specDigest: row.specDigest,
    imageDigest: row.imageDigest,
    startedBy: row.startedBy,
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
  } satisfies StoredResourceInstance;
});
