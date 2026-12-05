import { and, eq, gt, lt } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import { MendDB } from "../../client.ts";
import { executorLinkFlows, executorLinks } from "../../schema/workbench.ts";
import { type ExecutorFlowRow, type ExecutorLinkRow } from "../executor.ts";

/** The people linked to an organization's Executor, and the link flows in progress. */
export interface ExecutorLinksRepoShape {
  readonly links: (configurationId: string) => Effect.Effect<ReadonlyArray<ExecutorLinkRow>>;
  readonly link: (
    configurationId: string,
    subject: string,
  ) => Effect.Effect<ExecutorLinkRow | null>;
  readonly linkById: (id: string) => Effect.Effect<ExecutorLinkRow | null>;
  readonly saveLink: (row: ExecutorLinkRow) => Effect.Effect<void>;
  readonly deleteLink: (id: string) => Effect.Effect<void>;
  readonly saveFlow: (row: ExecutorFlowRow) => Effect.Effect<void>;
  readonly consumeFlow: (
    stateHash: string,
    actorId: string,
  ) => Effect.Effect<ExecutorFlowRow | null>;
  readonly flows: (configurationId: string) => Effect.Effect<ReadonlyArray<ExecutorFlowRow>>;
  readonly expiredFlows: () => Effect.Effect<ReadonlyArray<ExecutorFlowRow>>;
  readonly deleteFlow: (stateHash: string) => Effect.Effect<void>;
}

/** The people linked to an organization's Executor, and the link flows in progress. */
export class ExecutorLinksRepo extends Context.Service<ExecutorLinksRepo, ExecutorLinksRepoShape>()(
  "@mend/db/repos/executor/ExecutorLinksRepo",
) {
  static readonly make: Effect.Effect<ExecutorLinksRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      return ExecutorLinksRepo.of({
        links: (configurationId) =>
          db
            .select()
            .from(executorLinks)
            .where(eq(executorLinks.configurationId, configurationId))
            .pipe(Effect.orDie),
        link: (configurationId, subject) =>
          db
            .select()
            .from(executorLinks)
            .where(
              and(
                eq(executorLinks.configurationId, configurationId),
                eq(executorLinks.subject, subject),
              ),
            )
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows[0] ?? null),
            ),
        linkById: (id) =>
          db
            .select()
            .from(executorLinks)
            .where(eq(executorLinks.id, id))
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows[0] ?? null),
            ),
        saveLink: (row) =>
          db
            .insert(executorLinks)
            .values(row)
            .onConflictDoUpdate({ target: executorLinks.id, set: row })
            .pipe(Effect.orDie, Effect.asVoid),
        deleteLink: (id) =>
          db
            .delete(executorLinks)
            .where(eq(executorLinks.id, id))
            .pipe(Effect.orDie, Effect.asVoid),
        saveFlow: (row) =>
          db.insert(executorLinkFlows).values(row).pipe(Effect.orDie, Effect.asVoid),
        consumeFlow: (stateHash, actorId) =>
          db
            .delete(executorLinkFlows)
            .where(
              and(
                eq(executorLinkFlows.stateHash, stateHash),
                eq(executorLinkFlows.actorId, actorId),
                gt(executorLinkFlows.expiresAt, new Date()),
              ),
            )
            .returning()
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows[0] ?? null),
            ),
        flows: (configurationId) =>
          db
            .select()
            .from(executorLinkFlows)
            .where(eq(executorLinkFlows.configurationId, configurationId))
            .pipe(Effect.orDie),
        expiredFlows: () =>
          db
            .select()
            .from(executorLinkFlows)
            .where(lt(executorLinkFlows.expiresAt, new Date()))
            .pipe(Effect.orDie),
        deleteFlow: (stateHash) =>
          db
            .delete(executorLinkFlows)
            .where(eq(executorLinkFlows.stateHash, stateHash))
            .pipe(Effect.orDie, Effect.asVoid),
      });
    },
  );
  static readonly layer: Layer.Layer<ExecutorLinksRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
