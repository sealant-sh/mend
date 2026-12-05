import { PgClient } from "@effect/sql-pg";
import type { OrganizationId } from "@mend/domain";
import { and, eq, gt, lt } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import { MendDB } from "../../client.ts";
import {
  executorInstances,
  executorServiceConnections,
  organizationExecutors,
} from "../../schema/workbench.ts";
import { type ExecutorConfigurationRow, type ExecutorServiceConnectionRow } from "../executor.ts";

/** An organization's Executor: its configuration, managed organization, pending service connections, and the advisory lock every Executor write takes. */
export interface ExecutorConfigurationsRepoShape {
  readonly managedOrganizationId: (organizationId: OrganizationId) => Effect.Effect<string | null>;
  readonly configuration: (
    organizationId: OrganizationId,
  ) => Effect.Effect<ExecutorConfigurationRow | null>;
  readonly saveConfiguration: (row: ExecutorConfigurationRow) => Effect.Effect<void>;
  readonly deleteConfiguration: (organizationId: OrganizationId) => Effect.Effect<void>;
  readonly saveServiceConnection: (row: ExecutorServiceConnectionRow) => Effect.Effect<void>;
  readonly serviceConnection: (
    id: string,
    actorId: string,
  ) => Effect.Effect<ExecutorServiceConnectionRow | null>;
  readonly consumeServiceConnection: (
    stateHash: string,
    actorId: string,
    configurationId: string,
  ) => Effect.Effect<ExecutorServiceConnectionRow | null>;
  readonly deleteServiceConnection: (id: string) => Effect.Effect<void>;
  readonly withLock: <A, E, R>(key: string, body: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** An organization's Executor: its configuration, managed organization, pending service connections, and the advisory lock every Executor write takes. */
export class ExecutorConfigurationsRepo extends Context.Service<
  ExecutorConfigurationsRepo,
  ExecutorConfigurationsRepoShape
>()("@mend/db/repos/executor/ExecutorConfigurationsRepo") {
  static readonly make: Effect.Effect<
    ExecutorConfigurationsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const configuration = (organizationId: OrganizationId) =>
      db
        .select()
        .from(organizationExecutors)
        .where(eq(organizationExecutors.organizationId, organizationId))
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows[0] ?? null),
        );
    const withLock = <A, E, R>(key: string, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      pg
        .withTransaction(
          Effect.gen(function* () {
            yield* pg`select pg_advisory_xact_lock(hashtextextended(${`mend:Executor:${key}`}, 0))`;
            // Commit rotated credentials and refusals even when the operation reports an error.
            return yield* Effect.result(body);
          }),
        )
        .pipe(
          Effect.orDie,
          Effect.flatMap((result) =>
            result._tag === "Success"
              ? Effect.succeed(result.success)
              : Effect.fail(result.failure),
          ),
        );
    return ExecutorConfigurationsRepo.of({
      managedOrganizationId: (organizationId) =>
        db
          .select({ id: executorInstances.executorOrganizationId })
          .from(executorInstances)
          .where(eq(executorInstances.organizationId, organizationId))
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows[0]?.id ?? null),
          ),
      configuration,
      saveConfiguration: (row) =>
        db
          .insert(organizationExecutors)
          .values(row)
          .onConflictDoUpdate({ target: organizationExecutors.organizationId, set: row })
          .pipe(Effect.orDie, Effect.asVoid),
      deleteConfiguration: (organizationId) =>
        db
          .delete(organizationExecutors)
          .where(eq(organizationExecutors.organizationId, organizationId))
          .pipe(Effect.orDie, Effect.asVoid),
      saveServiceConnection: (row) =>
        Effect.gen(function* () {
          yield* db
            .delete(executorServiceConnections)
            .where(lt(executorServiceConnections.expiresAt, new Date()))
            .pipe(Effect.orDie);
          yield* db
            .insert(executorServiceConnections)
            .values(row)
            .onConflictDoUpdate({ target: executorServiceConnections.id, set: row })
            .pipe(Effect.orDie);
        }),
      serviceConnection: (id, actorId) =>
        db
          .select()
          .from(executorServiceConnections)
          .where(
            and(
              eq(executorServiceConnections.id, id),
              eq(executorServiceConnections.actorId, actorId),
              gt(executorServiceConnections.expiresAt, new Date()),
            ),
          )
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows[0] ?? null),
          ),
      consumeServiceConnection: (stateHash, actorId, configurationId) =>
        db
          .delete(executorServiceConnections)
          .where(
            and(
              eq(executorServiceConnections.stateHash, stateHash),
              eq(executorServiceConnections.actorId, actorId),
              eq(executorServiceConnections.configurationId, configurationId),
              gt(executorServiceConnections.expiresAt, new Date()),
            ),
          )
          .returning()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows[0] ?? null),
          ),
      deleteServiceConnection: (id) =>
        db
          .delete(executorServiceConnections)
          .where(eq(executorServiceConnections.id, id))
          .pipe(Effect.orDie, Effect.asVoid),
      withLock,
    });
  });
  static readonly layer: Layer.Layer<
    ExecutorConfigurationsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
