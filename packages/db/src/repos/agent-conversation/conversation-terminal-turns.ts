import { PgClient } from "@effect/sql-pg";
import { AgentTurnId, type SessionId, type SessionProcessId } from "@mend/domain";
import { AgentTurn } from "@mend/domain/workbench";
import { and, asc, eq, inArray, isNull, max } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentTurns } from "../../schema/workbench.ts";
import {
  type BackfillTurnInput,
  landHistoryTurns,
  lockAgentConversation,
  toTurn,
} from "../agent-conversation.ts";
import { lockAgentProcess, notifyIn } from "./internal.ts";

/** Turns of a terminal-mode agent: started, requeued and settled from what the terminal shows, and a conversation backfilled from its native history. */
export interface ConversationTerminalTurnsRepoShape {
  /**
   * A message for a terminal agent (SLNT-1235): the oldest turn queued on its process becomes
   * the running one, to be typed into the terminal, unless one already runs there. Null when
   * none waits, or one runs.
   */
  readonly startTerminalTurn: (processId: SessionProcessId) => Effect.Effect<AgentTurn | null>;
  /** The words never reached the terminal: the turn waits again, first in line. */
  readonly requeueTerminalTurn: (turnId: AgentTurnId) => Effect.Effect<void>;
  /**
   * A terminal agent ended: a message typed into it that its transcript never showed as a turn
   * reads interrupted, so nothing waits on it forever. Queued ones stay for the next process.
   */
  readonly settleTerminalTurns: (processId: SessionProcessId) => Effect.Effect<void>;
  /**
   * Mode switch: land PTY-era turns from the native transcript as completed
   * history. One transaction under the session lock; ordinals append after
   * the existing tail; a turn whose providerTurnId already exists is
   * skipped, so a repeated backfill is a no-op. Returns the turns landed.
   */
  readonly backfillConversation: (
    sessionId: SessionId,
    processId: SessionProcessId,
    turns: ReadonlyArray<BackfillTurnInput>,
  ) => Effect.Effect<number>;
}

/** Turns of a terminal-mode agent: started, requeued and settled from what the terminal shows, and a conversation backfilled from its native history. */
export class ConversationTerminalTurnsRepo extends Context.Service<
  ConversationTerminalTurnsRepo,
  ConversationTerminalTurnsRepoShape
>()("@mend/db/repos/agent-conversation/ConversationTerminalTurnsRepo") {
  static readonly make: Effect.Effect<
    ConversationTerminalTurnsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const backfillConversation = Effect.fnUntraced(function* (
      sessionId: SessionId,
      processId: SessionProcessId,
      turns: ReadonlyArray<BackfillTurnInput>,
    ) {
      if (turns.length === 0) return 0;
      const landed = yield* db
        .transaction((tx) => landHistoryTurns(tx, sessionId, { processId }, turns))
        .pipe(Effect.orDie);
      if (landed > 0) yield* notify(sessionId);
      return landed;
    });
    const startTerminalTurn = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const started = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentProcess(tx, processId);
            const open = yield* tx
              .select()
              .from(agentTurns)
              .where(
                and(
                  eq(agentTurns.processId, processId),
                  isNull(agentTurns.withdrawnHistoryRevision),
                  inArray(agentTurns.status, ["queued", "running"]),
                ),
              )
              .orderBy(asc(agentTurns.ordinal));
            const next = open[0];
            if (next === undefined || open.some((turn) => turn.status === "running")) return null;
            // Typed in now, after whatever the terminal ran while it waited: it reads there too.
            yield* lockAgentConversation(tx, next.sessionId);
            const [position] = yield* tx
              .select({ value: max(agentTurns.ordinal) })
              .from(agentTurns)
              .where(eq(agentTurns.sessionId, next.sessionId));
            const last = position?.value ?? next.ordinal;
            const now = yield* DateTime.nowAsDate;
            const [row] = yield* tx
              .update(agentTurns)
              .set({
                status: "running",
                startedAt: now,
                ...(last > next.ordinal ? { ordinal: last + 1 } : {}),
              })
              .where(and(eq(agentTurns.id, next.id), eq(agentTurns.status, "queued")))
              .returning();
            return row === undefined ? null : toTurn(row);
          }),
        )
        .pipe(Effect.orDie);
      if (started !== null) yield* notify(started.sessionId);
      return started;
    });
    const requeueTerminalTurn = Effect.fnUntraced(function* (turnId: AgentTurnId) {
      const rows = yield* db
        .update(agentTurns)
        .set({ status: "queued", startedAt: null })
        .where(
          and(
            eq(agentTurns.id, turnId),
            eq(agentTurns.status, "running"),
            isNull(agentTurns.providerTurnId),
          ),
        )
        .returning({ sessionId: agentTurns.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const settleTerminalTurns = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .update(agentTurns)
        .set({ status: "interrupted", endedAt: now })
        .where(
          and(
            eq(agentTurns.processId, processId),
            eq(agentTurns.status, "running"),
            isNull(agentTurns.providerTurnId),
          ),
        )
        .returning({ sessionId: agentTurns.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    return ConversationTerminalTurnsRepo.of({
      startTerminalTurn,
      requeueTerminalTurn,
      settleTerminalTurns,
      backfillConversation,
    });
  });
  static readonly layer: Layer.Layer<
    ConversationTerminalTurnsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
