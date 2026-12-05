import type { ProjectId } from "@mend/domain";
import {
  AGENT_MEMORY_MAX_BYTES,
  agentMemoryMaxFileBytes,
  AGENT_MEMORY_MAX_FILES,
  AgentMemoryEntry,
  agentMemoryNameOf,
  piProfileFileBytes,
  validateAgentMemoryPath,
} from "@mend/domain/workbench";
import { and, eq, sql } from "drizzle-orm";
import { DateTime, Effect } from "effect";

import { type MendDatabase } from "../../client.ts";
import { agentMemoryFiles, agentMemoryVersions } from "../../schema/workbench.ts";
import {
  type AgentMemoryImportReport,
  type HoldsDatabase,
  type StoredMemoryFile,
  agentMemoryDigest,
  isSoleCopy,
} from "../agent-memory.ts";

/**
 * Each person's agent memory per project (docs/adr/0009-agent-memory-per-person-per-project.md):
 * what a session receives at launch, and what it saved when its agent ended. Every version Mend
 * replaces or deletes is kept (the newest `VERSIONS_KEPT` per file), so a save never loses what
 * another session wrote.
 */

export type MemoryFile = {
  readonly path: string;
  readonly encoding: "utf8" | "base64";
  readonly contents: string;
};

export const VERSIONS_KEPT = 20;

export type DigestedFile = MemoryFile & { readonly digest: string };

/** A report's list, as an import fills it in. */
export type Mutable<K extends keyof AgentMemoryImportReport> = Array<
  AgentMemoryImportReport[K][number]
>;

/** No database check: a binary version is held only by the same bytes. */
export const noDatabaseCheck: HoldsDatabase = () => Effect.succeed(false);

/** `from <who>, <yyyy-mm-dd>`: who the second side of a merge came from, as its notes say. */
export const mergeNote = (who: string, at: Date) => `from ${who}, ${at.toISOString().slice(0, 10)}`;

export type Tx = Pick<MendDatabase, "select" | "insert" | "update" | "delete" | "execute">;

export const toEntry = (row: typeof agentMemoryFiles.$inferSelect): AgentMemoryEntry => {
  const named = agentMemoryNameOf(row.path);
  return new AgentMemoryEntry({
    path: row.path,
    harness: named?.harness ?? "unknown",
    name: named?.name ?? row.path,
    bytes: row.bytes,
    digest: row.digest,
    updatedAt: row.updatedAt,
    updatedBySession: row.updatedBySession,
  });
};

export const toStored = (row: typeof agentMemoryFiles.$inferSelect): StoredMemoryFile => ({
  path: row.path,
  encoding: row.encoding,
  contents: row.contents,
  digest: row.digest,
  updatedBySession: row.updatedBySession,
});

/** A file Mend stores: a memory path, and within the per-file limit. */
export const storable = (file: MemoryFile): boolean =>
  validateAgentMemoryPath(file.path) === null &&
  (piProfileFileBytes(file)?.byteLength ?? Number.POSITIVE_INFINITY) <=
    agentMemoryMaxFileBytes(file.path);

/** One person's memory in one project. */
export const of = (userId: string, projectId: ProjectId) =>
  and(eq(agentMemoryFiles.userId, userId), eq(agentMemoryFiles.projectId, projectId));

/** One read-back, import or removal at a time per person and project. */
export const lock = (tx: Tx, userId: string, projectId: ProjectId) =>
  tx
    .execute(
      sql`select pg_advisory_xact_lock(hashtext(${`mend:agent-memory:${userId}:${projectId}`}))`,
    )
    .pipe(Effect.orDie);

/** The files Mend stores out of `files`, in order, within the count and total-size limits. */
export const withinLimits = <F extends MemoryFile>(files: ReadonlyArray<F>): ReadonlyArray<F> => {
  const kept: Array<F> = [];
  let total = 0;
  for (const file of files) {
    if (!storable(file) || kept.length >= AGENT_MEMORY_MAX_FILES) continue;
    const bytes = piProfileFileBytes(file)?.byteLength ?? 0;
    if (total + bytes > AGENT_MEMORY_MAX_BYTES) continue;
    total += bytes;
    kept.push(file);
  }
  return kept;
};

/**
 * The one place a version is written: every path that displaces a stored file, or keeps an
 * input a merge did not hold whole, comes through here. `version` is kept beside `current`,
 * the file the store holds after this step (null when the path is deleted), and is pinned when
 * it is the only copy of something (`isSoleCopy`): the cap of `VERSIONS_KEPT` unpinned
 * versions per file never takes a pinned one. Pinning sticks once set.
 */
export const keepVersion = (
  tx: Tx,
  userId: string,
  projectId: ProjectId,
  version: StoredMemoryFile,
  current: MemoryFile | null,
  holdsDatabase: HoldsDatabase,
) =>
  Effect.gen(function* () {
    const pinned = yield* isSoleCopy(version, current, holdsDatabase);
    yield* tx
      .insert(agentMemoryVersions)
      .values({
        userId,
        projectId,
        path: version.path,
        digest: version.digest,
        encoding: version.encoding,
        contents: version.contents,
        pinned,
      })
      .onConflictDoUpdate({
        target: [
          agentMemoryVersions.userId,
          agentMemoryVersions.projectId,
          agentMemoryVersions.path,
          agentMemoryVersions.digest,
        ],
        set: {
          savedAt: yield* DateTime.nowAsDate,
          pinned: sql`agent_memory_versions.pinned or ${pinned}`,
        },
      })
      .pipe(Effect.orDie);
    yield* tx
      .execute(
        sql`delete from agent_memory_versions where user_id = ${userId} and project_id = ${projectId}
          and path = ${version.path} and not pinned and digest not in (
            select digest from agent_memory_versions where user_id = ${userId}
              and project_id = ${projectId} and path = ${version.path} and not pinned
            order by saved_at desc limit ${VERSIONS_KEPT})`,
      )
      .pipe(Effect.orDie);
  });

export const write = Effect.fn(function* (
  tx: Tx,
  userId: string,
  projectId: ProjectId,
  file: MemoryFile,
  sessionId: string | null,
) {
  const values = {
    encoding: file.encoding,
    contents: file.contents,
    digest: agentMemoryDigest(file),
    bytes: piProfileFileBytes(file)?.byteLength ?? 0,
    updatedAt: yield* DateTime.nowAsDate,
    updatedBySession: sessionId,
  };
  yield* tx
    .insert(agentMemoryFiles)
    .values({ userId, projectId, path: file.path, ...values })
    .onConflictDoUpdate({
      target: [agentMemoryFiles.userId, agentMemoryFiles.projectId, agentMemoryFiles.path],
      set: values,
    })
    .pipe(Effect.orDie);
});
