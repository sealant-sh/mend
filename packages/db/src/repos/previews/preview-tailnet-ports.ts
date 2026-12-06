import { PreviewId } from "@mend/domain";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { previewPorts, previews } from "../../schema/workbench.ts";
import {
  TAILNET_PORT_QUIET_HOURS,
  TAILNET_PORT_RENEW_AFTER_HOURS,
  type TailnetPortAssignment,
  type TailnetPortHolder,
} from "../previews.ts";
import { decodePreview, queryErrorsDie } from "./internal.ts";

/** The ports kept previews hold on the tailnet default: assigned, renewed, found by port, and stamped as used. */
export interface PreviewTailnetPortsRepoShape {
  /**
   * The kept preview's port on the tailnet default: the one it holds if `ports` has it, else the
   * first never used, else the least recently used port whose preview, removed or not, has had
   * no open connection for `TAILNET_PORT_QUIET_HOURS`. Idempotent, and serialized with every
   * other assignment, so concurrent opens agree. An assignment outside `ports` is released and
   * replaced.
   */
  readonly assignTailnetPort: (
    id: PreviewId,
    ports: ReadonlyArray<number>,
  ) => Effect.Effect<TailnetPortAssignment>;
  /** The ports the previews hold now, whatever set they came from; a preview with none is absent. */
  readonly tailnetPorts: (
    ids: ReadonlyArray<PreviewId>,
  ) => Effect.Effect<ReadonlyMap<PreviewId, number>>;
  readonly byTailnetPort: (port: number) => Effect.Effect<TailnetPortHolder | null>;
  /**
   * Stamps `port` used now if `id` still holds it, else answers Moved. Serialized with every
   * assignment, so an assignment after it finds the port in use, and one before it wins.
   */
  readonly renewTailnetPort: (port: number, id: PreviewId) => Effect.Effect<"Renewed" | "Moved">;
  /**
   * A connection to each of these previews is open now: their ports were used. Fails with
   * `StorageUnavailable` when storage could not take the write, so a caller never counts an
   * unwritten stamp as written.
   */
  readonly touchTailnetPorts: (
    ids: ReadonlyArray<PreviewId>,
  ) => Effect.Effect<void, StorageUnavailable>;
  /** Whether `port` held another preview before it held `id`. */
  readonly tailnetPortReused: (port: number, id: PreviewId) => Effect.Effect<boolean>;
}

/** The ports kept previews hold on the tailnet default: assigned, renewed, found by port, and stamped as used. */
export class PreviewTailnetPortsRepo extends Context.Service<
  PreviewTailnetPortsRepo,
  PreviewTailnetPortsRepoShape
>()("@mend/db/repos/previews/PreviewTailnetPortsRepo") {
  static readonly make: Effect.Effect<PreviewTailnetPortsRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const assignTailnetPort = Effect.fnUntraced(function* (
        id: PreviewId,
        ports: ReadonlyArray<number>,
      ) {
        return yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtext('mend:preview-ports'))`);
            // Held until commit, so a removal of this preview waits and its trigger then frees
            // the port this transaction gave it.
            const [kept] = yield* tx
              .select({ id: previews.id, scope: previews.scope })
              .from(previews)
              .where(
                and(
                  eq(previews.id, id),
                  or(
                    isNotNull(previews.worktreeId),
                    and(eq(previews.scope, "project"), isNotNull(previews.projectId)),
                  ),
                ),
              )
              .for("share");
            if (kept === undefined) return { _tag: "Removed" } satisfies TailnetPortAssignment;
            const [held] = yield* tx
              .select({ port: previewPorts.port })
              .from(previewPorts)
              .where(eq(previewPorts.previewId, id));
            if (held !== undefined) {
              if (ports.includes(held.port)) {
                return { _tag: "Assigned", port: held.port } satisfies TailnetPortAssignment;
              }
              if (kept.scope === "project")
                return {
                  _tag: "ReservedOutsidePool",
                  port: held.port,
                } satisfies TailnetPortAssignment;
              yield* tx
                .update(previewPorts)
                .set({ previewId: null, releasedAt: sql`now()` })
                .where(eq(previewPorts.port, held.port));
            }
            const inSet = inArray(previewPorts.port, [...ports]);
            const reclaimable = sql`NOT EXISTS (SELECT 1 FROM previews fixed WHERE fixed.id = ${previewPorts.previewId} AND fixed.scope = 'project' AND fixed.project_id IS NOT NULL)`;
            const known = new Set(
              (yield* tx.select({ port: previewPorts.port }).from(previewPorts).where(inSet)).map(
                (row) => row.port,
              ),
            );
            const fresh = ports.find((port) => !known.has(port));
            if (fresh !== undefined) {
              yield* tx.insert(previewPorts).values({
                port: fresh,
                previewId: id,
                assignedAt: sql`now()`,
                lastUsedAt: sql`now()`,
              });
              return { _tag: "Assigned", port: fresh } satisfies TailnetPortAssignment;
            }
            // Removal ends every open connection, so a removed preview's quiet starts then.
            const quietSince = sql`GREATEST(${previewPorts.lastUsedAt}, COALESCE(${previewPorts.releasedAt}, ${previewPorts.lastUsedAt}))`;
            const quietEnds = sql<Date>`${quietSince} + make_interval(hours => ${TAILNET_PORT_QUIET_HOURS})`;
            const [quiet] = yield* tx
              .select({ port: previewPorts.port })
              .from(previewPorts)
              .where(and(inSet, reclaimable, sql`${quietEnds} <= now()`))
              .orderBy(asc(previewPorts.lastUsedAt), asc(previewPorts.port))
              .limit(1);
            if (quiet === undefined) {
              const [next] = yield* tx
                .select({
                  at: sql<Date | null>`min(${quietEnds})`.mapWith(previewPorts.lastUsedAt),
                })
                .from(previewPorts)
                .where(and(inSet, reclaimable));
              if (next === undefined)
                return yield* Effect.die(new Error("an empty preview port set"));
              return {
                _tag: "PoolFull",
                size: ports.length,
                nextFreeAt: next.at,
              } satisfies TailnetPortAssignment;
            }
            yield* tx
              .update(previewPorts)
              .set({
                previewId: id,
                assignedAt: sql`now()`,
                releasedAt: null,
                lastUsedAt: sql`now()`,
                reused: true,
              })
              .where(eq(previewPorts.port, quiet.port));
            return { _tag: "Assigned", port: quiet.port } satisfies TailnetPortAssignment;
          }),
        );
      }, Effect.catchTags(queryErrorsDie));
      const touchTailnetPorts = Effect.fnUntraced(function* (ids: ReadonlyArray<PreviewId>) {
        if (ids.length === 0) return;
        yield* db
          .update(previewPorts)
          .set({ lastUsedAt: sql`now()` })
          .where(inArray(previewPorts.previewId, [...new Set(ids)]));
      }, failTransientStorage("PreviewTailnetPortsRepo.touchTailnetPorts"));
      const tailnetPortReused = Effect.fnUntraced(function* (port: number, id: PreviewId) {
        const [row] = yield* db
          .select({ reused: previewPorts.reused })
          .from(previewPorts)
          .where(and(eq(previewPorts.port, port), eq(previewPorts.previewId, id)));
        return row?.reused ?? false;
      }, Effect.orDie);
      const tailnetPorts = Effect.fnUntraced(function* (ids: ReadonlyArray<PreviewId>) {
        if (ids.length === 0) return new Map<PreviewId, number>();
        const rows = yield* db
          .select({ previewId: previewPorts.previewId, port: previewPorts.port })
          .from(previewPorts)
          .where(inArray(previewPorts.previewId, [...new Set(ids)]));
        return new Map(
          rows.flatMap((row) => (row.previewId === null ? [] : [[row.previewId, row.port]])),
        );
      }, Effect.orDie);
      const byTailnetPort = Effect.fnUntraced(function* (port: number) {
        const [row] = yield* db
          .select({
            preview: previews,
            renewDue: sql<boolean>`${previewPorts.lastUsedAt} <= now() - make_interval(hours => ${TAILNET_PORT_RENEW_AFTER_HOURS})`,
          })
          .from(previewPorts)
          .innerJoin(previews, eq(previews.id, previewPorts.previewId))
          .where(eq(previewPorts.port, port))
          .limit(1);
        if (row === undefined) return null;
        return {
          preview: yield* decodePreview(row.preview),
          renewDue: row.renewDue,
        } satisfies TailnetPortHolder;
      }, Effect.orDie);
      const renewTailnetPort = Effect.fnUntraced(function* (port: number, id: PreviewId) {
        return yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtext('mend:preview-ports'))`);
            const renewed = yield* tx
              .update(previewPorts)
              .set({ lastUsedAt: sql`now()` })
              .where(and(eq(previewPorts.port, port), eq(previewPorts.previewId, id)))
              .returning({ port: previewPorts.port });
            return renewed.length === 0 ? "Moved" : "Renewed";
          }),
        );
      }, Effect.orDie);
      return PreviewTailnetPortsRepo.of({
        assignTailnetPort,
        tailnetPorts,
        byTailnetPort,
        renewTailnetPort,
        touchTailnetPorts,
        tailnetPortReused,
      });
    },
  );
  static readonly layer: Layer.Layer<PreviewTailnetPortsRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
