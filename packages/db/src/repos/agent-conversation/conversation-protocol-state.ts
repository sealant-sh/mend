import { type SessionProcessId } from "@mend/domain";
import { AgentProtocolControl } from "@mend/domain/workbench";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentProtocolControlJournal, sessionProcesses } from "../../schema/workbench.ts";
import { AgentControlJournalError, type AgentProtocolCursor } from "../agent-conversation.ts";

/** The protocol host's own state for a conversation: the controls it recorded and the cursor it resumes from. */
export interface ConversationProtocolStateRepoShape {
  readonly recordProtocolControl: (
    processId: SessionProcessId,
    control: AgentProtocolControl,
  ) => Effect.Effect<void, AgentControlJournalError>;
  readonly protocolControls: (
    processId: SessionProcessId,
  ) => Effect.Effect<ReadonlyArray<AgentProtocolControl>>;
  readonly protocolCursor: (processId: SessionProcessId) => Effect.Effect<AgentProtocolCursor>;
  readonly saveProtocolCursor: (
    processId: SessionProcessId,
    cursor: AgentProtocolCursor,
  ) => Effect.Effect<void>;
}

/** The protocol host's own state for a conversation: the controls it recorded and the cursor it resumes from. */
export class ConversationProtocolStateRepo extends Context.Service<
  ConversationProtocolStateRepo,
  ConversationProtocolStateRepoShape
>()("@mend/db/repos/agent-conversation/ConversationProtocolStateRepo") {
  static readonly make: Effect.Effect<ConversationProtocolStateRepoShape, never, MendDB> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const claimControlSlot = (processId: SessionProcessId, control: AgentProtocolControl) =>
        db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .insert(agentProtocolControlJournal)
              .values({ processId, ...control })
              .onConflictDoNothing();
            const [stored] = yield* tx
              .select()
              .from(agentProtocolControlJournal)
              .where(
                and(
                  eq(agentProtocolControlJournal.processId, processId),
                  eq(agentProtocolControlJournal.ordinal, control.ordinal),
                ),
              );
            return stored ?? null;
          }),
        );
      const recordProtocolControl = Effect.fnUntraced(function* (
        processId: SessionProcessId,
        control: AgentProtocolControl,
      ) {
        const holds = (stored: typeof agentProtocolControlJournal.$inferSelect | null) =>
          stored !== null &&
          stored.controlId === control.controlId &&
          stored.providerTurnId === control.providerTurnId &&
          stored.afterOutputLine === control.afterOutputLine &&
          stored.action === control.action;
        const claimed = yield* claimControlSlot(processId, control).pipe(Effect.result);
        if (claimed._tag === "Success") {
          if (holds(claimed.success)) return;
          return yield* new AgentControlJournalError({
            message: "The agent control conflicts with its recorded position.",
            cause: null,
          });
        }
        // A failed commit may still have landed. A `not-written` claim on the same slot settles
        // it: it finds the control (written) or takes the slot, so the control can never land.
        const settled = yield* claimControlSlot(processId, {
          ...control,
          action: "not-written",
        }).pipe(Effect.orDie);
        if (holds(settled)) return;
        return yield* new AgentControlJournalError({
          message: "The agent control could not be recorded.",
          cause: claimed.failure,
        });
      });
      const protocolControls = Effect.fnUntraced(function* (processId: SessionProcessId) {
        const rows = yield* db
          .select()
          .from(agentProtocolControlJournal)
          .where(eq(agentProtocolControlJournal.processId, processId))
          .orderBy(asc(agentProtocolControlJournal.ordinal))
          .pipe(Effect.orDie);
        return rows.map((row) => Schema.decodeUnknownSync(AgentProtocolControl)(row));
      });
      const protocolCursor = Effect.fnUntraced(function* (processId: SessionProcessId) {
        const [row] = yield* db
          .select({
            nextSequence: sessionProcesses.protocolOutputSeq,
          })
          .from(sessionProcesses)
          .where(eq(sessionProcesses.id, processId))
          .limit(1)
          .pipe(Effect.orDie);
        return row ?? { nextSequence: 0n };
      });
      const saveProtocolCursor = Effect.fnUntraced(function* (
        processId: SessionProcessId,
        cursor: AgentProtocolCursor,
      ) {
        yield* db
          .update(sessionProcesses)
          .set({
            protocolOutputSeq: cursor.nextSequence,
            updatedAt: yield* DateTime.nowAsDate,
          })
          .where(
            and(
              eq(sessionProcesses.id, processId),
              isNull(sessionProcesses.exitedAt),
              sql`${sessionProcesses.protocolOutputSeq} <= ${cursor.nextSequence}`,
            ),
          )
          .pipe(Effect.orDie);
      });
      return ConversationProtocolStateRepo.of({
        recordProtocolControl,
        protocolControls,
        protocolCursor,
        saveProtocolCursor,
      });
    });
  static readonly layer: Layer.Layer<ConversationProtocolStateRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
