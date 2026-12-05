import { PgClient } from "@effect/sql-pg";
import type { SessionId } from "@mend/domain";
import type { ExecutorCall, ExecutorCalls } from "@mend/domain/workbench";
import { and, desc, eq, gt, lt, or } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { agentSessions, executorCalls } from "../../schema/workbench.ts";
import { type ExecutorCallRow, executorCallView } from "../executor.ts";

/** The Executor calls a session's agent made: their record, approval claims and the session's list of them. */
export interface ExecutorCallsRepoShape {
  readonly call: (id: string) => Effect.Effect<ExecutorCallRow | null>;
  readonly calls: (
    sessionId: SessionId,
    before?: string,
  ) => Effect.Effect<typeof ExecutorCalls.Type>;
  readonly saveCall: (row: ExecutorCallRow) => Effect.Effect<ExecutorCall>;
  readonly claimCall: (row: ExecutorCallRow) => Effect.Effect<boolean>;
  readonly claimApproval: (id: string, actorId: string) => Effect.Effect<boolean>;
}

/** The Executor calls a session's agent made: their record, approval claims and the session's list of them. */
export class ExecutorCallsRepo extends Context.Service<ExecutorCallsRepo, ExecutorCallsRepoShape>()(
  "@mend/db/repos/executor/ExecutorCallsRepo",
) {
  static readonly make: Effect.Effect<ExecutorCallsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const pg = yield* PgClient.PgClient;
      /**
       * A call of one session moved on: its conversation shows the answer, and its list of calls
       * the call. The project is the session's, read again since a call row carries none.
       */
      const announce = Effect.fnUntraced(function* (
        sessionId: SessionId,
        conversation: "conversation" | "calls",
      ) {
        const [session] = yield* db
          .select({ projectId: agentSessions.projectId })
          .from(agentSessions)
          .where(eq(agentSessions.id, sessionId))
          .pipe(Effect.orDie);
        if (session === undefined) return;
        const { projectId } = session;
        if (conversation === "conversation")
          yield* notifyEvent(pg, { type: "agent-conversation", sessionId, projectId });
        yield* notifyEvent(pg, { type: "executor-call", sessionId, projectId });
      });
      const call = (id: string) =>
        db
          .select()
          .from(executorCalls)
          .where(eq(executorCalls.id, id))
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows[0] ?? null),
          );
      return ExecutorCallsRepo.of({
        call,
        calls: (sessionId, before) =>
          Effect.gen(function* () {
            // A held call past its time expires as it is read: nothing else is watching the clock.
            const expired = yield* db
              .update(executorCalls)
              .set({
                outcome: "expired",
                message: "This Executor call expired. Run the tool again if it is still needed.",
                sealedResult: null,
                observedAt: new Date(),
              })
              .where(
                and(
                  eq(executorCalls.sessionId, sessionId),
                  or(eq(executorCalls.outcome, "held"), eq(executorCalls.outcome, "answering")),
                  lt(executorCalls.expiresAt, new Date()),
                ),
              )
              .returning({ id: executorCalls.id })
              .pipe(Effect.orDie);
            if (expired.length > 0) yield* announce(sessionId, "conversation");
            const anchor = before === undefined ? null : yield* call(before);
            const rows = yield* db
              .select()
              .from(executorCalls)
              .where(
                and(
                  eq(executorCalls.sessionId, sessionId),
                  anchor === null || anchor.sessionId !== sessionId
                    ? undefined
                    : or(
                        lt(executorCalls.createdAt, anchor.createdAt),
                        and(
                          eq(executorCalls.createdAt, anchor.createdAt),
                          lt(executorCalls.id, anchor.id),
                        ),
                      ),
                ),
              )
              .orderBy(desc(executorCalls.createdAt), desc(executorCalls.id))
              .limit(101)
              .pipe(Effect.orDie);
            const shown = rows.slice(0, 100);
            return {
              calls: shown.map(executorCallView),
              olderCursor: rows.length > 100 ? (shown.at(-1)?.id ?? null) : null,
            };
          }),
        saveCall: (row) =>
          Effect.gen(function* () {
            yield* db
              .insert(executorCalls)
              .values(row)
              .onConflictDoUpdate({ target: executorCalls.id, set: row })
              .pipe(Effect.orDie);
            yield* announce(row.sessionId, "conversation");
            return executorCallView(row);
          }),
        claimCall: (row) =>
          Effect.gen(function* () {
            const claimed = yield* db
              .insert(executorCalls)
              .values(row)
              .onConflictDoNothing()
              .returning({ id: executorCalls.id })
              .pipe(Effect.orDie);
            if (claimed.length !== 1) return false;
            yield* announce(row.sessionId, "calls");
            return true;
          }),
        claimApproval: (id, actorId) =>
          Effect.gen(function* () {
            const [claimed] = yield* db
              .update(executorCalls)
              .set({ outcome: "answering", observedAt: new Date() })
              .where(
                and(
                  eq(executorCalls.id, id),
                  eq(executorCalls.approverId, actorId),
                  eq(executorCalls.outcome, "held"),
                  gt(executorCalls.expiresAt, new Date()),
                ),
              )
              .returning({ sessionId: executorCalls.sessionId })
              .pipe(Effect.orDie);
            if (claimed === undefined) return false;
            yield* announce(claimed.sessionId, "calls");
            return true;
          }),
      });
    });
  static readonly layer: Layer.Layer<ExecutorCallsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
