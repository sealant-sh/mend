import {
  ResourceArchivesRepo,
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  type StoredResourceInstance,
} from "@mend/db";
import type { ProjectId, ResourceDefinitionId, WorktreeId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  ownDatabaseName,
  type ResourceInstanceObservation,
  resourceInstanceKey,
  resourceScopeKey,
  SHARED_DATABASE,
} from "@mend/domain/workbench";
import { ResourceScopes, type ResourceScope, type SealantPlatformError } from "@mend/sealant";
import { Clock, type Config, Effect, Layer, type Scope } from "effect";
import * as Context from "effect/Context";

import {
  DUMPS_READY_ARGV,
  dumpPath,
  OWN_DATABASE_TIMEOUT_MS,
  ownDatabaseArgv,
  ownDatabaseOutcome,
  resetArgv,
  resetOutcome,
} from "./postgres-ops.ts";
import { removalDumpName, saveRemovalDump } from "./removal-postgres.ts";
import { idleStopAfterSecondsConfig, observationOf, specOf } from "./runtime.ts";

/**
 * A Postgres resource's databases (ADR 0019): a worktree's own database made on the project's
 * server, a database saved and made again, and every own database saved before its server is
 * archived. Only a person's act reaches here, never a launch.
 */

/** Whether archiving finished, and whether saving own databases needed to start the server. */
export type ArchiveOutcome =
  | { readonly kind: "archived"; readonly startedForArchive: boolean }
  | { readonly kind: "failed"; readonly message: string };

/** What a reset did, or why it did not. */
export type ResetOutcome =
  | {
      readonly kind: "reset";
      readonly origin: "empty" | "copied";
      /** When the previous data was saved as a dump; null when there was none to save. */
      readonly savedAt: Date | null;
    }
  | { readonly kind: "not-running"; readonly instance: ResourceInstanceObservation }
  | { readonly kind: "failed"; readonly message: string };

export interface ResourceDatabasesShape {
  /** Ensure an own database only for an explicit worktree start, never at launch. */
  readonly ensureOwnDatabase: (
    definition: StoredResourceInstance,
    worktreeId: WorktreeId,
  ) => Effect.Effect<string | null>;
  /** Saves all active own databases before archiving this instance; volumes stay. */
  readonly archive: (definition: StoredResourceInstance) => Effect.Effect<ArchiveOutcome>;
  /**
   * Saves a Postgres database as a dump in its dumps volume, checks the dump reads back, then
   * makes it again: empty, or an own database copied from shared when shared has tables. The
   * instance must be running; a person's stop is never overridden for it.
   */
  readonly reset: (input: {
    readonly definition: StoredResourceInstance;
    readonly worktreeId: WorktreeId;
    /** `own` is the worktree's own database on the project's server; `shared` is `app`. */
    readonly target: "shared" | "own";
    readonly at: Date;
  }) => Effect.Effect<ResetOutcome>;
}

const makeResourceDatabases: Effect.Effect<
  ResourceDatabasesShape,
  Config.ConfigError,
  DatabasesNeeds | Scope.Scope
> = Effect.gen(function* () {
  const idleStopAfterSeconds = yield* idleStopAfterSecondsConfig;
  const repo = yield* ResourcesRepo;
  const ownDatabases = yield* ResourceOwnDatabasesRepo;
  const archives = yield* ResourceArchivesRepo;
  const scopes = yield* ResourceScopes;
  // One own database is made or reset at a time per worktree and server: two at once wait.
  const making = yield* makeKeyedLocks<string>();

  const scopeOf = (projectId: ProjectId) => scopes.of(resourceScopeKey(projectId));

  /** Makes the worktree's own database on its server once, and records how it began. */
  const makeOwnDatabase = Effect.fnUntraced(function* (
    client: ResourceScope,
    key: string,
    definitionId: ResourceDefinitionId,
    worktreeId: WorktreeId,
  ) {
    const own = ownDatabaseName(worktreeId);
    return yield* making.withLock(`${key}/${own}`)(
      Effect.gen(function* () {
        if ((yield* ownDatabases.ownDatabases(worktreeId)).has(definitionId)) return null;
        const result = yield* client.exec(key, {
          argv: ownDatabaseArgv(own),
          user: "postgres",
          timeoutMs: OWN_DATABASE_TIMEOUT_MS,
        });
        const outcome = result.exitCode === 0 ? ownDatabaseOutcome(result.stdout) : null;
        if (outcome === null) {
          const tail = result.stderr.trim().split("\n").at(-1) ?? "";
          return result.timedOut
            ? "the copy ran past its time limit"
            : `exit ${result.exitCode ?? "none"}${tail === "" ? "" : ` · ${tail}`}`;
        }
        // One that exists already but has no row was made before its row: how it began is unknown.
        yield* ownDatabases.recordOwnDatabase(
          worktreeId,
          definitionId,
          outcome === "exists" ? "empty" : outcome,
        );
        return null;
      }),
    );
  });

  const archive = Effect.fn("ResourceDatabases.archive")(function* (
    definition: StoredResourceInstance,
  ) {
    let startedForArchive = false;
    const own =
      definition.worktreeId === null && definition.spec.preset === "postgres"
        ? yield* ownDatabases.ownDatabasesForResource(definition.id)
        : [];
    let preserving = own.length > 0;
    return yield* Effect.gen(function* () {
      const client = yield* scopeOf(definition.projectId);
      const key = resourceInstanceKey(definition.id, definition.worktreeId);
      if (own.length > 0) {
        const at = new Date(yield* Clock.currentTimeMillis);
        const previous = yield* client.get(key);
        if (previous?.state.kind !== "running") {
          // Only a stopped server is started for preservation. Do not replace any other state.
          if (previous?.state.kind !== "stopped")
            return {
              kind: "failed" as const,
              message: `could not save the own databases of ${own.map((row) => row.worktreeName).join(", ")} · server is ${previous?.state.kind ?? "missing"} · nothing archived or dropped · volumes kept`,
            };
          const instance = yield* client.up(
            key,
            specOf(definition, null, idleStopAfterSeconds),
            "person",
          );
          if (instance.state.kind !== "running")
            return {
              kind: "failed" as const,
              message: `could not save the own databases of ${own.map((row) => row.worktreeName).join(", ")} · archive could not start its server · ${instance.state.kind} · nothing archived or dropped · volumes kept`,
            };
          startedForArchive = true;
        }
        const failures: Array<{ readonly name: string; readonly reason: string }> = [];
        for (const row of own) {
          const dumpName = removalDumpName(ownDatabaseName(row.worktreeId), at);
          // Refresh even a previously checked dump: a refused archive left this database live.
          yield* ownDatabases.reserveRemovalDump(row.worktreeId, definition.id, dumpName, at, true);
          const result = yield* saveRemovalDump(client, key, row.worktreeId, dumpName, true).pipe(
            Effect.result,
          );
          if (result._tag === "Failure")
            failures.push({ name: row.worktreeName, reason: result.failure.message });
          else yield* ownDatabases.checkRemovalDump(row.worktreeId, definition.id, at);
        }
        if (failures.length > 0)
          return {
            kind: "failed" as const,
            message: `could not save the own databases of ${failures.map((row) => row.name).join(", ")} · ${failures.map((row) => `${row.name}: ${row.reason}`).join("; ")} · nothing archived or dropped · volumes kept${startedForArchive ? " · archive started its server" : ""}`,
          };
      }
      preserving = false;
      const volumes = yield* client.archive(key);
      yield* archives.rememberVolumes(
        definition.projectId,
        volumes.map((volume) => ({ ...volume, resourceName: definition.spec.name })),
      );
      return { kind: "archived" as const, startedForArchive };
    }).pipe(
      Effect.catch((error: SealantPlatformError) =>
        Effect.succeed({
          kind: "failed" as const,
          message: preserving
            ? `could not save the own databases of ${own.map((row) => row.worktreeName).join(", ")} · ${error.message} · nothing archived or dropped · volumes kept${startedForArchive ? " · archive started its server" : ""}`
            : error.message,
        }),
      ),
    );
  });

  const ensureOwnDatabase = (definition: StoredResourceInstance, worktreeId: WorktreeId) =>
    scopeOf(definition.projectId).pipe(
      Effect.flatMap((client) =>
        makeOwnDatabase(
          client,
          resourceInstanceKey(definition.id, null),
          definition.id,
          worktreeId,
        ),
      ),
      Effect.catch((error: SealantPlatformError) => Effect.succeed(error.message)),
    );

  const reset = Effect.fn("ResourceDatabases.reset")(function* (input: {
    readonly definition: StoredResourceInstance;
    readonly worktreeId: WorktreeId;
    readonly target: "shared" | "own";
    readonly at: Date;
  }) {
    const { definition, worktreeId, target, at } = input;
    const worktreeScoped = definition.worktreeId !== null;
    const key = resourceInstanceKey(definition.id, worktreeScoped ? worktreeId : null);
    const database =
      target === "own" && !worktreeScoped ? ownDatabaseName(worktreeId) : SHARED_DATABASE;
    const run = Effect.gen(function* () {
      const client = yield* scopeOf(definition.projectId);
      const existing = yield* client.get(key);
      const instance =
        existing?.state.kind === "stopped" && existing.state.reason.kind === "idle"
          ? yield* client.up(
              key,
              specOf(definition, definition.worktreeId, idleStopAfterSeconds),
              "use",
            )
          : existing;
      const observation =
        instance === null ? { kind: "not-started" as const } : observationOf(instance);
      if (observation.kind !== "running") {
        return { kind: "not-running", instance: observation } satisfies ResetOutcome;
      }
      return yield* making.withLock(`${key}/${database}`)(
        Effect.gen(function* () {
          const ready = yield* client.exec(key, {
            argv: DUMPS_READY_ARGV,
            user: "root",
            timeoutMs: 30_000,
          });
          if (ready.exitCode !== 0) {
            return {
              kind: "failed",
              message: "the dumps volume could not be readied",
            } satisfies ResetOutcome;
          }
          const result = yield* client.exec(key, {
            argv: resetArgv({
              database,
              copy: database !== SHARED_DATABASE,
              file: dumpPath(database, at),
            }),
            user: "postgres",
            timeoutMs: OWN_DATABASE_TIMEOUT_MS,
          });
          const outcome = result.exitCode === 0 ? resetOutcome(result.stdout) : null;
          if (outcome === null) {
            const tail = result.stderr.trim().split("\n").at(-1) ?? "";
            return {
              kind: "failed",
              message: result.timedOut
                ? "the reset ran past its time limit"
                : `exit ${result.exitCode ?? "none"}${tail === "" ? "" : ` · ${tail}`}`,
            } satisfies ResetOutcome;
          }
          if (database !== SHARED_DATABASE) {
            yield* ownDatabases.recordOwnDatabase(worktreeId, definition.id, outcome.origin);
          }
          return {
            kind: "reset",
            origin: outcome.origin,
            savedAt: outcome.saved ? at : null,
          } satisfies ResetOutcome;
        }),
      );
    });
    return yield* run.pipe(
      Effect.catch((error: SealantPlatformError) =>
        Effect.succeed<ResetOutcome>({ kind: "failed", message: error.message }),
      ),
    );
  });

  return { ensureOwnDatabase, archive, reset };
});

export class ResourceDatabases extends Context.Service<ResourceDatabases, ResourceDatabasesShape>()(
  "@mend/sessions/resources/ResourceDatabases",
) {
  /** The databases of a project's Postgres resources, on the Sealant scopes the runtime uses. */
  static readonly layer: Layer.Layer<ResourceDatabases, Config.ConfigError, DatabasesNeeds> =
    Layer.effect(ResourceDatabases, makeResourceDatabases);
}

type DatabasesNeeds =
  | ResourcesRepo
  | ResourceOwnDatabasesRepo
  | ResourceArchivesRepo
  | ResourceScopes;
