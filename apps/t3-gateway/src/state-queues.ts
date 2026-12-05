
import { InteractionMode } from "@mend/domain/workbench";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { MessageContextReceipt, rememberMessageContexts } from "./message-context.ts";
import {
  emptyPlanning,
  ThreadPlanningState,
  type PlanImplementation,
  type PlanningAdmission,
} from "./planning.ts";
import type { EntryState, StoredEntry, StoredQueue } from "./queue.ts";
import type { SentSteer, SteerRecord } from "./steering.ts";
import {
  type BearerSession,
  GatewayStateError,
  LaunchOptionsJson,
  type LifecycleReceipt,
  MetaRow,
  QueueSelection,
  SEQUENCE_HIGH,
  contextKey,
  contextPrefix,
  decodeHoldRows,
  decodePreparationRows,
  decodeQueuedRows,
  decodeSentSteerRows,
  decodeSessionRows,
  decodeSteerRows,
  encodeImageIds,
  encodeWorkspacePreparation,
  planningKey,
  planningPrefix,
  queueSelectionOf,
  toBearerSession,
  GatewayDatabase,
} from "./state.ts";

/** Each person's queued messages, sent steers, message contexts and thread planning, and the sequence numbers the hub stamps. */
export interface GatewayQueueStateShape {
  /** Original composer inputs, scoped to the person who dispatched them. */
  readonly listMessageContexts: (
    actorId: string,
  ) => Effect.Effect<
    ReadonlyMap<string, ReadonlyArray<MessageContextReceipt>>,
    GatewayStateError
  >;
  /** Decoded actor/session planning metadata. Invalid JSON refuses dependent commands. */
  readonly listThreadPlanning: (
    actorId: string,
  ) => Effect.Effect<ReadonlyMap<string, ThreadPlanningState>, GatewayStateError>;
  /** Preference and command receipt commit together. */
  readonly setThreadInteractionMode: (
    actorId: string,
    sessionId: string,
    mode: InteractionMode,
    receipt: LifecycleReceipt,
  ) => Effect.Effect<ThreadPlanningState, GatewayStateError>;
  /** Keeps the queue and its admission/reference atomically; empty unheld queues are removed. */
  readonly saveQueue: (
    mendUserId: string,
    sessionId: string,
    queue: StoredQueue,
    /** Settled steers to keep, by client steer id; null forgets one. */
    sent?: ReadonlyMap<string, SentSteer | null>,
    planning?: {
      readonly admission: PlanningAdmission;
      readonly implementation: PlanImplementation | null;
    },
  ) => Effect.Effect<void, GatewayStateError>;
  /** Every settled steer kept for a person, by session (`steering.ts`, `SentSteer`). */
  readonly listSentSteers: (
    mendUserId: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly sessionId: string; readonly steer: SentSteer }>,
    GatewayStateError
  >;
  /**
   * Every queue kept for a person, by session, with the device tokens of the senders whose
   * bearer is still live (a sender missing from `senders` is no longer paired).
   */
  readonly loadQueues: (mendUserId: string) => Effect.Effect<
    ReadonlyArray<{
      readonly sessionId: string;
      readonly queue: StoredQueue;
      readonly senders: ReadonlyMap<string, string>;
    }>,
    GatewayStateError
  >;
  /**
   * Reserves `count` sequences at or above `from`, from one high-water mark for the whole
   * gateway, and answers where they start: every sequence a hub stamps comes from a reservation,
   * so none is stamped twice across hubs, people and restarts, and a client resuming after a
   * sequence from another hub is never answered by replay. The mark starts at the clock (in
   * milliseconds), above any sequence a gateway gave before it kept one: those counted from 0.
   */
  readonly reserveSequences: (
    from: number,
    count: number,
  ) => Effect.Effect<number, GatewayStateError>;
  /** Every bearer neither revoked nor expired at `now`: what a start checks with Mend. */
  readonly liveSessions: (
    now: number,
  ) => Effect.Effect<ReadonlyArray<BearerSession>, GatewayStateError>;
  /** The people who have a message kept that can still reach Mend: their hubs start with the gateway. */
  readonly peopleWithQueuedMessages: () => Effect.Effect<
    ReadonlyArray<BearerSession>,
    GatewayStateError
  >;
}

/** Each person's queued messages, sent steers, message contexts and thread planning, and the sequence numbers the hub stamps. */
export class GatewayQueueState extends Context.Service<GatewayQueueState, GatewayQueueStateShape>()(
  "@mend/t3-gateway/GatewayQueueState",
) {}

export const makeGatewayQueueState: Effect.Effect<GatewayQueueStateShape, never, GatewayDatabase> = Effect.gen(function* () {
    const { database, run, transaction, decoded, writeLifecycleReceipt } = yield* GatewayDatabase;
    const decodeContexts = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(MessageContextReceipt)),
    );
    const decodePlanning = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPlanningState));
    const readPlanning = (actorId: string, sessionId: string): ThreadPlanningState => {
      const row = database
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get(planningKey(actorId, sessionId));
      if (row !== undefined) return decodePlanning(row["value"]);
      const launch = database
        .prepare(
          "SELECT launch_options FROM thread_ids WHERE mend_user_id = ? AND mend_session_id = ?",
        )
        .get(actorId, sessionId);
      const options =
        launch === undefined
          ? null
          : Schema.decodeUnknownSync(LaunchOptionsJson)(launch["launch_options"]);
      return { ...emptyPlanning(), interactionMode: options?.interactionMode ?? "default" };
    };
    const writePlanning = (actorId: string, sessionId: string, value: ThreadPlanningState) => {
      database
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run(planningKey(actorId, sessionId), JSON.stringify(value));
    };
    const listMessageContexts = (actorId: string) =>
      run("listMessageContexts", (): ReadonlyMap<string, ReadonlyArray<MessageContextReceipt>> => {
        const prefix = contextPrefix(actorId);
        return new Map(
          database
            .prepare("SELECT key, value FROM meta WHERE substr(key, 1, ?) = ?")
            .all(prefix.length, prefix)
            .map((row) => {
              const key = Schema.decodeUnknownSync(Schema.String)(row["key"]);
              return [decodeURIComponent(key.slice(prefix.length)), decodeContexts(row["value"])];
            }),
        );
      });
    const listThreadPlanning = (actorId: string) =>
      run("listThreadPlanning", (): ReadonlyMap<string, ThreadPlanningState> => {
        const prefix = planningPrefix(actorId);
        return new Map(
          database
            .prepare("SELECT key, value FROM meta WHERE substr(key, 1, ?) = ?")
            .all(prefix.length, prefix)
            .map((row) => {
              if (typeof row["key"] !== "string") throw new Error("Invalid planning key");
              return [
                decodeURIComponent(row["key"].slice(prefix.length)),
                decodePlanning(row["value"]),
              ];
            }),
        );
      });
    const setThreadInteractionMode = (
      actorId: string,
      sessionId: string,
      mode: InteractionMode,
      receipt: LifecycleReceipt,
    ) =>
      transaction("setThreadInteractionMode", () => {
        const next = { ...readPlanning(actorId, sessionId), interactionMode: mode };
        writePlanning(actorId, sessionId, next);
        writeLifecycleReceipt(actorId, receipt);
        return next;
      });
    const saveQueue = (
      mendUserId: string,
      sessionId: string,
      queue: StoredQueue,
      sent: ReadonlyMap<string, SentSteer | null> = new Map(),
      planning?: {
        readonly admission: PlanningAdmission;
        readonly implementation: PlanImplementation | null;
      },
    ) =>
      transaction("saveQueue", () => {
        const contextRow = database
          .prepare("SELECT value FROM meta WHERE key = ?")
          .get(contextKey(mendUserId, sessionId));
        const contexts = rememberMessageContexts(
          contextRow === undefined ? [] : decodeContexts(contextRow["value"]),
          queue.entries,
        );
        if (contexts.length > 0)
          database
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
            .run(contextKey(mendUserId, sessionId), JSON.stringify(contexts));
        if (planning !== undefined) {
          const target = readPlanning(mendUserId, sessionId);
          writePlanning(mendUserId, sessionId, {
            ...target,
            admissions: [
              ...target.admissions.filter((a) => a.messageId !== planning.admission.messageId),
              planning.admission,
            ],
          });
          const ref = planning.implementation;
          if (ref !== null) {
            const source = readPlanning(mendUserId, ref.source.sessionId);
            writePlanning(mendUserId, ref.source.sessionId, {
              ...source,
              implementations: [
                ...source.implementations.filter(
                  (kept) => kept.targetSessionId !== sessionId || kept.messageId !== ref.messageId,
                ),
                ref,
              ],
            });
          }
        }
        database
          .prepare("DELETE FROM queued_messages WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        database
          .prepare("DELETE FROM queue_holds WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        database
          .prepare("DELETE FROM queue_preparations WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        const insert = database.prepare(
          `INSERT INTO queued_messages (
             mend_user_id, mend_session_id, position, run_id, message_id, text, requested_at,
             sender_session_id, state, error, launches, image_ids, workspace_preparation,
             preparation_failed, selection
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        queue.entries.forEach((entry, position) => {
          insert.run(
            mendUserId,
            sessionId,
            position,
            entry.runId,
            entry.messageId,
            entry.text,
            entry.requestedAt,
            entry.sender,
            entry.state,
            entry.error,
            entry.launches,
            encodeImageIds(entry.imageIds),
            entry.workspacePreparation === null
              ? null
              : encodeWorkspacePreparation(entry.workspacePreparation),
            entry.preparationFailed ? 1 : 0,
            Schema.encodeSync(Schema.fromJsonString(QueueSelection))({
              selection: entry.selection ?? null,
              context: entry.context,
              post: entry.post ?? null,
              historyHeld: entry.historyHeld ?? false,
            }),
          );
        });
        database
          .prepare("DELETE FROM steer_messages WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        const insertSteer = database.prepare(
          "INSERT INTO steer_messages (mend_user_id, mend_session_id, client_steer_id, sender_session_id, record) VALUES (?, ?, ?, ?, ?)",
        );
        for (const steer of queue.steers ?? []) {
          insertSteer.run(
            mendUserId,
            sessionId,
            steer.clientSteerId,
            steer.sender,
            JSON.stringify(steer),
          );
        }
        const keepSent = database.prepare(
          "INSERT OR REPLACE INTO sent_steers (mend_user_id, mend_session_id, client_steer_id, record) VALUES (?, ?, ?, ?)",
        );
        const forgetSent = database.prepare(
          "DELETE FROM sent_steers WHERE mend_user_id = ? AND mend_session_id = ? AND client_steer_id = ?",
        );
        for (const [clientSteerId, steer] of sent) {
          if (steer === null) forgetSent.run(mendUserId, sessionId, clientSteerId);
          else keepSent.run(mendUserId, sessionId, clientSteerId, JSON.stringify(steer));
        }
        if (queue.held) {
          database
            .prepare("INSERT INTO queue_holds (mend_user_id, mend_session_id) VALUES (?, ?)")
            .run(mendUserId, sessionId);
        }
        if (queue.preparation !== null) {
          database
            .prepare(
              `INSERT INTO queue_preparations (mend_user_id, mend_session_id, status, setup_process_id)
               VALUES (?, ?, ?, ?)`,
            )
            .run(mendUserId, sessionId, queue.preparation.status, queue.preparation.setupProcessId);
        }
      });
    const listSentSteers = (mendUserId: string) =>
      run("listSentSteers", () =>
        database
          .prepare("SELECT mend_session_id, record FROM sent_steers WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listSentSteers", decodeSentSteerRows)),
        Effect.map((rows) =>
          rows.map((row) => ({ sessionId: row.mend_session_id, steer: row.record })),
        ),
      );
    const loadQueues = (mendUserId: string) =>
      Effect.gen(function* () {
        const rows = yield* run("loadQueues", () =>
          database
            .prepare(
              `SELECT q.mend_session_id, q.run_id, q.message_id, q.text, q.requested_at,
                      q.sender_session_id, q.state, q.error, q.launches, q.image_ids,
                      q.workspace_preparation, q.preparation_failed, q.selection,
                      CASE WHEN b.revoked_at IS NULL THEN b.device_token END AS device_token
                 FROM queued_messages q
                 LEFT JOIN bearer_sessions b ON b.session_id = q.sender_session_id
                WHERE q.mend_user_id = ?
                ORDER BY q.mend_session_id, q.position`,
            )
            .all(mendUserId),
        ).pipe(Effect.flatMap(decoded("loadQueues", decodeQueuedRows)));
        const steerRows = yield* run("loadQueues", () =>
          database
            .prepare(
              `SELECT s.mend_session_id, s.record,
                  CASE WHEN b.revoked_at IS NULL THEN b.device_token END AS device_token
             FROM steer_messages s LEFT JOIN bearer_sessions b ON b.session_id = s.sender_session_id
            WHERE s.mend_user_id = ?`,
            )
            .all(mendUserId),
        ).pipe(Effect.flatMap(decoded("loadQueues", decodeSteerRows)));
        const holds = yield* run("loadQueues", () =>
          database
            .prepare("SELECT mend_session_id FROM queue_holds WHERE mend_user_id = ?")
            .all(mendUserId),
        ).pipe(Effect.flatMap(decoded("loadQueues", decodeHoldRows)));
        const held = new Set(holds.map((row) => row.mend_session_id));
        const preparationRows = yield* run("loadQueues", () =>
          database
            .prepare(
              "SELECT mend_session_id, status, setup_process_id FROM queue_preparations WHERE mend_user_id = ?",
            )
            .all(mendUserId),
        ).pipe(Effect.flatMap(decoded("loadQueues", decodePreparationRows)));
        const preparations = new Map(
          preparationRows.map(
            (row) =>
              [
                row.mend_session_id,
                { status: row.status, setupProcessId: row.setup_process_id },
              ] as const,
          ),
        );
        const bySession = new Map<
          string,
          { entries: Array<StoredEntry>; senders: Map<string, string> }
        >();
        for (const row of rows) {
          const fresh: { entries: Array<StoredEntry>; senders: Map<string, string> } = {
            entries: [],
            senders: new Map(),
          };
          const kept = bySession.get(row.mend_session_id) ?? fresh;
          const state: EntryState = row.state;
          kept.entries.push({
            ...queueSelectionOf(row.selection),
            runId: row.run_id,
            messageId: row.message_id,
            text: row.text,
            requestedAt: row.requested_at,
            sender: row.sender_session_id,
            state,
            error: row.error,
            launches: row.launches,
            imageIds: row.image_ids,
            workspacePreparation:
              row.workspace_preparation?.type === "worktree" ? row.workspace_preparation : null,
            preparationFailed: row.preparation_failed !== 0,
          });
          if (row.device_token !== null) kept.senders.set(row.sender_session_id, row.device_token);
          bySession.set(row.mend_session_id, kept);
        }
        for (const sessionId of [...held, ...preparations.keys()]) {
          if (!bySession.has(sessionId))
            bySession.set(sessionId, { entries: [], senders: new Map() });
        }
        const steers = new Map<string, Array<SteerRecord>>();
        for (const row of steerRows) {
          const records = steers.get(row.mend_session_id) ?? [];
          records.push(row.record);
          steers.set(row.mend_session_id, records);
          const kept = bySession.get(row.mend_session_id) ?? {
            entries: [],
            senders: new Map<string, string>(),
          };
          if (row.device_token !== null) kept.senders.set(row.record.sender, row.device_token);
          bySession.set(row.mend_session_id, kept);
        }
        return Array.from(bySession, ([sessionId, kept]) => ({
          sessionId,
          queue: {
            held: held.has(sessionId),
            preparation: preparations.get(sessionId) ?? null,
            entries: kept.entries,
            steers: steers.get(sessionId) ?? [],
          },
          senders: kept.senders,
        }));
      });
    const reserveSequences = (from: number, count: number) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        run("reserveSequences", () => {
          database.exec("BEGIN IMMEDIATE");
          try {
            const row = database.prepare("SELECT value FROM meta WHERE key = ?").get(SEQUENCE_HIGH);
            const high =
              row === undefined ? now : Number(Schema.decodeUnknownSync(MetaRow)(row).value);
            const start = Math.max(high, from);
            database
              .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
              .run(SEQUENCE_HIGH, String(start + count));
            database.exec("COMMIT");
            return start;
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        }),
      );
    const liveSessions = (now: number) =>
      run("liveSessions", () =>
        database
          .prepare("SELECT * FROM bearer_sessions WHERE revoked_at IS NULL AND expires_at > ?")
          .all(now),
      ).pipe(
        Effect.flatMap(decoded("liveSessions", decodeSessionRows)),
        Effect.map((rows) => rows.map(toBearerSession)),
      );
    const peopleWithQueuedMessages = () =>
      run("peopleWithQueuedMessages", () =>
        database
          .prepare(
            `SELECT b.* FROM bearer_sessions b
               JOIN (SELECT DISTINCT q.mend_user_id, q.sender_session_id FROM queued_messages q
                      WHERE q.state IN ('queued', 'launching')
                      UNION SELECT s.mend_user_id, s.sender_session_id FROM steer_messages s) p
                 ON p.sender_session_id = b.session_id AND p.mend_user_id = b.mend_user_id
              WHERE b.revoked_at IS NULL`,
          )
          .all(),
      ).pipe(
        Effect.flatMap(decoded("peopleWithQueuedMessages", decodeSessionRows)),
        Effect.map((rows) => rows.map(toBearerSession)),
      );

    return GatewayQueueState.of({
      listMessageContexts,
      listThreadPlanning,
      setThreadInteractionMode,
      saveQueue,
      listSentSteers,
      loadQueues,
      reserveSequences,
      liveSessions,
      peopleWithQueuedMessages,
    });
  });

export const GatewayQueueStateLive: Layer.Layer<GatewayQueueState, never, GatewayDatabase> = Layer.effect(
  GatewayQueueState,
  makeGatewayQueueState,
);
