import { PgClient } from "@effect/sql-pg";
import { SessionId } from "@mend/domain";
import { type CapturePosition } from "@mend/domain/workbench";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentSessions } from "../../schema/workbench.ts";
import {
  type CaptureObservation,
  type CaptureSavedObservation,
  type CaptureUnsavedObservation,
} from "../agent-sessions.ts";
import { notifyIn, overdueColumns } from "./internal.ts";

/** Capture mode: what a session's executor answered to each flush, and the saved and unsaved state that follows from it. */
export interface SessionCaptureObservationsRepoShape {
  /**
   * Capture mode: what the session's executor answered to a flush just now (0075). Written on
   * every drain step and every reading an idle stop or a landing takes.
   */
  readonly recordCaptureObservation: (
    id: SessionId,
    observation: CaptureObservation,
  ) => Effect.Effect<void>;
  /**
   * An executor answered `complete: true` with nothing pending: it stopped every writer,
   * snapshotted both classes and registered them. The latest such answer stands; nothing that
   * executor says later takes it back (it admits nothing after its final flush).
   */
  readonly recordCaptureSaved: (
    id: SessionId,
    saved: CaptureSavedObservation,
  ) => Effect.Effect<void>;
  /** The last completed final flush Mend observed for this session's executors, or null. */
  readonly captureSavedOf: (id: SessionId) => Effect.Effect<CaptureSavedObservation | null>;
  /**
   * An executor answered that it held unsaved work (pending, incomplete, unreadable, a failing
   * snap, bulk changed): the latest such answer stands. Nothing takes it back — a newer
   * completed final flush stands over it by being newer.
   */
  readonly recordCaptureUnsaved: (
    id: SessionId,
    unsaved: CaptureUnsavedObservation,
  ) => Effect.Effect<void>;
  /** The latest unsaved answer Mend observed from this session's executors, or null. */
  readonly captureUnsavedOf: (id: SessionId) => Effect.Effect<CaptureUnsavedObservation | null>;
  /** Where the executor made the answer behind the session's queue reading, or null (0088). */
  readonly captureObservedPositionOf: (id: SessionId) => Effect.Effect<CapturePosition | null>;
  /** Nothing moved for the stall window: true only for the write that set it (one alert). */
  readonly markCaptureNotSaved: (id: SessionId, at: Date) => Effect.Effect<boolean>;
}

/** Capture mode: what a session's executor answered to each flush, and the saved and unsaved state that follows from it. */
export class SessionCaptureObservationsRepo extends Context.Service<
  SessionCaptureObservationsRepo,
  SessionCaptureObservationsRepoShape
>()("@mend/db/repos/agent-sessions/SessionCaptureObservationsRepo") {
  static readonly make: Effect.Effect<
    SessionCaptureObservationsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const recordCaptureObservation = Effect.fnUntraced(function* (
      id: SessionId,
      observation: CaptureObservation,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          capturePending: observation.pending,
          capturePendingBytes: observation.pendingBytes,
          captureRefused: observation.refused,
          captureRegisteredAt: observation.registeredAt,
          captureObservedAt: observation.observedAt,
          ...(observation.incompleteReason === undefined
            ? {}
            : { captureIncompleteReason: observation.incompleteReason }),
          ...(observation.incompleteDetail === undefined
            ? {}
            : { captureIncompleteDetail: observation.incompleteDetail }),
          ...(observation.failing === undefined
            ? {}
            : observation.failing === null
              ? { captureFailingSince: null, captureFailingError: null }
              : {
                  // The first time it was seen failing stays, whatever later readings say.
                  captureFailingSince: sql`COALESCE(${agentSessions.captureFailingSince}, ${observation.failing.since})`,
                  captureFailingError: observation.failing.error,
                }),
          ...overdueColumns(observation),
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const recordCaptureSaved = Effect.fnUntraced(function* (
      id: SessionId,
      saved: CaptureSavedObservation,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          captureSavedWorkspaceId: saved.workspaceId,
          captureSavedAt: saved.at,
          captureSavedN: saved.n,
          captureSavedEpoch: saved.epoch,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const captureSavedOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({
          workspaceId: agentSessions.captureSavedWorkspaceId,
          at: agentSessions.captureSavedAt,
          n: agentSessions.captureSavedN,
          epoch: agentSessions.captureSavedEpoch,
        })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined || row.workspaceId === null || row.at === null) return null;
      return { workspaceId: row.workspaceId, at: row.at, n: row.n, epoch: row.epoch };
    });
    const recordCaptureUnsaved = Effect.fnUntraced(function* (
      id: SessionId,
      unsaved: CaptureUnsavedObservation,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          captureUnsavedWorkspaceId: unsaved.workspaceId,
          captureUnsavedAt: unsaved.at,
          captureUnsavedDetail: unsaved.words,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const captureUnsavedOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({
          workspaceId: agentSessions.captureUnsavedWorkspaceId,
          at: agentSessions.captureUnsavedAt,
          words: agentSessions.captureUnsavedDetail,
        })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined || row.workspaceId === null || row.at === null) return null;
      return { workspaceId: row.workspaceId, at: row.at, words: row.words ?? "not saved" };
    });
    const captureObservedPositionOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({ position: agentSessions.captureObservedPosition })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row?.position ?? null;
    });
    const markCaptureNotSaved = Effect.fnUntraced(function* (id: SessionId, at: Date) {
      const rows = yield* db
        .update(agentSessions)
        .set({ captureNotSavedAt: at, updatedAt: at })
        .where(
          and(
            eq(agentSessions.id, id),
            isNotNull(agentSessions.captureDrain),
            isNull(agentSessions.captureNotSavedAt),
          ),
        )
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length === 0) return false;
      yield* notify(id);
      return true;
    });
    return SessionCaptureObservationsRepo.of({
      recordCaptureObservation,
      recordCaptureSaved,
      captureSavedOf,
      recordCaptureUnsaved,
      captureUnsavedOf,
      captureObservedPositionOf,
      markCaptureNotSaved,
    });
  });
  static readonly layer: Layer.Layer<
    SessionCaptureObservationsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
