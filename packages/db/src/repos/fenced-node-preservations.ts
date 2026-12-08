import crypto from "node:crypto";

import type { OrganizationId, SessionId, WorktreeId } from "@mend/domain";
import { and, desc, eq, inArray } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { fencedNodePreservations, type FencedNodePreservationStatus } from "../schema/workbench.ts";

export interface FencedNodePreservationRow {
  readonly id: string;
  readonly organizationId: OrganizationId;
  readonly sessionId: SessionId;
  readonly worktreeId: WorktreeId;
  readonly ownerUserId: string;
  readonly nodeId: string;
  readonly nodeName: string | null;
  readonly fencedWorkspaceId: string;
  readonly fencedLaunchId: string | null;
  readonly fencedRunId: string | null;
  readonly fencedEpoch: number;
  readonly baseCaptureN: number | null;
  readonly baseCaptureId: string | null;
  readonly status: FencedNodePreservationStatus;
  readonly preservationId: string | null;
  readonly changedFileCount: number | null;
  readonly changedFiles: ReadonlyArray<string> | null;
  readonly byteSize: number | null;
  readonly summary: string | null;
  readonly baseCommitSha: string | null;
  readonly exportedBranch: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly resolvedAt: Date | null;
}

export interface CreatePendingFencedPreservationInput {
  readonly organizationId: OrganizationId;
  readonly sessionId: SessionId;
  readonly worktreeId: WorktreeId;
  readonly ownerUserId: string;
  readonly nodeId: string;
  readonly nodeName: string | null;
  readonly fencedWorkspaceId: string;
  readonly fencedLaunchId?: string | null;
  readonly fencedRunId: string | null;
  readonly fencedEpoch: number;
  readonly baseCaptureN: number | null;
  readonly baseCaptureId: string | null;
}

export interface MarkPreservedFencedInput {
  readonly preservationId: string;
  readonly changedFileCount: number | null;
  readonly changedFiles: ReadonlyArray<string> | null;
  readonly byteSize: number | null;
  readonly summary: string | null;
  readonly baseCommitSha: string | null;
}

const toRow = (row: typeof fencedNodePreservations.$inferSelect): FencedNodePreservationRow => ({
  id: row.id,
  organizationId: row.organizationId,
  sessionId: row.sessionId,
  worktreeId: row.worktreeId,
  ownerUserId: row.ownerUserId,
  nodeId: row.nodeId,
  nodeName: row.nodeName,
  fencedWorkspaceId: row.fencedWorkspaceId,
  fencedLaunchId: row.fencedLaunchId,
  fencedRunId: row.fencedRunId,
  fencedEpoch: row.fencedEpoch,
  baseCaptureN: row.baseCaptureN,
  baseCaptureId: row.baseCaptureId,
  status: row.status,
  preservationId: row.preservationId,
  changedFileCount: row.changedFileCount,
  changedFiles: row.changedFiles,
  byteSize: row.byteSize,
  summary: row.summary,
  baseCommitSha: row.baseCommitSha,
  exportedBranch: row.exportedBranch,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  resolvedAt: row.resolvedAt,
});

export interface FencedNodePreservationsRepoShape {
  readonly createPending: (
    input: CreatePendingFencedPreservationInput,
  ) => Effect.Effect<FencedNodePreservationRow>;
  readonly findById: (id: string) => Effect.Effect<FencedNodePreservationRow | null>;
  readonly listForSession: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<FencedNodePreservationRow>>;
  readonly listPendingForNode: (
    nodeId: string,
  ) => Effect.Effect<ReadonlyArray<FencedNodePreservationRow>>;
  readonly listAllPending: (
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<FencedNodePreservationRow>>;
  readonly markCleaned: (id: string) => Effect.Effect<FencedNodePreservationRow | null>;
  readonly markPreserved: (
    id: string,
    input: MarkPreservedFencedInput,
  ) => Effect.Effect<FencedNodePreservationRow | null>;
  readonly markExported: (
    id: string,
    branchName: string,
  ) => Effect.Effect<FencedNodePreservationRow | null>;
  readonly markDiscarded: (id: string) => Effect.Effect<FencedNodePreservationRow | null>;
  readonly markNodeRevoked: (
    nodeId: string,
  ) => Effect.Effect<ReadonlyArray<FencedNodePreservationRow>>;
}

const make: Effect.Effect<FencedNodePreservationsRepoShape, never, MendDB> = Effect.gen(
  function* () {
    const db = yield* MendDB;

    const createPending = Effect.fnUntraced(function* (
      input: CreatePendingFencedPreservationInput,
    ) {
      const now = yield* DateTime.nowAsDate;
      const id = `fnp_${crypto.randomUUID().replace(/-/g, "")}`;
      const [row] = yield* db
        .insert(fencedNodePreservations)
        .values({
          id,
          organizationId: input.organizationId,
          sessionId: input.sessionId,
          worktreeId: input.worktreeId,
          ownerUserId: input.ownerUserId,
          nodeId: input.nodeId,
          nodeName: input.nodeName,
          fencedWorkspaceId: input.fencedWorkspaceId,
          fencedLaunchId: input.fencedLaunchId ?? null,
          fencedRunId: input.fencedRunId,
          fencedEpoch: input.fencedEpoch,
          baseCaptureN: input.baseCaptureN,
          baseCaptureId: input.baseCaptureId,
          status: "pending_fence",
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) {
        return yield* Effect.die(new Error("fenced_node_preservations insert returned no row"));
      }
      return toRow(row);
    });

    const findById = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db
        .select()
        .from(fencedNodePreservations)
        .where(eq(fencedNodePreservations.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toRow(row);
    });

    const listForSession = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select()
        .from(fencedNodePreservations)
        .where(eq(fencedNodePreservations.sessionId, sessionId))
        .orderBy(desc(fencedNodePreservations.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toRow);
    });

    const listPendingForNode = Effect.fnUntraced(function* (nodeId: string) {
      const rows = yield* db
        .select()
        .from(fencedNodePreservations)
        .where(
          and(
            eq(fencedNodePreservations.nodeId, nodeId),
            eq(fencedNodePreservations.status, "pending_fence"),
          ),
        )
        .orderBy(desc(fencedNodePreservations.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toRow);
    });

    const listAllPending = Effect.fnUntraced(function* (limit = 50) {
      const rows = yield* db
        .select()
        .from(fencedNodePreservations)
        .where(eq(fencedNodePreservations.status, "pending_fence"))
        .orderBy(desc(fencedNodePreservations.createdAt))
        .limit(limit)
        .pipe(Effect.orDie);
      return rows.map(toRow);
    });

    const markCleaned = Effect.fnUntraced(function* (id: string) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .update(fencedNodePreservations)
        .set({ status: "cleaned", updatedAt: now, resolvedAt: now })
        .where(
          and(
            eq(fencedNodePreservations.id, id),
            eq(fencedNodePreservations.status, "pending_fence"),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      return row === undefined ? null : toRow(row);
    });

    const markPreserved = Effect.fnUntraced(function* (
      id: string,
      input: MarkPreservedFencedInput,
    ) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .update(fencedNodePreservations)
        .set({
          status: "preserved",
          preservationId: input.preservationId,
          changedFileCount: input.changedFileCount,
          changedFiles: input.changedFiles === null ? null : [...input.changedFiles],
          byteSize: input.byteSize,
          summary: input.summary,
          baseCommitSha: input.baseCommitSha,
          updatedAt: now,
        })
        .where(
          and(
            eq(fencedNodePreservations.id, id),
            eq(fencedNodePreservations.status, "pending_fence"),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      return row === undefined ? null : toRow(row);
    });

    const markExported = Effect.fnUntraced(function* (id: string, branchName: string) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .update(fencedNodePreservations)
        .set({
          status: "exported",
          exportedBranch: branchName,
          updatedAt: now,
          resolvedAt: now,
        })
        .where(
          and(eq(fencedNodePreservations.id, id), eq(fencedNodePreservations.status, "preserved")),
        )
        .returning()
        .pipe(Effect.orDie);
      return row === undefined ? null : toRow(row);
    });

    const markDiscarded = Effect.fnUntraced(function* (id: string) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .update(fencedNodePreservations)
        .set({ status: "discarded", updatedAt: now, resolvedAt: now })
        .where(
          and(
            eq(fencedNodePreservations.id, id),
            inArray(fencedNodePreservations.status, ["pending_fence", "preserved"]),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      return row === undefined ? null : toRow(row);
    });

    const markNodeRevoked = Effect.fnUntraced(function* (nodeId: string) {
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .update(fencedNodePreservations)
        .set({ status: "discarded", updatedAt: now, resolvedAt: now })
        .where(
          and(
            eq(fencedNodePreservations.nodeId, nodeId),
            inArray(fencedNodePreservations.status, ["pending_fence", "preserved"]),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      return rows.map(toRow);
    });

    return FencedNodePreservationsRepo.of({
      createPending,
      findById,
      listForSession,
      listPendingForNode,
      listAllPending,
      markCleaned,
      markPreserved,
      markExported,
      markDiscarded,
      markNodeRevoked,
    });
  },
);

/**
 * Persistence for fenced offline paired-node executors and their non-destructive preservation
 * recovery notices (ADR 0030 §5.C–§5.D, SLNT-1589).
 */
export class FencedNodePreservationsRepo extends Context.Service<
  FencedNodePreservationsRepo,
  FencedNodePreservationsRepoShape
>()("@mend/db/repos/FencedNodePreservationsRepo") {
  static readonly layerNoDeps: Layer.Layer<FencedNodePreservationsRepo, never, MendDB> =
    Layer.effect(FencedNodePreservationsRepo, make);
  static readonly layer = FencedNodePreservationsRepo.layerNoDeps;
}
