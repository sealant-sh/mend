import { PgClient } from "@effect/sql-pg";
import type { OrganizationId, ProjectId, SessionId } from "@mend/domain";
import type {
  ConversationArchiveFile,
  ImportedHarness,
  ImportedThreadState,
} from "@mend/domain/workbench";
import { and, asc, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB, type MendDatabase } from "../client.ts";
import { notifyEvent } from "../events.ts";
import {
  type AgentTurnRow,
  agentItems,
  agentSessions,
  agentTurns,
  projects,
  sessionImportedConversationFiles,
  sessionImportedConversations,
  sessionProcesses,
} from "../schema/workbench.ts";
import {
  type BackfillTurnInput,
  landHistoryTurns,
  notifyAgentConversation,
} from "./agent-conversation.ts";

/** A conversation imported into one session, without its bytes. */
export interface ImportedConversation {
  readonly sessionId: SessionId;
  readonly projectId: ProjectId;
  readonly ownerUserId: string;
  readonly harness: ImportedHarness;
  readonly nativeId: string;
  readonly threadState?: ImportedThreadState;
  /** Where it ran on the person's machine. */
  readonly source: { readonly checkout: string; readonly home: string };
  readonly files: ReadonlyArray<ConversationArchiveFile>;
  readonly byteLength: number;
  readonly permissionMode: "bypass" | "ask" | null;
  /** When the session's first agent started over it; null while it waits for that launch. */
  readonly deliveredAt: Date | null;
}

export interface ImportedConversationFile {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

type ImportedHistory = Pick<AgentTurnRow, "id" | "ordinal" | "createdAt" | "startedAt" | "endedAt">;

export type SaveImportedConversation =
  | { readonly _tag: "Saved"; readonly turns: number }
  /** The same person already imported this native conversation into this project. */
  | { readonly _tag: "AlreadyImported"; readonly sessionId: SessionId }
  /** The session already holds another imported conversation. */
  | { readonly _tag: "SessionTaken" };

/**
 * Imported conversations (SLNT-895): the person's own native files for one session, kept sealed
 * until its first agent starts, and the turns they showed before any launch. Deleting the session,
 * its project or its owner deletes them; so does removing the owner from the organization.
 */
export class ImportedConversationsRepo extends Context.Service<
  ImportedConversationsRepo,
  {
    /** The session this person imported `nativeId` into in this project, if they did. */
    readonly sessionOf: (input: {
      readonly ownerUserId: string;
      readonly projectId: ProjectId;
      readonly harness: ImportedHarness;
      readonly nativeId: string;
    }) => Effect.Effect<SessionId | null>;
    readonly bySession: (sessionId: SessionId) => Effect.Effect<ImportedConversation | null>;
    /** The first launch's permission mode for each undelivered import, even during launch. */
    readonly undeliveredAmong: (
      sessionIds: ReadonlyArray<SessionId>,
    ) => Effect.Effect<ReadonlyMap<SessionId, ImportedConversation["permissionMode"]>>;
    /** Initial T3 sidebar state belongs to the importer, even on a shared project. */
    readonly threadStatesAmong: (
      ownerUserId: string,
      sessionIds: ReadonlyArray<SessionId>,
    ) => Effect.Effect<ReadonlyMap<string, ImportedThreadState>>;
    /** Last completed turn of each waiting import a list can show without reading its history. */
    readonly waitingHistoryAmong: (
      sessionIds: ReadonlyArray<SessionId>,
    ) => Effect.Effect<ReadonlyMap<string, ImportedHistory>>;
    /** The files' bytes, in arrival order. */
    readonly files: (
      sessionId: SessionId,
    ) => Effect.Effect<ReadonlyArray<ImportedConversationFile>>;
    /**
     * Keep the conversation and land its turns as imported history, in one transaction: nothing is
     * kept when another import holds its native key or the session, which the answer names.
     */
    readonly save: (
      conversation: Omit<ImportedConversation, "deliveredAt">,
      bytes: ReadonlyArray<ImportedConversationFile>,
      turns: ReadonlyArray<BackfillTurnInput>,
    ) => Effect.Effect<SaveImportedConversation>;
    /** The session's first agent started over the delivered files; true when this call said so. */
    readonly markDelivered: (sessionId: SessionId) => Effect.Effect<boolean>;
  }
>()("@mend/db/repos/ImportedConversationsRepo") {
  static readonly layer: Layer.Layer<ImportedConversationsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(
      ImportedConversationsRepo,
      Effect.gen(function* () {
        const db = yield* MendDB;
        const pg = yield* PgClient.PgClient;

        const sessionOf = Effect.fnUntraced(function* (input: {
          readonly ownerUserId: string;
          readonly projectId: ProjectId;
          readonly harness: ImportedHarness;
          readonly nativeId: string;
        }) {
          const [row] = yield* db
            .select({ sessionId: sessionImportedConversations.sessionId })
            .from(sessionImportedConversations)
            .where(
              and(
                eq(sessionImportedConversations.ownerUserId, input.ownerUserId),
                eq(sessionImportedConversations.projectId, input.projectId),
                eq(sessionImportedConversations.harness, input.harness),
                eq(sessionImportedConversations.nativeId, input.nativeId),
              ),
            )
            .limit(1)
            .pipe(Effect.orDie);
          return row?.sessionId ?? null;
        });

        const bySession = Effect.fnUntraced(function* (sessionId: SessionId) {
          const [row] = yield* db
            .select()
            .from(sessionImportedConversations)
            .where(eq(sessionImportedConversations.sessionId, sessionId))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toConversation(row);
        });

        const undeliveredAmong = Effect.fnUntraced(function* (
          sessionIds: ReadonlyArray<SessionId>,
        ) {
          if (sessionIds.length === 0)
            return new Map<SessionId, ImportedConversation["permissionMode"]>();
          // By the primary key: one row per session, whatever the list holds.
          const rows = yield* db
            .select({
              sessionId: sessionImportedConversations.sessionId,
              permissionMode: sessionImportedConversations.permissionMode,
            })
            .from(sessionImportedConversations)
            .where(
              and(
                inArray(sessionImportedConversations.sessionId, [...sessionIds]),
                isNull(sessionImportedConversations.deliveredAt),
              ),
            )
            .pipe(Effect.orDie);
          return new Map(rows.map((row) => [row.sessionId, row.permissionMode]));
        });

        const threadStatesAmong = Effect.fnUntraced(function* (
          ownerUserId: string,
          sessionIds: ReadonlyArray<SessionId>,
        ) {
          const states = new Map<string, ImportedThreadState>();
          if (sessionIds.length === 0) return states;
          const rows = yield* db
            .select({
              sessionId: sessionImportedConversations.sessionId,
              state: sessionImportedConversations.threadState,
            })
            .from(sessionImportedConversations)
            .where(
              and(
                eq(sessionImportedConversations.ownerUserId, ownerUserId),
                inArray(sessionImportedConversations.sessionId, [...sessionIds]),
                isNull(sessionImportedConversations.deliveredAt),
              ),
            )
            .pipe(Effect.orDie);
          for (const row of rows) if (row.state !== null) states.set(row.sessionId, row.state);
          return states;
        });

        const waitingHistoryAmong = Effect.fnUntraced(function* (
          sessionIds: ReadonlyArray<SessionId>,
        ) {
          if (sessionIds.length === 0) return new Map<string, ImportedHistory>();
          // An import lands a contiguous sequence of completed turns starting at zero. A native
          // proposal needs the person's implementation history, so let its client read that thread.
          const proposals = db
            .select({ id: agentItems.id })
            .from(agentItems)
            .where(
              and(
                eq(agentItems.sessionId, agentTurns.sessionId),
                eq(agentItems.kind, "plan"),
                sql`${agentItems.data} ->> '_tag' = 'ProposedPlan'`,
              ),
            );
          const rows = yield* db
            .selectDistinctOn([agentTurns.sessionId], {
              sessionId: agentTurns.sessionId,
              id: agentTurns.id,
              ordinal: agentTurns.ordinal,
              createdAt: agentTurns.createdAt,
              startedAt: agentTurns.startedAt,
              endedAt: agentTurns.endedAt,
            })
            .from(agentTurns)
            .innerJoin(
              sessionImportedConversations,
              eq(sessionImportedConversations.sessionId, agentTurns.sessionId),
            )
            .where(
              and(
                inArray(agentTurns.sessionId, [...sessionIds]),
                isNull(sessionImportedConversations.deliveredAt),
                eq(agentTurns.imported, true),
                notExists(proposals),
              ),
            )
            .orderBy(asc(agentTurns.sessionId), desc(agentTurns.ordinal))
            .pipe(Effect.orDie);
          return new Map(rows.map(({ sessionId, ...turn }) => [sessionId, turn]));
        });

        const files = Effect.fnUntraced(function* (sessionId: SessionId) {
          const conversation = yield* bySession(sessionId);
          if (conversation === null) return [];
          const rows = yield* db
            .select({
              relativePath: sessionImportedConversationFiles.relativePath,
              content: sessionImportedConversationFiles.content,
            })
            .from(sessionImportedConversationFiles)
            .where(eq(sessionImportedConversationFiles.sessionId, sessionId))
            .orderBy(asc(sessionImportedConversationFiles.relativePath))
            .pipe(Effect.orDie);
          const byPath = new Map(rows.map((row) => [row.relativePath, row.content]));
          return conversation.files.flatMap((file) => {
            const content = byPath.get(file.relativePath);
            return content === undefined
              ? []
              : [
                  {
                    relativePath: file.relativePath,
                    bytes: new Uint8Array(content),
                  },
                ];
          });
        });

        const save = Effect.fnUntraced(function* (
          conversation: Omit<ImportedConversation, "deliveredAt">,
          bytes: ReadonlyArray<ImportedConversationFile>,
          turns: ReadonlyArray<BackfillTurnInput>,
        ) {
          const outcome = yield* db
            .transaction((tx) =>
              Effect.gen(function* () {
                // One import per session and per native key at a time: the session's row is the lock.
                yield* tx
                  .select({ id: agentSessions.id })
                  .from(agentSessions)
                  .where(eq(agentSessions.id, conversation.sessionId))
                  .for("update");
                const [held] = yield* tx
                  .select({ nativeId: sessionImportedConversations.nativeId })
                  .from(sessionImportedConversations)
                  .where(eq(sessionImportedConversations.sessionId, conversation.sessionId));
                if (held !== undefined) return { _tag: "SessionTaken" } as const;
                const [inserted] = yield* tx
                  .insert(sessionImportedConversations)
                  .values({
                    sessionId: conversation.sessionId,
                    projectId: conversation.projectId,
                    ownerUserId: conversation.ownerUserId,
                    harness: conversation.harness,
                    nativeId: conversation.nativeId,
                    sourceCheckout: conversation.source.checkout,
                    sourceHome: conversation.source.home,
                    files: conversation.files,
                    byteLength: conversation.byteLength,
                    permissionMode: conversation.permissionMode,
                    threadState: conversation.threadState ?? null,
                  })
                  .onConflictDoNothing({
                    target: [
                      sessionImportedConversations.ownerUserId,
                      sessionImportedConversations.projectId,
                      sessionImportedConversations.harness,
                      sessionImportedConversations.nativeId,
                    ],
                  })
                  .returning({ sessionId: sessionImportedConversations.sessionId });
                if (inserted === undefined) {
                  const [earlier] = yield* tx
                    .select({ sessionId: sessionImportedConversations.sessionId })
                    .from(sessionImportedConversations)
                    .where(
                      and(
                        eq(sessionImportedConversations.ownerUserId, conversation.ownerUserId),
                        eq(sessionImportedConversations.projectId, conversation.projectId),
                        eq(sessionImportedConversations.harness, conversation.harness),
                        eq(sessionImportedConversations.nativeId, conversation.nativeId),
                      ),
                    );
                  if (earlier === undefined)
                    return yield* Effect.die(new Error("imported conversation vanished"));
                  return {
                    _tag: "AlreadyImported",
                    sessionId: earlier.sessionId,
                  } as const;
                }
                for (const file of bytes)
                  yield* tx.insert(sessionImportedConversationFiles).values({
                    sessionId: conversation.sessionId,
                    relativePath: file.relativePath,
                    content: Buffer.from(
                      file.bytes.buffer,
                      file.bytes.byteOffset,
                      file.bytes.byteLength,
                    ),
                  });
                const landed = yield* landHistoryTurns(
                  tx,
                  conversation.sessionId,
                  { imported: true },
                  turns,
                );
                // A handoff's first session and its siblings start as launch candidates. Once
                // their history is saved they wait for a message, so neither the live limits
                // nor boot recovery should count them. Leave a hold or admitted start alone.
                const now = yield* DateTime.nowAsDate;
                yield* tx
                  .update(agentSessions)
                  .set({ status: "stopped", settledAt: now, updatedAt: now })
                  .where(
                    and(
                      eq(agentSessions.id, conversation.sessionId),
                      eq(agentSessions.status, "starting"),
                      isNull(agentSessions.settledAt),
                      isNull(agentSessions.startedAt),
                      isNull(agentSessions.sealantWorkspaceId),
                      isNull(agentSessions.sealantRunId),
                      isNull(agentSessions.sealantSessionId),
                      isNull(agentSessions.executorCreateKey),
                      isNull(agentSessions.captureDrain),
                      sql`NOT removal_fence_admitted(${agentSessions.id})`,
                      notExists(
                        tx
                          .select({ id: sessionProcesses.id })
                          .from(sessionProcesses)
                          .where(eq(sessionProcesses.sessionId, conversation.sessionId)),
                      ),
                    ),
                  );
                return { _tag: "Saved", turns: landed } as const;
              }),
            )
            .pipe(Effect.orDie);
          if (outcome._tag === "Saved") {
            const { sessionId, projectId } = conversation;
            yield* notifyEvent(pg, { type: "session", sessionId, projectId });
            if (outcome.turns > 0) yield* notifyAgentConversation(db, pg, sessionId);
          }
          return outcome;
        });

        const markDelivered = Effect.fnUntraced(function* (sessionId: SessionId) {
          const now = yield* DateTime.nowAsDate;
          const rows = yield* db
            .update(sessionImportedConversations)
            .set({ deliveredAt: now })
            .where(
              and(
                eq(sessionImportedConversations.sessionId, sessionId),
                isNull(sessionImportedConversations.deliveredAt),
              ),
            )
            .returning({ sessionId: sessionImportedConversations.sessionId })
            .pipe(Effect.orDie);
          return rows.length === 1;
        });

        return ImportedConversationsRepo.of({
          sessionOf,
          bySession,
          undeliveredAmong,
          waitingHistoryAmong,
          threadStatesAmong,
          files,
          save,
          markDelivered,
        });
      }),
    );
}

type Row = typeof sessionImportedConversations.$inferSelect;

const toConversation = (row: Row): ImportedConversation => ({
  sessionId: row.sessionId,
  projectId: row.projectId,
  ownerUserId: row.ownerUserId,
  harness: row.harness,
  nativeId: row.nativeId,
  source: { checkout: row.sourceCheckout, home: row.sourceHome },
  files: row.files,
  byteLength: row.byteLength,
  permissionMode: row.permissionMode,
  ...(row.threadState === null ? {} : { threadState: row.threadState }),
  deliveredAt: row.deliveredAt,
});

/**
 * Member removal, inside its transaction: the imported conversations of the person's sessions in
 * the organization go with the rest of their private state. Turns already shown stay, as other
 * turns of their sessions do.
 */
export const deleteImportedConversationsOf = Effect.fnUntraced(function* (
  tx: Pick<MendDatabase, "delete" | "select">,
  userId: string,
  organizationId: OrganizationId,
) {
  const inOrganization = tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.organizationId, organizationId));
  yield* tx
    .delete(sessionImportedConversations)
    .where(
      and(
        eq(sessionImportedConversations.ownerUserId, userId),
        inArray(sessionImportedConversations.projectId, inOrganization),
      ),
    );
});
