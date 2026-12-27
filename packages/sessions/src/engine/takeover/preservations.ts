import type { FencedPreservationRefusalReason } from "@mend/api-contracts";
import {
  CaptureChainsRepo,
  CaptureRetentionRepo,
  EventPublisher,
  FencedNodePreservationsRepo,
  type FencedNodePreservationRow,
  InstanceRolesRepo,
  SessionChannelTokensRepo,
  SessionNotFoundError,
  SessionsRepo,
  StoreRefsRepo,
  ProjectRepositories,
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import { sessionRootOf } from "@mend/domain/workbench";
import { SealantNodes } from "@mend/sealant";
import {
  AgentBridge,
  BlobStore,
  decodeManifest,
  GitOpsRunner,
  gitRemoteEnvironment,
  MendKeys,
  preparedRemoteEnvironment,
  SourcePolicy,
} from "@mend/store";
import { Cause, Context, Duration, Effect, Layer, Result, Schedule, Scope } from "effect";

import { ensureCaptureCache } from "../../worktree-reads.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  applyAndPushRecoveryBranch,
  sanitizeRecoveryBranchName,
  verifyTailDiffAgainstCapture,
} from "./branch-export.ts";
import { FencedPreservationRefusedError } from "./errors.ts";

export interface SessionPreservationsSnapshot {
  readonly preservations: ReadonlyArray<FencedNodePreservationRow>;
  readonly lastSavedCaptureN: number | null;
  readonly lastSavedAt: Date | null;
}

export interface ExportFencedPreservationInput {
  readonly sessionId: SessionId;
  readonly preservationRecordId: string;
  readonly actorUserId: string;
  readonly branchName?: string;
}

export interface ExportFencedPreservationResult {
  readonly preservation: FencedNodePreservationRow;
  readonly branchName: string;
  readonly commitSha: string;
  readonly pushed: boolean;
  readonly message: string;
}

export interface DiscardFencedPreservationInput {
  readonly sessionId: SessionId;
  readonly preservationRecordId: string;
  readonly actorUserId: string;
}

export interface DiscardFencedPreservationResult {
  readonly preservation: FencedNodePreservationRow;
  readonly nodeCleaned: boolean;
  readonly message: string;
}

export interface FencedPreservationsShape {
  readonly listForSession: (
    sessionId: SessionId,
    actorUserId: string,
  ) => Effect.Effect<SessionPreservationsSnapshot, SessionNotFoundError>;
  readonly deliverPendingForNode: (nodeId: string) => Effect.Effect<number>;
  readonly sweepAllPending: () => Effect.Effect<number>;
  readonly exportAsBranch: (
    input: ExportFencedPreservationInput,
  ) => Effect.Effect<
    ExportFencedPreservationResult,
    SessionNotFoundError | FencedPreservationRefusedError
  >;
  readonly discard: (
    input: DiscardFencedPreservationInput,
  ) => Effect.Effect<
    DiscardFencedPreservationResult,
    SessionNotFoundError | FencedPreservationRefusedError
  >;
}

const refuse = (
  sessionId: SessionId,
  reason: FencedPreservationRefusalReason,
  message: string,
): Effect.Effect<never, FencedPreservationRefusedError> =>
  Effect.fail(new FencedPreservationRefusedError({ sessionId, reason, message }));

const summarizeFiles = (files: ReadonlyArray<string>, totalCount = files.length): string => {
  const count = Math.max(totalCount, files.length);
  if (count === 0) return "Unsaved edits";
  if (count === 1 && files[0] !== undefined) return `1 file changed (${files[0]})`;
  if (files.length === 0) return `${count} files changed`;
  const preview = files.slice(0, 3).join(", ");
  return count <= 3 && files.length === count
    ? `${count} files changed (${preview})`
    : `${count} files changed (${preview}, and ${count - Math.min(files.length, 3)} more)`;
};

const launchIdFor = (row: FencedNodePreservationRow): string => row.fencedLaunchId ?? row.sessionId;

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = error.message;
    if (typeof msg === "string" && msg.trim().length > 0) return msg;
  }
  return String(error);
};

const SWEEP_INTERVAL = Duration.seconds(10);
const VERIFY_CAPTURE_REASON = "offline-takeover:verify-capture";

type FencedPreservationsDeps =
  | SessionPrincipals
  | SessionsRepo
  | ProjectRepositories
  | InstanceRolesRepo
  | FencedNodePreservationsRepo
  | SessionChannelTokensRepo
  | CaptureRetentionRepo
  | StoreRefsRepo
  | BlobStore
  | GitOpsRunner
  | SourcePolicy
  | MendKeys
  | AgentBridge
  | SealantNodes
  | EventPublisher;

type FencedPreservationsSweepLayerDeps =
  | Exclude<FencedPreservationsDeps, SessionPrincipals>
  | Layer.Services<typeof SessionPrincipals.layer>;

/**
 * Wake-up fence-notice delivery and non-destructive preservation recovery (ADR 0030 §5.D, SLNT-1589).
 *
 * Delivers pending `fence-notice` RPCs to reconnecting paired PCs (both on reconnect hook and on a
 * 10-second background sweep), verifies dirty diffs against capture `N` so already-saved edits clean
 * up silently without false positives, and serves owner-only **Export as branch** (using server-side
 * Git credentials only) and **Discard**.
 */
export class FencedPreservations extends Context.Service<
  FencedPreservations,
  FencedPreservationsShape
>()("@mend/sessions/engine/takeover/FencedPreservations") {
  static readonly make: Effect.Effect<FencedPreservationsShape, never, FencedPreservationsDeps> =
    Effect.gen(function* () {
      const { capture } = yield* SessionPrincipals;
      const sessions = yield* SessionsRepo;
      const projectRepositories = yield* ProjectRepositories;
      const instanceRoles = yield* InstanceRolesRepo;
      const fencedRepo = yield* FencedNodePreservationsRepo;
      const sessionChannelTokens = yield* SessionChannelTokensRepo;
      const captureRetention = yield* CaptureRetentionRepo;
      const storeRefs = yield* StoreRefsRepo;
      const blobs = yield* BlobStore;
      const runner = yield* GitOpsRunner;
      const sourcePolicy = yield* SourcePolicy;
      const mendKeys = yield* MendKeys;
      const agentBridge = yield* AgentBridge;
      const sealantNodes = yield* SealantNodes;
      const eventPublisher = yield* EventPublisher;

      const deliveringIds = new Set<string>();

      const notifySession = (sessionId: SessionId) =>
        Effect.gen(function* () {
          const session = yield* sessions
            .byId(sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session === null) return;
          yield* eventPublisher.publish({
            type: "session",
            sessionId: session.id,
            projectId: session.projectId,
          });
        }).pipe(Effect.ignore({ log: "Debug", message: "fenced preservations: notify failed" }));

      const baseCommitFromCapture = (baseCaptureId: string | null) =>
        Effect.gen(function* () {
          if (capture === null || baseCaptureId === null) return undefined;
          const capRow = yield* capture.chains.captureById(baseCaptureId);
          if (capRow === null) return undefined;
          const raw = yield* blobs.get(capRow.manifestKey).pipe(Effect.result);
          if (Result.isFailure(raw)) return undefined;
          const decoded = yield* decodeManifest(capRow.manifestKey, raw.success).pipe(
            Effect.result,
          );
          if (Result.isFailure(decoded)) return undefined;
          const git = decoded.success.sections.git;
          const head = git.head.startsWith("refs/") ? git.refs[git.head] : git.head;
          return typeof head === "string" && /^[0-9a-f]{40}$/i.test(head) ? head : undefined;
        });

      const checkTailDeltaAgainstCaptureN = (
        row: FencedNodePreservationRow,
        preservationId: string,
        reportedFiles: ReadonlyArray<string>,
        reportedBaseCommitSha: string | undefined,
        reportedByteSize: number | undefined,
      ) =>
        Effect.gen(function* () {
          // Inconclusive PC inspection (e.g. NO_REPO: no base commit, no patch, no files): preserve
          // conservatively so the stopped container layer is never auto-deleted.
          if (
            reportedBaseCommitSha === undefined &&
            reportedFiles.length === 0 &&
            (reportedByteSize ?? 0) === 0
          ) {
            return { hasRealTailDelta: true, totalTailFileCount: 0, tailFiles: [] };
          }
          if (capture === null || row.baseCaptureId === null) {
            return {
              hasRealTailDelta: true,
              totalTailFileCount: reportedFiles.length,
              tailFiles: reportedFiles,
            };
          }
          const session = yield* sessions
            .byId(row.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session === null) {
            return {
              hasRealTailDelta: true,
              totalTailFileCount: reportedFiles.length,
              tailFiles: reportedFiles,
            };
          }
          const exportedRes = yield* sealantNodes
            .exportPreservation(row.ownerUserId, row.nodeId, preservationId)
            .pipe(Effect.result);
          if (
            Result.isFailure(exportedRes) ||
            !exportedRes.success.online ||
            !exportedRes.success.found ||
            exportedRes.success.data === undefined
          ) {
            return {
              hasRealTailDelta: true,
              totalTailFileCount: reportedFiles.length,
              tailFiles: reportedFiles,
            };
          }
          const cacheRes = yield* ensureCaptureCache(session.projectId, row.worktreeId, {
            captureId: row.baseCaptureId,
          }).pipe(
            Effect.provideService(CaptureChainsRepo, capture.chains),
            Effect.provideService(CaptureRetentionRepo, captureRetention),
            Effect.provideService(BlobStore, blobs),
            Effect.provideService(GitOpsRunner, runner),
            Effect.provideService(StoreRefsRepo, storeRefs),
            Effect.result,
          );
          if (Result.isFailure(cacheRes)) {
            return {
              hasRealTailDelta: true,
              totalTailFileCount: reportedFiles.length,
              tailFiles: reportedFiles,
            };
          }

          const patchBytes = Buffer.from(exportedRes.success.data, "base64");
          return yield* Effect.tryPromise({
            try: () =>
              verifyTailDiffAgainstCapture({
                cacheRepoPath: cacheRes.success.cache.path,
                captureWorktreeTree: cacheRes.success.worktreeTree,
                baseCommitSha: reportedBaseCommitSha ?? null,
                patchBytes,
                changedFiles: reportedFiles,
              }),
            catch: (cause) => cause,
          }).pipe(
            Effect.catch(() =>
              Effect.succeed({
                hasRealTailDelta: true,
                totalTailFileCount: reportedFiles.length,
                tailFiles: reportedFiles,
              }),
            ),
          );
        });

      const deliverOne = (row: FencedNodePreservationRow): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (deliveringIds.has(row.id)) return false;
          deliveringIds.add(row.id);
          return yield* Effect.gen(function* () {
            const baseCommitSha = yield* baseCommitFromCapture(row.baseCaptureId);
            const sent = yield* sealantNodes
              .sendFenceNotice(row.ownerUserId, row.nodeId, {
                workspaceId: row.fencedWorkspaceId,
                ...(row.fencedRunId === null ? {} : { runId: row.fencedRunId }),
                worktreeId: row.worktreeId,
                fencedEpoch: row.fencedEpoch,
                ...(row.baseCaptureN === null ? {} : { baseCaptureN: row.baseCaptureN }),
                ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
                reason: row.baseCaptureId !== null ? VERIFY_CAPTURE_REASON : "offline-takeover",
              })
              .pipe(Effect.result);

            if (Result.isFailure(sent)) {
              if (sent.failure.status === 404) {
                // Node was revoked or removed; discard stale pending fence record cleanly.
                yield* fencedRepo.markDiscarded(row.id);
                yield* sessionChannelTokens.revokeLaunch(launchIdFor(row));
                yield* notifySession(row.sessionId);
                return true;
              }
              yield* Effect.logWarning(
                "fenced preservations: sendFenceNotice failed; will retry",
              ).pipe(
                Effect.annotateLogs({
                  preservationRecordId: row.id,
                  nodeId: row.nodeId,
                  workspaceId: row.fencedWorkspaceId,
                  status: sent.failure.status,
                  message: sent.failure.message,
                }),
              );
              return false;
            }

            const ack = sent.success;
            if (!ack.online || ack.outcome === "offline") {
              return false;
            }

            // Node received fence-notice and stopped its stale container: revoke old launch token now.
            yield* sessionChannelTokens.revokeLaunch(launchIdFor(row));

            if (
              ack.outcome === "cleaned" ||
              ack.outcome === "not-found" ||
              !ack.hasUnsavedChanges ||
              ack.preservationId === undefined
            ) {
              yield* fencedRepo.markCleaned(row.id);
              yield* notifySession(row.sessionId);
              return true;
            }

            // Verify whether the PC's complete Git tree actually differs from capture N (catching
            // both revert-to-HEAD edits and avoiding false positives when edits were already saved).
            const reportedFiles = ack.changedFiles ?? [];
            const verified = yield* checkTailDeltaAgainstCaptureN(
              row,
              ack.preservationId,
              reportedFiles,
              ack.baseCommitSha ?? baseCommitSha,
              ack.byteSize,
            );
            if (!verified.hasRealTailDelta) {
              yield* sealantNodes
                .discardPreservation(row.ownerUserId, row.nodeId, ack.preservationId)
                .pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "fenced preservations: auto-discard of clean capture snapshot failed",
                  }),
                );
              yield* fencedRepo.markCleaned(row.id);
              yield* notifySession(row.sessionId);
              return true;
            }

            const tailFiles = verified.tailFiles;
            const totalTailCount =
              verified.totalTailFileCount > 0
                ? verified.totalTailFileCount
                : (ack.changedFileCount ?? null);
            yield* fencedRepo.markPreserved(row.id, {
              preservationId: ack.preservationId,
              changedFileCount: totalTailCount,
              changedFiles: tailFiles.length > 0 ? tailFiles : (ack.changedFiles ?? null),
              byteSize: ack.byteSize ?? null,
              summary:
                tailFiles.length > 0 || verified.totalTailFileCount > 0
                  ? summarizeFiles(tailFiles, verified.totalTailFileCount)
                  : (ack.summary ?? null),
              baseCommitSha: ack.baseCommitSha ?? baseCommitSha ?? null,
            });
            yield* notifySession(row.sessionId);
            return true;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                deliveringIds.delete(row.id);
              }),
            ),
          );
        });

      const deliverPendingForNode = Effect.fn("FencedPreservations.deliverPending")(function* (
        nodeId: string,
      ) {
        const pending = yield* fencedRepo.listPendingForNode(nodeId);
        let delivered = 0;
        for (const row of pending) {
          if (yield* deliverOne(row)) delivered += 1;
        }
        return delivered;
      });

      const sweepAllPending = Effect.fn("FencedPreservations.sweepPending")(function* () {
        const pending = yield* fencedRepo.listAllPending(50);
        let delivered = 0;
        for (const row of pending) {
          if (yield* deliverOne(row)) delivered += 1;
        }
        return delivered;
      });

      const listForSession = Effect.fnUntraced(function* (
        sessionId: SessionId,
        actorUserId: string,
      ) {
        const session = yield* sessions.byId(sessionId);
        const head = capture === null ? null : yield* capture.chains.headOf(sessionRootOf(session));
        const lastSavedCaptureN = head?.head?.n ?? null;
        const lastSavedAt = head?.head?.createdAt ?? session.captureRegisteredAt ?? null;
        if (session.ownerUserId === null || session.ownerUserId !== actorUserId) {
          return { preservations: [], lastSavedCaptureN, lastSavedAt };
        }
        const rows = yield* fencedRepo.listForSession(session.id);
        return { preservations: rows, lastSavedCaptureN, lastSavedAt };
      });

      const exportAsBranch = Effect.fn("FencedPreservations.exportAsBranch")(function* (
        input: ExportFencedPreservationInput,
      ) {
        const session = yield* sessions.byId(input.sessionId);
        const row = yield* fencedRepo.findById(input.preservationRecordId);
        if (row === null || row.sessionId !== session.id) {
          return yield* refuse(
            session.id,
            "snapshot-missing",
            "Could not find that preserved edits record for this session.",
          );
        }
        if (row.ownerUserId !== input.actorUserId) {
          return yield* refuse(
            session.id,
            "not-owner",
            "Only the session owner can export preserved edits from their paired computer.",
          );
        }
        if (row.status !== "preserved" || row.preservationId === null) {
          return yield* refuse(
            session.id,
            "not-preserved",
            "Those preserved edits have already been exported or discarded.",
          );
        }
        const branchCheck = sanitizeRecoveryBranchName(input.branchName, row.id);
        if (!branchCheck.ok) {
          return yield* refuse(session.id, "invalid-branch", branchCheck.error);
        }

        const nodeLabel = row.nodeName ?? row.nodeId;
        const exportedRes = yield* sealantNodes
          .exportPreservation(row.ownerUserId, row.nodeId, row.preservationId)
          .pipe(Effect.result);
        if (Result.isFailure(exportedRes)) {
          const msg = exportedRes.failure.message;
          if (exportedRes.failure.status === 400 && /size|large/i.test(msg)) {
            return yield* refuse(
              session.id,
              "payload-too-large",
              "The preserved edits are too large to export over the node connection.",
            );
          }
          return yield* refuse(
            session.id,
            "export-failed",
            `Could not fetch preserved edits from ${nodeLabel}: ${msg}`,
          );
        }
        const exported = exportedRes.success;
        // Reviewer note #1: check `online` BEFORE `found` so offline PC is always retryable!
        if (!exported.online) {
          return yield* refuse(
            session.id,
            "node-offline",
            `${nodeLabel} is offline. Bring it online to export those edits as a branch.`,
          );
        }
        if (!exported.found || exported.data === undefined) {
          return yield* refuse(
            session.id,
            "snapshot-missing",
            `Those unsaved edits are no longer on ${nodeLabel}.`,
          );
        }

        if (capture === null) {
          return yield* refuse(
            session.id,
            "export-failed",
            "Capture mode is required to export preserved edits as a branch.",
          );
        }
        const repository = yield* projectRepositories
          .firstOf(session.projectId)
          .pipe(
            Effect.catchTag("ProjectNotFoundError", () =>
              refuse(session.id, "export-failed", "The session's project could not be found."),
            ),
          );
        const cacheRes = yield* ensureCaptureCache(
          session.projectId,
          row.worktreeId,
          row.baseCaptureId === null ? undefined : { captureId: row.baseCaptureId },
        ).pipe(
          Effect.provideService(CaptureChainsRepo, capture.chains),
          Effect.provideService(CaptureRetentionRepo, captureRetention),
          Effect.provideService(BlobStore, blobs),
          Effect.provideService(GitOpsRunner, runner),
          Effect.provideService(StoreRefsRepo, storeRefs),
          Effect.result,
        );
        if (Result.isFailure(cacheRes)) {
          return yield* refuse(
            session.id,
            "export-failed",
            `Could not prepare the repository cache for export: ${errorMessageOf(cacheRes.failure)}`,
          );
        }

        const remoteUrl = repository.originUrl;
        const patchBytes = Buffer.from(exported.data, "base64");
        const commitMessage =
          row.baseCaptureN === null
            ? `Recover unsaved edits from ${nodeLabel}`
            : `Recover unsaved edits from ${nodeLabel} (before takeover at capture ${row.baseCaptureN})`;

        const applied = yield* Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const prepared =
              remoteUrl !== null && remoteUrl.trim().length > 0
                ? yield* preparedRemoteEnvironment({
                    policy: sourcePolicy,
                    source: remoteUrl,
                    actor: { isOperator: yield* instanceRoles.isOperator(row.ownerUserId) },
                    mode: repository.gitAuthMode,
                    userId: row.ownerUserId,
                  }).pipe(
                    Effect.provideService(MendKeys, mendKeys),
                    Effect.provideService(AgentBridge, agentBridge),
                  )
                : undefined;

            const prepareRemoteEnv =
              prepared !== undefined && remoteUrl !== null && remoteUrl.trim().length > 0
                ? (workDir: string) =>
                    Effect.runPromise(
                      gitRemoteEnvironment(prepared, {
                        direction: "push",
                        remote: remoteUrl,
                        repositoryPath: workDir,
                        env: {},
                      }).pipe(Effect.provideService(Scope.Scope, scope)),
                    )
                : undefined;

            return yield* Effect.tryPromise({
              try: () =>
                applyAndPushRecoveryBranch({
                  cacheRepoPath: cacheRes.success.cache.path,
                  localStorePath: repository.storePath,
                  remoteUrl,
                  ...(prepareRemoteEnv === undefined ? {} : { prepareRemoteEnv }),
                  baseCommitSha: exported.baseCommitSha ?? row.baseCommitSha ?? null,
                  branchName: branchCheck.branchName,
                  patchBytes,
                  allowEmptyPatch: patchBytes.byteLength === 0 && (row.changedFileCount ?? 0) > 0,
                  commitMessage,
                }),
              catch: (cause) =>
                new FencedPreservationRefusedError({
                  sessionId: session.id,
                  reason: "export-failed",
                  message: `Could not export preserved edits to branch ${branchCheck.branchName}: ${errorMessageOf(cause)}`,
                }),
            });
          }),
        );

        const updated = (yield* fencedRepo.markExported(row.id, applied.branchName)) ?? row;
        // Clean up the PC snapshot best-effort only AFTER the recovery branch succeeded.
        yield* sealantNodes
          .discardPreservation(row.ownerUserId, row.nodeId, row.preservationId)
          .pipe(
            Effect.ignore({
              log: "Warn",
              message:
                "fenced preservations: post-export discard on node failed; will age out by TTL",
            }),
          );
        yield* notifySession(session.id);

        return {
          preservation: updated,
          branchName: applied.branchName,
          commitSha: applied.commitSha,
          pushed: applied.pushed,
          message: applied.pushed
            ? `Exported unsaved edits to branch ${applied.branchName}.`
            : `Saved unsaved edits on local branch ${applied.branchName}.`,
        };
      });

      const discard = Effect.fn("FencedPreservations.discard")(function* (
        input: DiscardFencedPreservationInput,
      ) {
        const session = yield* sessions.byId(input.sessionId);
        const row = yield* fencedRepo.findById(input.preservationRecordId);
        if (row === null || row.sessionId !== session.id) {
          return yield* refuse(
            session.id,
            "snapshot-missing",
            "Could not find that preserved edits record for this session.",
          );
        }
        if (row.ownerUserId !== input.actorUserId) {
          return yield* refuse(
            session.id,
            "not-owner",
            "Only the session owner can discard preserved edits from their paired computer.",
          );
        }
        if (row.status !== "preserved" && row.status !== "pending_fence") {
          return yield* refuse(
            session.id,
            "not-preserved",
            "Those preserved edits have already been resolved.",
          );
        }

        let nodeCleaned = false;
        if (row.preservationId !== null) {
          const res = yield* sealantNodes
            .discardPreservation(row.ownerUserId, row.nodeId, row.preservationId)
            .pipe(Effect.result);
          if (Result.isSuccess(res) && res.success.online) {
            nodeCleaned = true;
          }
        }

        const updated = (yield* fencedRepo.markDiscarded(row.id)) ?? row;
        if (row.status === "pending_fence") {
          yield* sessionChannelTokens.revokeLaunch(launchIdFor(row)).pipe(
            Effect.ignoreCause({
              log: "Warn",
              message: "fenced preservations: revoking launch token on discard failed; skipped",
            }),
          );
        }
        yield* notifySession(session.id);
        const nodeLabel = row.nodeName ?? row.nodeId;
        return {
          preservation: updated,
          nodeCleaned,
          message: nodeCleaned
            ? `Discarded unsaved edits from ${nodeLabel}.`
            : `Dismissed recovery notice for ${nodeLabel}. Any leftover files on that computer will clean up automatically.`,
        };
      });

      return FencedPreservations.of({
        listForSession,
        deliverPendingForNode,
        sweepAllPending,
        exportAsBranch,
        discard,
      });
    });

  static readonly layerNoDeps: Layer.Layer<FencedPreservations, never, FencedPreservationsDeps> =
    Layer.effect(this, this.make);

  /**
   * Builds `FencedPreservations` and forks its 10-second background sweep in the layer scope so
   * pending fence notices are delivered promptly whenever a paired PC reconnects.
   */
  static readonly layerWithSweep: Layer.Layer<
    FencedPreservations,
    never,
    FencedPreservationsSweepLayerDeps
  > = memoizedLayer(() =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const svc = yield* FencedPreservations.make;
        yield* svc.sweepAllPending().pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("fenced preservations: background sweep failed").pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
          ),
          Effect.ignoreCause,
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.tapCause((cause) =>
            Effect.logError("fenced preservations: background sweep loop exited unexpectedly").pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
          ),
          Effect.forkScoped,
        );
        return svc;
      }),
    ).pipe(Layer.provide(SessionPrincipals.layer)),
  );
}
