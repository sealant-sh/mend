import { PreviewId, type SessionProcessId } from "@mend/domain";
import {
  changePreviewControl,
  PreviewControl,
  type PreviewControlIntent,
  type Service,
} from "@mend/domain/workbench";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { Context, DateTime, Effect, Layer } from "effect";

import { MendDB } from "../../client.ts";
import {
  agentSessions,
  previewActivity,
  previewControls,
  previews,
  services,
  sessionProcesses,
} from "../../schema/workbench.ts";
import {
  type PreviewControlRequest,
  type PreviewIdleCandidate,
  PreviewReadError,
} from "../previews.ts";
import { controlOfRow, decodePreview, queryErrorsDie, readControl, takeSeq } from "./internal.ts";

/** Whether a preview runs: a person's Stop and Start in the order they were asked, and the gateway's activity stamps and idle stops. */
export interface PreviewControlsRepoShape {
  /** The preview's control; a preview with no row is `PREVIEW_CONTROL_INITIAL`. */
  readonly controlOf: (id: PreviewId) => Effect.Effect<PreviewControl>;
  /**
   * Apply a deciding person's Stop or Start under the row's lock; answers the control after. A
   * Stop takes its place in the order of intents there, so a Start placed before it never clears
   * it.
   */
  readonly changeControl: (
    id: PreviewId,
    intent: PreviewControlRequest,
  ) => Effect.Effect<PreviewControl>;
  /** A place in the order of intents, for a person's Start as it is asked. */
  readonly nextControlSeq: () => Effect.Effect<number>;
  /** Gateway-only batched, monotonic admission stamps. */
  readonly touchActivity: (stamps: ReadonlyMap<PreviewId, Date>) => Effect.Effect<void>;
  /** Durable facts; absence means no admitted request and no idle stop yet. */
  readonly activityOf: (id: PreviewId) => Effect.Effect<typeof previewActivity.$inferSelect | null>;
  /** Kept previews with a live Service, for the gateway's idle sweep. */
  readonly idleCandidates: () => Effect.Effect<ReadonlyArray<PreviewIdleCandidate>>;
  /** Record only after the named attempt was observed stopped. */
  readonly recordIdleStop: (
    id: PreviewId,
    attemptId: SessionProcessId,
    minutes: number,
    at: Date,
  ) => Effect.Effect<void>;
}

/** Whether a preview runs: a person's Stop and Start in the order they were asked, and the gateway's activity stamps and idle stops. */
export class PreviewControlsRepo extends Context.Service<
  PreviewControlsRepo,
  PreviewControlsRepoShape
>()("@mend/db/repos/previews/PreviewControlsRepo") {
  static readonly make: Effect.Effect<PreviewControlsRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const rowWhere = (where: SQL) =>
        db
          .select()
          .from(previews)
          .where(where)
          .limit(1)
          .pipe(
            Effect.mapError((cause) => new PreviewReadError({ cause })),
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.succeed(null) : decodePreview(row),
            ),
          );
      const byId = Effect.fnUntraced(function* (id: PreviewId) {
        return yield* rowWhere(eq(previews.id, id));
      });
      const controlOf = Effect.fnUntraced(function* (id: PreviewId) {
        return yield* readControl(db, id).pipe(Effect.orDie);
      });
      const nextControlSeq = () => takeSeq(db).pipe(Effect.orDie);
      const changeControl = Effect.fnUntraced(function* (
        id: PreviewId,
        request: PreviewControlRequest,
      ) {
        return yield* db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .insert(previewControls)
              .values({ previewId: id, state: "automatic" })
              .onConflictDoNothing({ target: previewControls.previewId });
            const [row] = yield* tx
              .select()
              .from(previewControls)
              .where(eq(previewControls.previewId, id))
              .for("update");
            const current = yield* controlOfRow(row);
            const intent: PreviewControlIntent =
              request._tag === "Stop" ? { ...request, seq: yield* takeSeq(tx) } : request;
            const next = changePreviewControl(current, intent);
            if (next === current) return current;
            yield* tx
              .update(previewControls)
              .set({
                revision: next.revision,
                ...(next._tag === "Stopped"
                  ? {
                      state: "stopped",
                      stoppedBy: next.by,
                      stoppedAt: next.at,
                      stoppedSeq: next.seq,
                    }
                  : { state: "automatic", stoppedBy: null, stoppedAt: null, stoppedSeq: null }),
                updatedAt: yield* DateTime.nowAsDate,
              })
              .where(eq(previewControls.previewId, id));
            return next;
          }),
        );
      }, Effect.catchTags(queryErrorsDie));
      const touchActivity = (stamps: ReadonlyMap<PreviewId, Date>) =>
        Effect.gen(function* () {
          if (stamps.size === 0) return;
          // Select the parents first: deleted identities are simply dropped from this batch.
          const kept = yield* db
            .select({ id: previews.id })
            .from(previews)
            .where(inArray(previews.id, [...stamps.keys()]));
          const values = kept.flatMap(({ id }) => {
            const at = stamps.get(id);
            return at === undefined ? [] : [{ previewId: id, lastAdmittedAt: at }];
          });
          if (values.length === 0) return;
          yield* db
            .insert(previewActivity)
            .values(values)
            .onConflictDoUpdate({
              target: previewActivity.previewId,
              set: {
                lastAdmittedAt: sql`greatest(${previewActivity.lastAdmittedAt}, excluded.last_admitted_at)`,
              },
            });
        }).pipe(Effect.orDie);
      const activityOf = (id: PreviewId) =>
        db
          .select()
          .from(previewActivity)
          .where(eq(previewActivity.previewId, id))
          .pipe(
            Effect.map(([row]) => row ?? null),
            Effect.orDie,
          );
      const idleCandidates = () =>
        db
          .select({
            previewId: previews.id,
            serviceId: services.id,
            attemptId: sessionProcesses.id,
            lastAdmittedAt: previewActivity.lastAdmittedAt,
            startedAt: sessionProcesses.createdAt,
          })
          .from(previews)
          .innerJoin(agentSessions, eq(agentSessions.worktreeId, previews.worktreeId))
          .innerJoin(
            services,
            and(eq(services.sessionId, agentSessions.id), eq(services.name, previews.serviceName)),
          )
          .innerJoin(
            sessionProcesses,
            and(
              eq(sessionProcesses.id, services.currentAttemptId),
              isNull(sessionProcesses.exitedAt),
            ),
          )
          .leftJoin(previewActivity, eq(previewActivity.previewId, previews.id))
          .pipe(Effect.orDie);
      const recordIdleStop = (
        id: PreviewId,
        attemptId: SessionProcessId,
        minutes: number,
        at: Date,
      ) =>
        db
          .insert(previewActivity)
          .values({
            previewId: id,
            idleStoppedAttemptId: attemptId,
            idleStoppedAt: at,
            idleMinutes: minutes,
          })
          .onConflictDoUpdate({
            target: previewActivity.previewId,
            set: { idleStoppedAttemptId: attemptId, idleStoppedAt: at, idleMinutes: minutes },
          })
          .pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const preview = yield* byId(id);
                if (preview?.worktreeId == null || preview.projectId === null) return;
                yield* db.execute(
                  sql`SELECT pg_notify('mend_events', ${JSON.stringify({ type: "worktree", worktreeId: preview.worktreeId, projectId: preview.projectId })})`,
                );
              }),
            ),
            Effect.asVoid,
            Effect.orDie,
          );
      return PreviewControlsRepo.of({
        controlOf,
        changeControl,
        nextControlSeq,
        touchActivity,
        activityOf,
        idleCandidates,
        recordIdleStop,
      });
    },
  );
  static readonly layer: Layer.Layer<PreviewControlsRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
