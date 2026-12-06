import { PgClient } from "@effect/sql-pg";
import { AgentTurnSteerId, type SessionProcessId } from "@mend/domain";
import { HistoryAdmissionRefusedError } from "@mend/domain/workbench";
import {
  AgentTurnSteer,
  AgentTurnSteerDelivery,
  type TurnSteerQueueReason,
} from "@mend/domain/workbench";
import { and, eq, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { agentTurns, agentTurnSteers } from "../../schema/workbench.ts";
import {
  type AdmitTurnSteerInput,
  AgentTurnNotFoundError,
  lockAgentConversation,
  toTurn,
} from "../agent-conversation.ts";
import {
  assertHistoryAdmission,
  byTurnIdIn,
  insertQueuedTurn,
  insertTurnSteer,
  lockOpenConversation,
  notifyIn,
  steerKeyLockKey,
  toSteer,
  withdrawUntakenTurn,
} from "./internal.ts";

/** Steers sent into a running turn: admitted, queued, taken, settled or withdrawn, and the ones a restart left sending. */
export interface ConversationSteersRepoShape {
  readonly steerByClientId: (
    author: string,
    clientSteerId: string,
  ) => Effect.Effect<AgentTurnSteer | null>;
  readonly admitTurnSteer: (
    input: AdmitTurnSteerInput,
  ) => Effect.Effect<
    { readonly steer: AgentTurnSteer; readonly created: boolean },
    AgentTurnNotFoundError | HistoryAdmissionRefusedError
  >;
  readonly settleTurnSteer: (
    id: AgentTurnSteerId,
    delivery: Exclude<AgentTurnSteerDelivery, { readonly _tag: "Sending" | "Queued" }>,
  ) => Effect.Effect<AgentTurnSteer>;
  /**
   * The agent took a steer into its turn, as the process's harness showed it: stamps when, once.
   * A steer that went as a next turn or wasn't sent is never taken; one of another process isn't
   * this process's to stamp. Null when nothing changed.
   */
  readonly markTurnSteerTaken: (
    id: AgentTurnSteerId,
    processId: SessionProcessId,
  ) => Effect.Effect<AgentTurnSteer | null>;
  readonly queueTurnSteer: (
    id: AgentTurnSteerId,
    processId: SessionProcessId | null,
    reason: TurnSteerQueueReason,
  ) => Effect.Effect<AgentTurnSteer>;
  /**
   * A Queued steer whose turn no process will take (its process detached as the turn was
   * queued): the turn is cancelled and the words stay, NotSent. A turn another process took or
   * claimed meanwhile keeps the receipt.
   */
  readonly withdrawTurnSteer: (
    id: AgentTurnSteerId,
    processId: SessionProcessId,
  ) => Effect.Effect<AgentTurnSteer>;
  /** A restart ends the process's steers left Sending as Unknown: they are never re-sent. */
  readonly recoverSendingSteers: (
    processId: SessionProcessId,
  ) => Effect.Effect<void, StorageUnavailable>;
}

/** Steers sent into a running turn: admitted, queued, taken, settled or withdrawn, and the ones a restart left sending. */
export class ConversationSteersRepo extends Context.Service<
  ConversationSteersRepo,
  ConversationSteersRepoShape
>()("@mend/db/repos/agent-conversation/ConversationSteersRepo") {
  static readonly make: Effect.Effect<
    ConversationSteersRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const byTurnId = byTurnIdIn(db);
    const steerByClientId = Effect.fnUntraced(function* (author: string, clientSteerId: string) {
      const [row] = yield* db
        .select()
        .from(agentTurnSteers)
        .where(
          and(eq(agentTurnSteers.author, author), eq(agentTurnSteers.clientSteerId, clientSteerId)),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toSteer(row);
    });
    const admitTurnSteer = Effect.fnUntraced(function* (input: AdmitTurnSteerInput) {
      const clientSteerId = input.clientSteerId?.toLowerCase() ?? null;
      const turn = yield* byTurnId(input.turnId).pipe(Effect.orDie);
      if (turn === null) return yield* new AgentTurnNotFoundError({ turnId: input.turnId });
      const admitted = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            if (clientSteerId !== null) {
              yield* tx.execute(
                sql`select pg_advisory_xact_lock(hashtext(${steerKeyLockKey(input.author, clientSteerId)}))`,
              );
              const [existing] = yield* tx
                .select()
                .from(agentTurnSteers)
                .where(
                  and(
                    eq(agentTurnSteers.author, input.author),
                    eq(agentTurnSteers.clientSteerId, clientSteerId),
                  ),
                )
                .limit(1);
              if (existing !== undefined) return { steer: toSteer(existing), created: false };
            }
            yield* lockAgentConversation(tx, turn.sessionId);
            yield* assertHistoryAdmission(tx, turn.sessionId, input.historyPosition);
            const [target] = yield* tx
              .select()
              .from(agentTurns)
              .where(eq(agentTurns.id, turn.id))
              .for("update");
            if (target === undefined || target.withdrawnHistoryRevision !== null) return null;
            const steer = yield* insertTurnSteer(tx, toTurn(target), {
              ...input,
              clientSteerId,
            });
            return { steer, created: true };
          }),
        )
        .pipe(
          Effect.catchTag("SqlError", Effect.die),
          Effect.catchTag("EffectDrizzleQueryError", Effect.die),
        );
      if (admitted === null) return yield* new AgentTurnNotFoundError({ turnId: input.turnId });
      if (admitted.created) yield* notify(admitted.steer.sessionId);
      return admitted;
    });
    const settleTurnSteer = Effect.fnUntraced(function* (
      id: AgentTurnSteerId,
      delivery: Exclude<AgentTurnSteerDelivery, { readonly _tag: "Sending" | "Queued" }>,
    ) {
      const [changed] = yield* db
        .update(agentTurnSteers)
        .set({ delivery, updatedAt: yield* DateTime.nowAsDate })
        .where(
          and(eq(agentTurnSteers.id, id), sql`${agentTurnSteers.delivery}->>'_tag' = 'Sending'`),
        )
        .returning()
        .pipe(Effect.orDie);
      if (changed !== undefined) {
        yield* notify(changed.sessionId);
        return toSteer(changed);
      }
      const [row] = yield* db
        .select()
        .from(agentTurnSteers)
        .where(eq(agentTurnSteers.id, id))
        .pipe(Effect.orDie);
      if (row === undefined) return yield* Effect.die(new Error("steer disappeared"));
      return toSteer(row);
    });
    const markTurnSteerTaken = Effect.fnUntraced(function* (
      id: AgentTurnSteerId,
      processId: SessionProcessId,
    ) {
      const now = yield* DateTime.nowAsDate;
      const [changed] = yield* db
        .update(agentTurnSteers)
        .set({ takenAt: now, updatedAt: now })
        .where(
          and(
            eq(agentTurnSteers.id, id),
            eq(agentTurnSteers.processId, processId),
            isNull(agentTurnSteers.takenAt),
            sql`${agentTurnSteers.delivery}->>'_tag' IN ('Sending', 'Accepted', 'Unknown')`,
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      if (changed === undefined) return null;
      yield* notify(changed.sessionId);
      return toSteer(changed);
    });
    const queueTurnSteer = Effect.fnUntraced(function* (
      id: AgentTurnSteerId,
      processId: SessionProcessId | null,
      reason: TurnSteerQueueReason,
    ) {
      const [saved] = yield* db
        .select()
        .from(agentTurnSteers)
        .where(eq(agentTurnSteers.id, id))
        .pipe(Effect.orDie);
      if (saved === undefined) return yield* Effect.die(new Error("steer disappeared"));
      const result = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const takesTurns = yield* lockOpenConversation(tx, saved.sessionId);
            const [row] = yield* tx
              .select()
              .from(agentTurnSteers)
              .where(eq(agentTurnSteers.id, id))
              .for("update");
            if (row === undefined) return yield* Effect.die(new Error("steer disappeared"));
            if (row.delivery._tag !== "Sending") return { steer: toSteer(row), changed: false };
            const queued =
              processId === null || !takesTurns
                ? null
                : yield* insertQueuedTurn(tx, {
                    sessionId: row.sessionId,
                    processId,
                    input: row.input,
                    selection: row.selection,
                    author: row.author,
                    launchCorrelationId: `steer:${id}`,
                  });
            const delivery: AgentTurnSteerDelivery =
              queued === null
                ? { _tag: "NotSent", reason }
                : { _tag: "Queued", turnId: queued.id, reason };
            const [changed] = yield* tx
              .update(agentTurnSteers)
              .set({
                delivery,
                queuedTurnId: queued?.id ?? null,
                updatedAt: yield* DateTime.nowAsDate,
              })
              .where(
                and(
                  eq(agentTurnSteers.id, id),
                  sql`${agentTurnSteers.delivery}->>'_tag' = 'Sending'`,
                ),
              )
              .returning();
            if (changed === undefined)
              return yield* Effect.die(new Error("locked steer disappeared"));
            return { steer: toSteer(changed), changed: true };
          }),
        )
        .pipe(Effect.orDie);
      if (result.changed) yield* notify(result.steer.sessionId);
      return result.steer;
    });
    const withdrawTurnSteer = Effect.fnUntraced(function* (
      id: AgentTurnSteerId,
      processId: SessionProcessId,
    ) {
      const [saved] = yield* db
        .select()
        .from(agentTurnSteers)
        .where(eq(agentTurnSteers.id, id))
        .pipe(Effect.orDie);
      if (saved === undefined) return yield* Effect.die(new Error("steer disappeared"));
      const result = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockOpenConversation(tx, saved.sessionId);
            const [row] = yield* tx
              .select()
              .from(agentTurnSteers)
              .where(eq(agentTurnSteers.id, id))
              .for("update");
            if (row === undefined) return yield* Effect.die(new Error("steer disappeared"));
            const delivery = row.delivery;
            if (delivery._tag !== "Queued") return { steer: toSteer(row), changed: false };
            if ((yield* withdrawUntakenTurn(tx, delivery.turnId, processId)) === null)
              return { steer: toSteer(row), changed: false };
            const [changed] = yield* tx
              .update(agentTurnSteers)
              .set({
                delivery: { _tag: "NotSent", reason: delivery.reason },
                queuedTurnId: null,
                updatedAt: yield* DateTime.nowAsDate,
              })
              .where(eq(agentTurnSteers.id, id))
              .returning();
            if (changed === undefined)
              return yield* Effect.die(new Error("locked steer disappeared"));
            return { steer: toSteer(changed), changed: true };
          }),
        )
        .pipe(Effect.orDie);
      if (result.changed) yield* notify(result.steer.sessionId);
      return result.steer;
    });
    const recoverSendingSteers = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const rows = yield* db
        .update(agentTurnSteers)
        .set({
          delivery: { _tag: "Unknown", reason: "restart" },
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(
          and(
            sql`${agentTurnSteers.delivery}->>'_tag' = 'Sending'`,
            eq(agentTurnSteers.processId, processId),
          ),
        )
        .returning({ sessionId: agentTurnSteers.sessionId });
      for (const sessionId of new Set(rows.map((row) => row.sessionId))) yield* notify(sessionId);
    }, failTransientStorage("ConversationSteersRepo.recoverSendingSteers"));
    return ConversationSteersRepo.of({
      steerByClientId,
      admitTurnSteer,
      settleTurnSteer,
      markTurnSteerTaken,
      queueTurnSteer,
      withdrawTurnSteer,
      recoverSendingSteers,
    });
  });
  static readonly layer: Layer.Layer<ConversationSteersRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
