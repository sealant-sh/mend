import type { ImportedThreadState } from "@mend/domain/workbench";
import { ThreadPullRequestLink } from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  GatewayStateError,
  type LaunchedThread,
  type LifecycleReceipt,
  type ThreadLifecycle,
  type TurnIds,
  contextKey,
  decodeArchivedRows,
  decodeLifecycleReceiptRow,
  decodeLifecycleRows,
  decodeRemovalRows,
  decodeThreadRows,
  decodeTurnIdsRows,
  decodeVisitedRows,
  encodeLaunchOptions,
  planningKey,
  GatewayDatabase,
} from "./state.ts";

const importKey = (person: string, session: string) =>
  "imported-thread:" + encodeURIComponent(person) + ":" + encodeURIComponent(session);

/** What the gateway keeps of each thread: its Mend session, turn ids, pull request links, removals, lifecycle, archive and visits. */
export interface GatewayThreadStateShape {
  /** Records the t3code ids of a turn the gateway sent. */
  readonly recordTurnIds: (ids: TurnIds, at: number) => Effect.Effect<void, GatewayStateError>;
  /** Every turn the gateway sent, with its t3code ids. */
  readonly listTurnIds: () => Effect.Effect<ReadonlyArray<TurnIds>, GatewayStateError>;
  /**
   * Records a thread a person launched from t3code; a second record of its command keeps the
   * first.
   */
  readonly recordThread: (
    mendUserId: string,
    thread: LaunchedThread,
    at: number,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Every thread a person launched from t3code whose session was not seen removed. */
  readonly listThreads: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyArray<LaunchedThread>, GatewayStateError>;
  /** Durable PR links, including their last observed host state, per person and thread. */
  readonly listPullRequestLinks: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<ThreadPullRequestLink>>, GatewayStateError>;
  /** Writes links and a command receipt atomically. */
  readonly savePullRequestLinks: (
    mendUserId: string,
    sessionId: string,
    links: ReadonlyArray<ThreadPullRequestLink>,
    receipt?: LifecycleReceipt,
  ) => Effect.Effect<void, GatewayStateError>;
  /**
   * Forgets a thread a person deleted: its client id, when they launched it, and the receipts of
   * their commands for it.
   */
  readonly forgetThread: (
    mendUserId: string,
    sessionId: string,
  ) => Effect.Effect<void, GatewayStateError>;
  /**
   * Keeps a session a person deleted that Mend keeps until its workspace has stopped, so it stays
   * hidden from them across a restart.
   */
  readonly keepRemoval: (
    mendUserId: string,
    sessionId: string,
    at: number,
  ) => Effect.Effect<void, GatewayStateError>;
  /** The sessions a person deleted that Mend had not removed when last read. */
  readonly listRemovals: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyArray<string>, GatewayStateError>;
  /** Forgets a pending removal once Mend no longer lists the session. */
  readonly dropRemoval: (
    mendUserId: string,
    sessionId: string,
  ) => Effect.Effect<void, GatewayStateError>;
  /** An explicit unarchive or unpin can leave no row. Remember that the import was applied. */
  readonly importThreadState: (
    mendUserId: string,
    sessionId: string,
    initial: ImportedThreadState,
  ) => Effect.Effect<boolean, GatewayStateError>;
  /** Archives a person's thread at `at` (ISO), or, for null, takes it out of their archive. */
  readonly setArchived: (
    mendUserId: string,
    sessionId: string,
    at: string | null,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Session id → when the person archived it. */
  readonly listArchived: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, GatewayStateError>;
  /**
   * Keeps a person's settle, snooze, pin and order of a thread, or, for null, lets go of all; with
   * a receipt, keeps the command that changed them in the same transaction, so neither is kept
   * without the other.
   */
  readonly setLifecycle: (
    mendUserId: string,
    sessionId: string,
    lifecycle: ThreadLifecycle | null,
    receipt?: LifecycleReceipt,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Keeps how a person's settle, snooze, pin or order command was answered, by its id. */
  readonly keepLifecycleReceipt: (
    mendUserId: string,
    receipt: LifecycleReceipt,
  ) => Effect.Effect<void, GatewayStateError>;
  /** How a person's settle, snooze, pin or order command was answered, if it was. */
  readonly lifecycleReceipt: (
    mendUserId: string,
    commandId: string,
  ) => Effect.Effect<Option.Option<LifecycleReceipt>, GatewayStateError>;
  /** Session id → the person's settle, snooze, pin and order of its thread. */
  readonly listLifecycles: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, ThreadLifecycle>, GatewayStateError>;
  /** Keeps when a person last saw a thread (ISO), or, for null, lets go of it. */
  readonly setVisited: (
    mendUserId: string,
    sessionId: string,
    at: string | null,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Session id → when the person last saw its thread. */
  readonly listVisited: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, GatewayStateError>;
}

export const makeGatewayThreadState: Effect.Effect<
  GatewayThreadStateShape,
  never,
  GatewayDatabase
> = Effect.gen(function* () {
  const { database, run, transaction, decoded, writeLifecycleReceipt } = yield* GatewayDatabase;
  const LinksJson = Schema.fromJsonString(Schema.Array(ThreadPullRequestLink));
  const encodeLinks = Schema.encodeSync(LinksJson);
  const decodeLinks = Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        mend_session_id: Schema.String,
        links: LinksJson,
      }),
    ),
  );
  const recordTurnIds = (ids: TurnIds, at: number) =>
    run("recordTurnIds", () => {
      database.exec("BEGIN");
      try {
        database
          .prepare(
            `INSERT OR IGNORE INTO run_ids (run_id, mend_session_id, mend_turn_id, created_at)
               VALUES (?, ?, ?, ?)`,
          )
          .run(ids.runId, ids.sessionId, ids.turnId, at);
        database
          .prepare(
            `INSERT OR IGNORE INTO message_ids (message_id, mend_session_id, mend_ref, created_at)
               VALUES (?, ?, ?, ?)`,
          )
          .run(ids.messageId, ids.sessionId, ids.turnId, at);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  const listTurnIds = () =>
    run("listTurnIds", () =>
      database
        .prepare(
          `SELECT r.mend_session_id AS session_id, r.mend_turn_id AS turn_id, r.run_id AS run_id,
                    m.message_id AS message_id
               FROM run_ids r
               JOIN message_ids m ON m.mend_session_id = r.mend_session_id AND m.mend_ref = r.mend_turn_id`,
        )
        .all(),
    ).pipe(
      Effect.flatMap((rows) =>
        decodeTurnIdsRows(rows).pipe(
          Effect.mapError((cause) => new GatewayStateError({ operation: "listTurnIds", cause })),
        ),
      ),
      Effect.map((rows) =>
        rows.map(
          (row): TurnIds => ({
            sessionId: row.session_id,
            turnId: row.turn_id,
            runId: row.run_id,
            messageId: row.message_id,
          }),
        ),
      ),
    );
  const recordThread = (mendUserId: string, thread: LaunchedThread, at: number) =>
    run("recordThread", () => {
      database
        .prepare(
          `INSERT OR IGNORE INTO thread_ids
               (mend_user_id, thread_id, mend_session_id, command_id, launch_options, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          mendUserId,
          thread.threadId,
          thread.sessionId,
          thread.commandId,
          encodeLaunchOptions(thread.options),
          at,
        );
    });
  const listThreads = (mendUserId: string) =>
    run("listThreads", () =>
      database
        .prepare(
          `SELECT thread_id, mend_session_id, command_id, launch_options FROM thread_ids
              WHERE mend_user_id = ? ORDER BY created_at`,
        )
        .all(mendUserId),
    ).pipe(
      Effect.flatMap((rows) =>
        decodeThreadRows(rows).pipe(
          Effect.mapError((cause) => new GatewayStateError({ operation: "listThreads", cause })),
        ),
      ),
      Effect.map((rows) =>
        rows.map(
          (row): LaunchedThread => ({
            threadId: row.thread_id,
            sessionId: row.mend_session_id,
            commandId: row.command_id,
            options: row.launch_options,
          }),
        ),
      ),
    );
  const listPullRequestLinks = (mendUserId: string) =>
    run("listPullRequestLinks", () =>
      database
        .prepare("SELECT mend_session_id, links FROM thread_pull_requests WHERE mend_user_id = ?")
        .all(mendUserId),
    ).pipe(
      Effect.flatMap(decoded("listPullRequestLinks", decodeLinks)),
      Effect.map(
        (rows): ReadonlyMap<string, ReadonlyArray<ThreadPullRequestLink>> =>
          new Map(rows.map((row) => [row.mend_session_id, row.links])),
      ),
    );
  const savePullRequestLinks = (
    mendUserId: string,
    sessionId: string,
    links: ReadonlyArray<ThreadPullRequestLink>,
    receipt?: LifecycleReceipt,
  ) =>
    transaction("savePullRequestLinks", () => {
      if (receipt !== undefined) writeLifecycleReceipt(mendUserId, receipt);
      database
        .prepare(
          "INSERT OR REPLACE INTO thread_pull_requests (mend_user_id, mend_session_id, links) VALUES (?, ?, ?)",
        )
        .run(mendUserId, sessionId, encodeLinks(links));
    });
  const forgetThread = (mendUserId: string, sessionId: string) =>
    transaction("forgetThread", () => {
      database.prepare("DELETE FROM meta WHERE key = ?").run(planningKey(mendUserId, sessionId));
      database.prepare("DELETE FROM meta WHERE key = ?").run(contextKey(mendUserId, sessionId));
      database.prepare("DELETE FROM meta WHERE key = ?").run(importKey(mendUserId, sessionId));
      for (const table of [
        "thread_ids",
        "lifecycle_receipts",
        "steer_messages",
        "sent_steers",
        "thread_pull_requests",
      ]) {
        database
          .prepare(`DELETE FROM ${table} WHERE mend_user_id = ? AND mend_session_id = ?`)
          .run(mendUserId, sessionId);
      }
    });
  const keepRemoval = (mendUserId: string, sessionId: string, at: number) =>
    run("keepRemoval", () => {
      database
        .prepare(
          `INSERT OR IGNORE INTO pending_removals (mend_user_id, mend_session_id, deleted_at)
             VALUES (?, ?, ?)`,
        )
        .run(mendUserId, sessionId, at);
    });
  const listRemovals = (mendUserId: string) =>
    run("listRemovals", () =>
      database
        .prepare("SELECT mend_session_id FROM pending_removals WHERE mend_user_id = ?")
        .all(mendUserId),
    ).pipe(
      Effect.flatMap((rows) =>
        decodeRemovalRows(rows).pipe(
          Effect.mapError((cause) => new GatewayStateError({ operation: "listRemovals", cause })),
        ),
      ),
      Effect.map((rows) => rows.map((row) => row.mend_session_id)),
    );
  const dropRemoval = (mendUserId: string, sessionId: string) =>
    run("dropRemoval", () => {
      database
        .prepare("DELETE FROM pending_removals WHERE mend_user_id = ? AND mend_session_id = ?")
        .run(mendUserId, sessionId);
    });
  const setArchived = (mendUserId: string, sessionId: string, at: string | null) =>
    run("setArchived", () => {
      if (at === null) {
        database
          .prepare("DELETE FROM archived_threads WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        return;
      }
      database
        .prepare(
          "INSERT OR REPLACE INTO archived_threads (mend_user_id, mend_session_id, archived_at) VALUES (?, ?, ?)",
        )
        .run(mendUserId, sessionId, at);
    });
  const listArchived = (mendUserId: string) =>
    run("listArchived", () =>
      database
        .prepare("SELECT mend_session_id, archived_at FROM archived_threads WHERE mend_user_id = ?")
        .all(mendUserId),
    ).pipe(
      Effect.flatMap(decoded("listArchived", decodeArchivedRows)),
      Effect.map(
        (rows): ReadonlyMap<string, string> =>
          new Map(rows.map((row) => [row.mend_session_id, row.archived_at] as const)),
      ),
    );
  const writeLifecycle = (
    mendUserId: string,
    sessionId: string,
    lifecycle: ThreadLifecycle | null,
  ) => {
    if (lifecycle === null) {
      database
        .prepare("DELETE FROM thread_lifecycles WHERE mend_user_id = ? AND mend_session_id = ?")
        .run(mendUserId, sessionId);
      return;
    }
    database
      .prepare(
        `INSERT OR REPLACE INTO thread_lifecycles
              (mend_user_id, mend_session_id, settled_override, settled_at, unsettled_at, snoozed_until,
                snoozed_at, pinned_at, pin_order_key, active_order_key, auto_settle_disabled_at,
                last_snooze_wake_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mendUserId,
        sessionId,
        lifecycle.settledOverride,
        lifecycle.settledAt,
        lifecycle.unsettledAt,
        lifecycle.snoozedUntil,
        lifecycle.snoozedAt,
        lifecycle.pinnedAt,
        lifecycle.pinOrderKey,
        lifecycle.activeOrderKey,
        lifecycle.autoSettleDisabledAt,
        lifecycle.lastSnoozeWakeAt,
      );
  };
  const setLifecycle = (
    mendUserId: string,
    sessionId: string,
    lifecycle: ThreadLifecycle | null,
    receipt?: LifecycleReceipt,
  ) =>
    transaction("setLifecycle", () => {
      if (receipt !== undefined) writeLifecycleReceipt(mendUserId, receipt);
      writeLifecycle(mendUserId, sessionId, lifecycle);
    });
  const importThreadState = (person: string, session: string, initial: ImportedThreadState) =>
    transaction("importThreadState", () => {
      const saved = database
        .prepare("INSERT OR IGNORE INTO meta (key,value) VALUES (?, '1')")
        .run(importKey(person, session));
      if (saved.changes === 0) return false;
      if (
        database
          .prepare("SELECT 1 FROM thread_lifecycles WHERE mend_user_id = ? AND mend_session_id = ?")
          .get(person, session) ||
        database
          .prepare("SELECT 1 FROM archived_threads WHERE mend_user_id = ? AND mend_session_id = ?")
          .get(person, session)
      )
        return false;
      const { archivedAt, ...lifecycle } = initial;
      if (archivedAt !== null)
        database
          .prepare(
            "INSERT INTO archived_threads (mend_user_id,mend_session_id,archived_at) VALUES (?,?,?)",
          )
          .run(person, session, archivedAt);
      writeLifecycle(person, session, lifecycle);
      return true;
    });
  const keepLifecycleReceipt = (mendUserId: string, receipt: LifecycleReceipt) =>
    run("keepLifecycleReceipt", () => writeLifecycleReceipt(mendUserId, receipt));
  const lifecycleReceipt = (mendUserId: string, commandId: string) =>
    run("lifecycleReceipt", () =>
      database
        .prepare(
          `SELECT command_id, mend_session_id, sequence, refusal
              FROM lifecycle_receipts WHERE mend_user_id = ? AND command_id = ?`,
        )
        .get(mendUserId, commandId),
    ).pipe(
      Effect.flatMap((row) =>
        row === undefined
          ? Effect.succeedNone
          : decodeLifecycleReceiptRow(row).pipe(
              Effect.mapError(
                (cause) => new GatewayStateError({ operation: "lifecycleReceipt", cause }),
              ),
              Effect.map(
                (receipt): Option.Option<LifecycleReceipt> =>
                  Option.some({
                    commandId: receipt.command_id,
                    sessionId: receipt.mend_session_id,
                    answer:
                      receipt.refusal === null
                        ? { _tag: "Applied", sequence: receipt.sequence }
                        : { _tag: "Refused", reason: receipt.refusal },
                  }),
              ),
            ),
      ),
    );
  const listLifecycles = (mendUserId: string) =>
    run("listLifecycles", () =>
      database
        .prepare(
          `SELECT mend_session_id, settled_override, settled_at, unsettled_at, snoozed_until, snoozed_at,
                pinned_at, pin_order_key, active_order_key, auto_settle_disabled_at, last_snooze_wake_at
              FROM thread_lifecycles WHERE mend_user_id = ?`,
        )
        .all(mendUserId),
    ).pipe(
      Effect.flatMap(decoded("listLifecycles", decodeLifecycleRows)),
      Effect.map(
        (rows): ReadonlyMap<string, ThreadLifecycle> =>
          new Map(
            rows.map(
              (row) =>
                [
                  row.mend_session_id,
                  {
                    settledOverride: row.settled_override,
                    settledAt: row.settled_at,
                    unsettledAt: row.unsettled_at,
                    snoozedUntil: row.snoozed_until,
                    snoozedAt: row.snoozed_at,
                    pinnedAt: row.pinned_at,
                    pinOrderKey: row.pin_order_key,
                    activeOrderKey: row.active_order_key,
                    autoSettleDisabledAt: row.auto_settle_disabled_at,
                    lastSnoozeWakeAt: row.last_snooze_wake_at,
                  },
                ] as const,
            ),
          ),
      ),
    );
  const setVisited = (mendUserId: string, sessionId: string, at: string | null) =>
    run("setVisited", () => {
      if (at === null) {
        database
          .prepare("DELETE FROM thread_visits WHERE mend_user_id = ? AND mend_session_id = ?")
          .run(mendUserId, sessionId);
        return;
      }
      database
        .prepare(
          "INSERT OR REPLACE INTO thread_visits (mend_user_id, mend_session_id, last_visited_at) VALUES (?, ?, ?)",
        )
        .run(mendUserId, sessionId, at);
    });
  const listVisited = (mendUserId: string) =>
    run("listVisited", () =>
      database
        .prepare(
          "SELECT mend_session_id, last_visited_at FROM thread_visits WHERE mend_user_id = ?",
        )
        .all(mendUserId),
    ).pipe(
      Effect.flatMap(decoded("listVisited", decodeVisitedRows)),
      Effect.map(
        (rows): ReadonlyMap<string, string> =>
          new Map(rows.map((row) => [row.mend_session_id, row.last_visited_at] as const)),
      ),
    );

  return GatewayThreadState.of({
    recordTurnIds,
    listTurnIds,
    recordThread,
    listThreads,
    listPullRequestLinks,
    savePullRequestLinks,
    forgetThread,
    keepRemoval,
    listRemovals,
    dropRemoval,
    importThreadState,
    setArchived,
    listArchived,
    setLifecycle,
    keepLifecycleReceipt,
    lifecycleReceipt,
    listLifecycles,
    setVisited,
    listVisited,
  });
});

/** What the gateway keeps of each thread: its Mend session, turn ids, pull request links, removals, lifecycle, archive and visits. */
export class GatewayThreadState extends Context.Service<
  GatewayThreadState,
  GatewayThreadStateShape
>()("@mend/t3-gateway/GatewayThreadState") {
  static readonly layer: Layer.Layer<GatewayThreadState, never, GatewayDatabase> = Layer.effect(
    GatewayThreadState,
    makeGatewayThreadState,
  );
}
