import type { ProjectId } from "@mend/domain";
import {
  AGENT_MEMORY_MAX_FILES,
  type AgentMemoryImportSource,
  piProfileFileBytes,
} from "@mend/domain/workbench";
import { and, eq } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentMemoryFiles, agentMemoryImportBases } from "../../schema/workbench.ts";
import {
  type AgentMemoryImportReport,
  type HoldsDatabase,
  type MergeDatabase,
  type MergeText,
  type StoredMemoryFile,
  agentMemoryDigest,
  mergeAgentMemoryText,
  planAgentMemoryImport,
} from "../agent-memory.ts";
import {
  type DigestedFile,
  type MemoryFile,
  type Mutable,
  keepVersion,
  lock,
  mergeNote,
  of,
  storable,
  toStored,
  withinLimits,
  write,
} from "./internal.ts";

/** Agent memory imported from a person's own machine: planned, merged with what is stored, and recorded as the next import's shared version. */
export interface AgentMemoryImportsRepoShape {
  /**
   * Files from the person's own machine (`planAgentMemoryImport`). With a `source`, what was
   * imported is recorded as the next import's shared version. A dry run plans, merges and
   * writes nothing.
   */
  readonly importFiles: (input: {
    readonly userId: string;
    readonly projectId: ProjectId;
    readonly files: ReadonlyArray<MemoryFile>;
    readonly source: Pick<AgentMemoryImportSource, "id" | "label"> | null;
    readonly dryRun: boolean;
    readonly merge: MergeText;
    readonly mergeDatabase: MergeDatabase;
    readonly holdsDatabase: HoldsDatabase;
  }) => Effect.Effect<AgentMemoryImportReport>;
}

/** Agent memory imported from a person's own machine: planned, merged with what is stored, and recorded as the next import's shared version. */
export class AgentMemoryImportsRepo extends Context.Service<
  AgentMemoryImportsRepo,
  AgentMemoryImportsRepoShape
>()("@mend/db/repos/agent-memory/AgentMemoryImportsRepo") {
  static readonly make: Effect.Effect<AgentMemoryImportsRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const importFiles = Effect.fnUntraced(function* (input: {
        readonly userId: string;
        readonly projectId: ProjectId;
        readonly files: ReadonlyArray<MemoryFile>;
        readonly source: Pick<AgentMemoryImportSource, "id" | "label"> | null;
        readonly dryRun: boolean;
        readonly merge: MergeText;
        readonly mergeDatabase: MergeDatabase;
        readonly holdsDatabase: HoldsDatabase;
      }) {
        const { userId, projectId, source, dryRun } = input;
        const holds = input.holdsDatabase;
        // The API refuses these (AgentMemoryImportInvalid); every file is planned against one
        // snapshot of the store, so a path named twice would be written twice.
        if (new Set(input.files.map((file) => file.path)).size !== input.files.length) {
          return yield* Effect.die(new Error("an agent memory import names a path twice"));
        }
        const kept = withinLimits(input.files);
        const keptPaths = new Set(kept.map((file) => file.path));
        const files = kept.map((file) => ({ ...file, digest: agentMemoryDigest(file) }));
        const note = mergeNote(source?.label ?? "an import", yield* DateTime.nowAsDate);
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
              const baseRows =
                source === null
                  ? []
                  : yield* tx
                      .select()
                      .from(agentMemoryImportBases)
                      .where(
                        and(
                          eq(agentMemoryImportBases.userId, userId),
                          eq(agentMemoryImportBases.projectId, projectId),
                          eq(agentMemoryImportBases.source, source.id),
                        ),
                      )
                      .pipe(Effect.orDie);
              const bases = new Map(
                baseRows.map((row) => [
                  row.path,
                  {
                    path: row.path,
                    digest: row.digest,
                    contents: row.encoding === "utf8" ? row.contents : null,
                  },
                ]),
              );
              const steps = planAgentMemoryImport({ files, stored, bases });
              const report: { readonly [K in keyof AgentMemoryImportReport]: Mutable<K> } = {
                added: [],
                unchanged: [],
                updated: [],
                merged: [],
                keptStored: [],
                removedInMend: [],
                conflicting: [],
                skipped: input.files.map((file) => file.path).filter((p) => !keptPaths.has(p)),
              };
              /** Writes, skipped on a dry run. */
              const apply = <A>(effect: Effect.Effect<A>) => (dryRun ? Effect.void : effect);
              /** This file is now what the store holds from this machine: the next import's base. */
              const recordBase = (file: DigestedFile) =>
                source === null || bases.get(file.path)?.digest === file.digest
                  ? Effect.void
                  : apply(
                      Effect.flatMap(DateTime.nowAsDate, (importedAt) =>
                        tx
                          .insert(agentMemoryImportBases)
                          .values({
                            userId,
                            projectId,
                            source: source.id,
                            path: file.path,
                            digest: file.digest,
                            encoding: file.encoding,
                            contents: file.encoding === "utf8" ? file.contents : null,
                          })
                          .onConflictDoUpdate({
                            target: [
                              agentMemoryImportBases.userId,
                              agentMemoryImportBases.projectId,
                              agentMemoryImportBases.source,
                              agentMemoryImportBases.path,
                            ],
                            set: {
                              digest: file.digest,
                              encoding: file.encoding,
                              contents: file.encoding === "utf8" ? file.contents : null,
                              importedAt,
                            },
                          })
                          .pipe(Effect.orDie),
                      ),
                    );
              /** This machine's file, kept as a version beside `current`. */
              const keepIncoming = (file: DigestedFile, current: MemoryFile) =>
                apply(
                  keepVersion(
                    tx,
                    userId,
                    projectId,
                    { ...file, updatedBySession: null },
                    current,
                    holds,
                  ),
                );
              /** Mend's stays; this machine's is kept as a version, and its base is not moved. */
              const conflict = (step: { file: DigestedFile; stored: StoredMemoryFile }) =>
                Effect.gen(function* () {
                  yield* keepIncoming(step.file, step.stored);
                  report.conflicting.push(step.file.path);
                });
              /** Both sides' contents become `merged`; each is kept as a version beside it. */
              const replaceMerged = (
                step: { file: DigestedFile; stored: StoredMemoryFile },
                merged: MemoryFile,
              ) =>
                Effect.gen(function* () {
                  yield* apply(keepVersion(tx, userId, projectId, step.stored, merged, holds));
                  yield* keepIncoming(step.file, merged);
                  yield* apply(write(tx, userId, projectId, merged, null));
                });
              let count = stored.size;
              for (const step of steps) {
                const { file } = step;
                switch (step.kind) {
                  case "add": {
                    if (count >= AGENT_MEMORY_MAX_FILES) {
                      report.skipped.push(file.path);
                      break;
                    }
                    count += 1;
                    yield* apply(write(tx, userId, projectId, file, null));
                    yield* recordBase(file);
                    report.added.push(file.path);
                    break;
                  }
                  case "unchanged": {
                    yield* recordBase(file);
                    report.unchanged.push(file.path);
                    break;
                  }
                  case "update": {
                    yield* apply(keepVersion(tx, userId, projectId, step.replacing, file, holds));
                    yield* apply(write(tx, userId, projectId, file, null));
                    yield* recordBase(file);
                    report.updated.push(file.path);
                    break;
                  }
                  case "keepStored": {
                    report.keptStored.push(file.path);
                    break;
                  }
                  case "removedInMend": {
                    report.removedInMend.push(file.path);
                    break;
                  }
                  case "merge": {
                    const outcome = yield* mergeAgentMemoryText({
                      path: file.path,
                      ours: step.stored.contents,
                      theirs: file.contents,
                      base: step.base,
                      note,
                      merge: input.merge,
                    });
                    const merged =
                      outcome.kind === "merged"
                        ? { path: file.path, encoding: "utf8" as const, contents: outcome.contents }
                        : null;
                    if (outcome.kind === "unmergeable" || merged === null || !storable(merged)) {
                      yield* conflict(step);
                      break;
                    }
                    if (merged.contents !== step.stored.contents)
                      yield* replaceMerged(step, merged);
                    else if (outcome.lostTheirs.length > 0) yield* keepIncoming(file, step.stored);
                    // A merge that does not hold every line this machine sent keeps its file as a
                    // version and does not move the base: the next import merges and says so again.
                    if (outcome.lostTheirs.length === 0) yield* recordBase(file);
                    report.merged.push({
                      path: file.path,
                      against:
                        step.base === null || step.base === ""
                          ? "no-shared-version"
                          : "last-import",
                      missingLines: outcome.lostTheirs.length,
                      storeMissingLines: outcome.lostOurs.length,
                    });
                    break;
                  }
                  case "mergeDatabase": {
                    const bytes = yield* input.mergeDatabase({
                      ours: piProfileFileBytes(step.stored) ?? new Uint8Array(),
                      theirs: piProfileFileBytes(file) ?? new Uint8Array(),
                    });
                    const merged =
                      bytes === null
                        ? null
                        : {
                            path: file.path,
                            encoding: "base64" as const,
                            contents: Buffer.from(bytes).toString("base64"),
                          };
                    if (merged === null || !storable(merged)) {
                      yield* conflict(step);
                      break;
                    }
                    yield* replaceMerged(step, merged);
                    yield* recordBase(file);
                    report.merged.push({
                      path: file.path,
                      against: "summaries",
                      missingLines: 0,
                      storeMissingLines: 0,
                    });
                    break;
                  }
                  case "conflict": {
                    yield* conflict(step);
                    break;
                  }
                }
              }
              return report;
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      });
      return AgentMemoryImportsRepo.of({
        importFiles,
      });
    },
  );
  static readonly layer: Layer.Layer<AgentMemoryImportsRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
