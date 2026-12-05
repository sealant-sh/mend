import type { ProjectId } from "@mend/domain";
import { AgentMemoryEntry } from "@mend/domain/workbench";
import { and, asc, desc, eq } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentMemoryFiles, agentMemoryVersions } from "../../schema/workbench.ts";
import {
  type AgentMemoryReadBack,
  type HoldsDatabase,
  type MergeText,
  type StoredMemoryFile,
  agentMemoryDigest,
  mergeAgentMemoryText,
  planAgentMemoryReadBack,
} from "../agent-memory.ts";
import {
  type MemoryFile,
  keepVersion,
  lock,
  mergeNote,
  noDatabaseCheck,
  of,
  toEntry,
  toStored,
  withinLimits,
  write,
} from "./internal.ts";

/** A person's agent memory in one project: the files a session receives at launch, read, removed, and what a session wrote back when its agent ended. */
export interface AgentMemoryRepoShape {
  /** Every stored file, with contents: what a session receives at launch. */
  readonly forLaunch: (
    userId: string,
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<StoredMemoryFile>>;
  readonly list: (
    userId: string,
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<AgentMemoryEntry>>;
  readonly read: (
    userId: string,
    projectId: ProjectId,
    path: string,
  ) => Effect.Effect<{ readonly entry: AgentMemoryEntry; readonly file: MemoryFile } | null>;
  /** Remove one file; its last version is kept. Whether there was one. */
  readonly remove: (userId: string, projectId: ProjectId, path: string) => Effect.Effect<boolean>;
  /** Apply a session's memory, read back when its agent ended (`planAgentMemoryReadBack`). */
  readonly readBack: (input: {
    readonly userId: string;
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly delivered: Readonly<Record<string, string>>;
    readonly session: ReadonlyArray<MemoryFile>;
    readonly merge: MergeText;
    /** Absent: a replaced summary database is held only by the same bytes. */
    readonly holdsDatabase?: HoldsDatabase;
  }) => Effect.Effect<AgentMemoryReadBack>;
}

/** A person's agent memory in one project: the files a session receives at launch, read, removed, and what a session wrote back when its agent ended. */
export class AgentMemoryRepo extends Context.Service<AgentMemoryRepo, AgentMemoryRepoShape>()(
  "@mend/db/repos/agent-memory/AgentMemoryRepo",
) {
  static readonly make: Effect.Effect<AgentMemoryRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const forLaunch = Effect.fnUntraced(function* (userId: string, projectId: ProjectId) {
        const rows = yield* db
          .select()
          .from(agentMemoryFiles)
          .where(of(userId, projectId))
          .orderBy(asc(agentMemoryFiles.path))
          .pipe(Effect.orDie);
        return rows.map(toStored);
      });
      const list = Effect.fnUntraced(function* (userId: string, projectId: ProjectId) {
        const rows = yield* db
          .select()
          .from(agentMemoryFiles)
          .where(of(userId, projectId))
          .orderBy(desc(agentMemoryFiles.updatedAt), asc(agentMemoryFiles.path))
          .pipe(Effect.orDie);
        return rows.map(toEntry);
      });
      const read = Effect.fnUntraced(function* (
        userId: string,
        projectId: ProjectId,
        path: string,
      ) {
        const [row] = yield* db
          .select()
          .from(agentMemoryFiles)
          .where(and(of(userId, projectId), eq(agentMemoryFiles.path, path)))
          .limit(1)
          .pipe(Effect.orDie);
        return row === undefined
          ? null
          : {
              entry: toEntry(row),
              file: { path: row.path, encoding: row.encoding, contents: row.contents },
            };
      });
      const remove = Effect.fnUntraced(function* (
        userId: string,
        projectId: ProjectId,
        path: string,
      ) {
        return yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* lock(tx, userId, projectId);
              const [row] = yield* tx
                .select()
                .from(agentMemoryFiles)
                .where(and(of(userId, projectId), eq(agentMemoryFiles.path, path)))
                .pipe(Effect.orDie);
              if (row === undefined) return false;
              yield* keepVersion(tx, userId, projectId, toStored(row), null, noDatabaseCheck);
              yield* tx
                .delete(agentMemoryFiles)
                .where(and(of(userId, projectId), eq(agentMemoryFiles.path, path)))
                .pipe(Effect.orDie);
              return true;
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      });
      const readBack = Effect.fnUntraced(function* (input: {
        readonly userId: string;
        readonly projectId: ProjectId;
        readonly sessionId: string;
        readonly delivered: Readonly<Record<string, string>>;
        readonly session: ReadonlyArray<MemoryFile>;
        readonly merge: MergeText;
        readonly holdsDatabase?: HoldsDatabase;
      }) {
        const { userId, projectId, sessionId } = input;
        const holds = input.holdsDatabase ?? noDatabaseCheck;
        const kept = withinLimits(input.session);
        const keptPaths = new Set(kept.map((file) => file.path));
        const skipped = input.session.map((file) => file.path).filter((p) => !keptPaths.has(p));
        // A file read back but not storable is not "deleted in the session".
        const session = kept.map((file) => ({ ...file, digest: agentMemoryDigest(file) }));
        const delivered = Object.fromEntries(
          Object.entries(input.delivered).filter(([path]) => !skipped.includes(path)),
        );
        return yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* lock(tx, userId, projectId);
              const rows = yield* tx
                .select()
                .from(agentMemoryFiles)
                .where(of(userId, projectId))
                .pipe(Effect.orDie);
              const stored = new Map(rows.map((row) => [row.path, toStored(row)] as const));
              const steps = planAgentMemoryReadBack({ delivered, session, stored, sessionId });
              const saved: Array<string> = [];
              const merged: Array<string> = [];
              const deleted: Array<string> = [];
              for (const step of steps) {
                if (step.kind === "delete") {
                  yield* keepVersion(tx, userId, projectId, step.stored, null, holds);
                  yield* tx
                    .delete(agentMemoryFiles)
                    .where(and(of(userId, projectId), eq(agentMemoryFiles.path, step.stored.path)))
                    .pipe(Effect.orDie);
                  deleted.push(step.stored.path);
                  continue;
                }
                if (step.kind === "save") {
                  if (step.replacing !== null) {
                    yield* keepVersion(tx, userId, projectId, step.replacing, step.file, holds);
                  }
                  yield* write(tx, userId, projectId, step.file, sessionId);
                  saved.push(step.file.path);
                  continue;
                }
                const [base] =
                  step.base === null
                    ? []
                    : yield* tx
                        .select({ contents: agentMemoryVersions.contents })
                        .from(agentMemoryVersions)
                        .where(
                          and(
                            eq(agentMemoryVersions.userId, userId),
                            eq(agentMemoryVersions.projectId, projectId),
                            eq(agentMemoryVersions.path, step.file.path),
                            eq(agentMemoryVersions.digest, step.base),
                          ),
                        )
                        .pipe(Effect.orDie);
                // A file the session made itself, or whose delivered version is no longer kept, has
                // no shared version: both sides' lines, each shared one once.
                const outcome = yield* mergeAgentMemoryText({
                  path: step.file.path,
                  ours: step.stored.contents,
                  theirs: step.file.contents,
                  base: base?.contents ?? null,
                  note: mergeNote(`session ${sessionId.slice(0, 8)}`, yield* DateTime.nowAsDate),
                  merge: input.merge,
                });
                if (outcome.kind === "unmergeable") {
                  // As for a file that is not text: the session's, with the stored one kept.
                  yield* keepVersion(tx, userId, projectId, step.stored, step.file, holds);
                  yield* write(tx, userId, projectId, step.file, sessionId);
                  saved.push(step.file.path);
                  continue;
                }
                const current = {
                  path: step.file.path,
                  encoding: "utf8" as const,
                  contents: outcome.contents,
                };
                yield* keepVersion(tx, userId, projectId, step.stored, current, holds);
                if (outcome.lostTheirs.length > 0) {
                  // The merge does not hold every line the session wrote: its file is kept whole.
                  const sessionFile = {
                    ...step.file,
                    digest: agentMemoryDigest(step.file),
                    updatedBySession: sessionId,
                  };
                  yield* keepVersion(tx, userId, projectId, sessionFile, current, holds);
                }
                yield* write(tx, userId, projectId, current, sessionId);
                merged.push(step.file.path);
              }
              return { saved, merged, deleted, skipped };
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      });
      return AgentMemoryRepo.of({
        forLaunch,
        list,
        read,
        remove,
        readBack,
      });
    },
  );
  static readonly layer: Layer.Layer<AgentMemoryRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
