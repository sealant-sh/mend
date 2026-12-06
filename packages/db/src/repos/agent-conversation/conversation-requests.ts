import { PgClient } from "@effect/sql-pg";
import { AgentRequestId, type SessionId, type SessionProcessId } from "@mend/domain";
import { AgentRequest } from "@mend/domain/workbench";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { agentRequests } from "../../schema/workbench.ts";
import {
  AgentRequestAlreadyResolvedError,
  AgentRequestNotFoundError,
  type OpenAgentRequestInput,
  type ResolveAgentRequestInput,
} from "../agent-conversation.ts";
import { notifyIn, toRequest } from "./internal.ts";

/** What the agent asks of a person mid-turn: requests opened, listed, answered and resolved, and their responses on the way back. */
export interface ConversationRequestsRepoShape {
  readonly openRequest: (input: OpenAgentRequestInput) => Effect.Effect<AgentRequest>;
  readonly byRequestId: (id: AgentRequestId) => Effect.Effect<AgentRequest | null>;
  readonly listRequests: (
    sessionId: SessionId,
    pendingOnly: boolean,
  ) => Effect.Effect<ReadonlyArray<AgentRequest>, StorageUnavailable>;
  readonly hasPendingRequests: (sessionId: SessionId) => Effect.Effect<boolean>;
  /** Each session's oldest request still pending, in one statement; sessions with none are absent. */
  readonly oldestPendingRequests: (
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyArray<AgentRequest>>;
  readonly prepareRequestResponse: (
    id: AgentRequestId,
    response: ResolveAgentRequestInput,
    decidedBy: string,
  ) => Effect.Effect<AgentRequest, AgentRequestNotFoundError | AgentRequestAlreadyResolvedError>;
  readonly completeRequestResponse: (
    id: AgentRequestId,
  ) => Effect.Effect<AgentRequest, AgentRequestNotFoundError>;
  readonly failRequestResponse: (id: AgentRequestId) => Effect.Effect<void>;
  readonly resolveRequest: (
    id: AgentRequestId,
    response: ResolveAgentRequestInput,
    decidedBy: string,
  ) => Effect.Effect<AgentRequest, AgentRequestNotFoundError | AgentRequestAlreadyResolvedError>;
  readonly resolveProviderRequest: (
    processId: SessionProcessId,
    providerRequestId: string,
  ) => Effect.Effect<void>;
  /** Crash recovery: a response caught mid-delivery reads `sending` forever; make it answerable again. */
  readonly resetSendingResponses: (
    processId: SessionProcessId,
  ) => Effect.Effect<void, StorageUnavailable>;
}

/** What the agent asks of a person mid-turn: requests opened, listed, answered and resolved, and their responses on the way back. */
export class ConversationRequestsRepo extends Context.Service<
  ConversationRequestsRepo,
  ConversationRequestsRepoShape
>()("@mend/db/repos/agent-conversation/ConversationRequestsRepo") {
  static readonly make: Effect.Effect<
    ConversationRequestsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const openRequest = Effect.fnUntraced(function* (input: OpenAgentRequestInput) {
      const [row] = yield* db
        .insert(agentRequests)
        .values({
          id: AgentRequestId.make(crypto.randomUUID()),
          sessionId: input.sessionId,
          processId: input.processId,
          turnId: input.turnId,
          kind: input.kind,
          providerRequestId: input.providerRequestId,
          providerItemId: input.providerItemId,
          title: input.title,
          detail: input.detail,
          questions: input.questions,
        })
        .onConflictDoUpdate({
          target: [agentRequests.processId, agentRequests.providerRequestId],
          set: {
            turnId: input.turnId,
            kind: input.kind,
            providerItemId: input.providerItemId,
            title: input.title,
            detail: input.detail,
            questions: input.questions,
          },
        })
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined)
        return yield* Effect.die(new Error("agent request upsert returned no row"));
      yield* notify(input.sessionId);
      return toRequest(row);
    });
    const byRequestId = Effect.fnUntraced(function* (id: AgentRequestId) {
      const [row] = yield* db
        .select()
        .from(agentRequests)
        .where(eq(agentRequests.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toRequest(row);
    });
    const listRequests = Effect.fnUntraced(function* (sessionId: SessionId, pendingOnly: boolean) {
      const rows = yield* db
        .select()
        .from(agentRequests)
        .where(
          pendingOnly
            ? and(eq(agentRequests.sessionId, sessionId), eq(agentRequests.status, "pending"))
            : eq(agentRequests.sessionId, sessionId),
        )
        .orderBy(asc(agentRequests.createdAt));
      return rows.map(toRequest);
    }, failTransientStorage("ConversationRequestsRepo.listRequests"));
    const hasPendingRequests = Effect.fnUntraced(function* (sessionId: SessionId) {
      const [row] = yield* db
        .select({ id: agentRequests.id })
        .from(agentRequests)
        .where(and(eq(agentRequests.sessionId, sessionId), eq(agentRequests.status, "pending")))
        .limit(1)
        .pipe(Effect.orDie);
      return row !== undefined;
    });
    const oldestPendingRequests = Effect.fnUntraced(function* (
      sessionIds: ReadonlyArray<SessionId>,
    ) {
      if (sessionIds.length === 0) return [];
      const rows = yield* db
        .selectDistinctOn([agentRequests.sessionId])
        .from(agentRequests)
        .where(
          and(
            inArray(agentRequests.sessionId, [...sessionIds]),
            eq(agentRequests.status, "pending"),
          ),
        )
        .orderBy(asc(agentRequests.sessionId), asc(agentRequests.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toRequest);
    });
    const prepareRequestResponse = Effect.fnUntraced(function* (
      id: AgentRequestId,
      response: ResolveAgentRequestInput,
      decidedBy: string,
    ) {
      const [existing] = yield* db
        .select()
        .from(agentRequests)
        .where(eq(agentRequests.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (existing === undefined) return yield* new AgentRequestNotFoundError({ requestId: id });
      if (
        existing.status !== "pending" ||
        (existing.responseDelivery !== "none" && existing.responseDelivery !== "failed")
      ) {
        return yield* new AgentRequestAlreadyResolvedError({ requestId: id });
      }
      const [row] = yield* db
        .update(agentRequests)
        .set({
          decision: "decision" in response ? response.decision : null,
          answers: "answers" in response ? response.answers : null,
          decidedBy,
          decidedAt: yield* DateTime.nowAsDate,
          responseDelivery: "sending",
        })
        .where(
          and(
            eq(agentRequests.id, id),
            eq(agentRequests.status, "pending"),
            sql`${agentRequests.responseDelivery} IN ('none', 'failed')`,
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) {
        return yield* new AgentRequestAlreadyResolvedError({ requestId: id });
      }
      yield* notify(row.sessionId);
      return toRequest(row);
    });
    const completeRequestResponse = Effect.fnUntraced(function* (id: AgentRequestId) {
      const [row] = yield* db
        .update(agentRequests)
        .set({ status: "resolved", responseDelivery: "delivered" })
        .where(
          and(
            eq(agentRequests.id, id),
            eq(agentRequests.status, "pending"),
            eq(agentRequests.responseDelivery, "sending"),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentRequestNotFoundError({ requestId: id });
      yield* notify(row.sessionId);
      return toRequest(row);
    });
    const failRequestResponse = Effect.fnUntraced(function* (id: AgentRequestId) {
      const rows = yield* db
        .update(agentRequests)
        .set({ responseDelivery: "failed" })
        .where(and(eq(agentRequests.id, id), eq(agentRequests.responseDelivery, "sending")))
        .returning({ sessionId: agentRequests.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const resolveRequest = Effect.fnUntraced(function* (
      id: AgentRequestId,
      response: ResolveAgentRequestInput,
      decidedBy: string,
    ) {
      yield* prepareRequestResponse(id, response, decidedBy);
      return yield* completeRequestResponse(id);
    });
    const resolveProviderRequest = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      providerRequestId: string,
    ) {
      const rows = yield* db
        .update(agentRequests)
        .set({ status: "resolved", decidedAt: yield* DateTime.nowAsDate })
        .where(
          and(
            eq(agentRequests.processId, processId),
            eq(agentRequests.providerRequestId, providerRequestId),
            eq(agentRequests.status, "pending"),
          ),
        )
        .returning({ sessionId: agentRequests.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const resetSendingResponses = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const rows = yield* db
        .update(agentRequests)
        .set({ responseDelivery: "failed" })
        .where(
          and(
            eq(agentRequests.processId, processId),
            eq(agentRequests.status, "pending"),
            eq(agentRequests.responseDelivery, "sending"),
          ),
        )
        .returning({ sessionId: agentRequests.sessionId });
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    }, failTransientStorage("ConversationRequestsRepo.resetSendingResponses"));
    return ConversationRequestsRepo.of({
      openRequest,
      byRequestId,
      listRequests,
      hasPendingRequests,
      oldestPendingRequests,
      prepareRequestResponse,
      completeRequestResponse,
      failRequestResponse,
      resolveRequest,
      resolveProviderRequest,
      resetSendingResponses,
    });
  });
  static readonly layer: Layer.Layer<ConversationRequestsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
