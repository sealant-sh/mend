import { PgClient } from "@effect/sql-pg";
import { SessionId } from "@mend/domain";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import {
  CONVERSATION_TAKE_STALE_MS,
  type ConversationHolder,
  type ConversationTake,
  type SharedConversationRecord,
} from "../harness-layouts.ts";
import { checkHistoryFence } from "../history-fence.ts";
import { holderOf } from "./internal.ts";

/** Conversations moved into the shared home, and which process holds each one: taken, bound and released under its fence. */
export interface SharedConversationsRepoShape {
  /**
   * A session's conversation moved into its owner's shared directory (decision 6): once shared
   * from now on, until the session ends. Idempotent: the first move's record stays.
   */
  readonly markConversationShared: (sessionId: string, owner: string) => Effect.Effect<void>;
  /** The record of a session's move into `C`; null for a conversation never shared. */
  readonly sharedConversationOf: (
    sessionId: string,
  ) => Effect.Effect<SharedConversationRecord | null>;
  /**
   * Take a conversation's one live agent process for a start in `launchId` (decision 6): taken
   * when nothing holds it, when its holder was released, when the process it names has exited,
   * or when a start took it and bound nothing for `CONVERSATION_TAKE_STALE_MS`. Every take grows
   * the fence. Otherwise held: a process the platform has not reported exited is still the
   * conversation's, an unreachable executor included, and nobody starts a second.
   */
  readonly takeConversation: (
    sessionId: string,
    launchId: string,
    /**
     * The process this start replaces (a hand-over's or a takeover's): taken from it while it
     * still runs, so nothing else can start, and the replaced process is stopped only by the
     * start that holds the take (review of mend#572, P3-2).
     */
    replacing?: string | null,
  ) => Effect.Effect<ConversationTake>;
  /** The started process, bound to the take whose fence it names; false when fenced out. */
  readonly bindConversation: (
    sessionId: string,
    fence: number,
    processId: string,
  ) => Effect.Effect<boolean>;
  /**
   * Release a conversation: by the process the platform reported exited, or by the fence of a
   * start that ended before it bound one. A newer take is never released by an older one.
   */
  readonly releaseConversation: (
    sessionId: string,
    by: { readonly processId: string } | { readonly fence: number },
  ) => Effect.Effect<void>;
  readonly conversationHolder: (sessionId: string) => Effect.Effect<ConversationHolder | null>;
}

/** Conversations moved into the shared home, and which process holds each one: taken, bound and released under its fence. */
export class SharedConversationsRepo extends Context.Service<
  SharedConversationsRepo,
  SharedConversationsRepoShape
>()("@mend/db/repos/harness-layouts/SharedConversationsRepo") {
  static readonly make: Effect.Effect<SharedConversationsRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const markConversationShared = Effect.fnUntraced(function* (
        sessionId: string,
        owner: string,
      ) {
        yield* sql`
            INSERT INTO shared_conversations (session_id, owner_user_id)
            VALUES (${sessionId}, ${owner})
            ON CONFLICT (session_id) DO NOTHING`.pipe(Effect.orDie);
      });
      const sharedConversationOf = Effect.fnUntraced(function* (sessionId: string) {
        const rows = yield* sql<{ readonly owner: string; readonly movedAt: Date }>`
            SELECT owner_user_id AS owner, moved_at AS "movedAt"
            FROM shared_conversations WHERE session_id = ${sessionId}`.pipe(Effect.orDie);
        const row = rows[0];
        return row === undefined ? null : { owner: row.owner, movedAt: new Date(row.movedAt) };
      });
      const conversationHolder = Effect.fnUntraced(function* (sessionId: string) {
        const rows = yield* sql`
          SELECT launch_id AS "launchId", process_id AS "processId", fence
          FROM conversation_processes WHERE session_id = ${sessionId}`.pipe(Effect.orDie);
        return rows[0] === undefined ? null : holderOf(rows[0]);
      });
      const takeConversation = Effect.fnUntraced(function* (
        sessionId: string,
        launchId: string,
        replacing: string | null = null,
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const allowed = yield* checkHistoryFence(sql, SessionId.make(sessionId)).pipe(
                Effect.result,
              );
              if (allowed._tag === "Failure")
                return { taken: false, launchId: null, processId: null } as const;
              yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:agent-conversation:${sessionId}`}))`;
              const staleSeconds = CONVERSATION_TAKE_STALE_MS / 1000;
              const rows = yield* sql<{ readonly fence: bigint }>`
          INSERT INTO conversation_processes (session_id, launch_id, process_id, fence)
          VALUES (${sessionId}, ${launchId}, NULL, 1)
          ON CONFLICT (session_id) DO UPDATE
            SET launch_id = excluded.launch_id, process_id = NULL,
                fence = conversation_processes.fence + 1, taken_at = now()
            WHERE conversation_processes.launch_id IS NULL
               OR (conversation_processes.process_id IS NULL
                   AND conversation_processes.taken_at < now() - make_interval(secs => ${staleSeconds}))
               OR (conversation_processes.process_id IS NOT NULL AND EXISTS (
                     SELECT 1 FROM session_processes p
                     WHERE p.id = conversation_processes.process_id AND p.exited_at IS NOT NULL))
               OR (${replacing}::text IS NOT NULL
                   AND conversation_processes.process_id = ${replacing}::text)
          RETURNING fence`.pipe(Effect.orDie);
              const taken = rows[0];
              if (taken !== undefined) return { taken: true, fence: Number(taken.fence) } as const;
              const holder = yield* conversationHolder(sessionId);
              return {
                taken: false,
                launchId: holder?.launchId ?? null,
                processId: holder?.processId ?? null,
              } as const;
            }),
          )
          .pipe(Effect.orDie);
      });
      const bindConversation = Effect.fnUntraced(function* (
        sessionId: string,
        fence: number,
        processId: string,
      ) {
        const rows = yield* sql`
          UPDATE conversation_processes SET process_id = ${processId}
          WHERE session_id = ${sessionId} AND fence = ${fence} AND launch_id IS NOT NULL
          RETURNING session_id`.pipe(Effect.orDie);
        return rows.length > 0;
      });
      const releaseConversation = Effect.fnUntraced(function* (
        sessionId: string,
        by: { readonly processId: string } | { readonly fence: number },
      ) {
        if ("processId" in by) {
          yield* sql`
            UPDATE conversation_processes SET launch_id = NULL, process_id = NULL
            WHERE session_id = ${sessionId} AND process_id = ${by.processId}`.pipe(Effect.orDie);
          return;
        }
        yield* sql`
          UPDATE conversation_processes SET launch_id = NULL, process_id = NULL
          WHERE session_id = ${sessionId} AND fence = ${by.fence} AND process_id IS NULL`.pipe(
          Effect.orDie,
        );
      });
      return SharedConversationsRepo.of({
        markConversationShared,
        sharedConversationOf,
        takeConversation,
        bindConversation,
        releaseConversation,
        conversationHolder,
      });
    });
  static readonly layer: Layer.Layer<SharedConversationsRepo, never, PgClient.PgClient> =
    Layer.effect(this, this.make);
}
