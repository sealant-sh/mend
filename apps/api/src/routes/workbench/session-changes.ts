import {
  PathsOutsideGit,
  ReviewDiffFileView,
  ReviewDiffHunkView,
  StoreFailure,
  NotFound,
  OpenReviewResult,
  LastReview,
  ReviewRangeRefused,
  MendApi,
  CurrentUser,
  ReviewDiffView,
  ReviewRepository,
  ChangeDiff,
  ChangedFileView,
  ChangeStats,
  ReviewReplyRefused,
} from "@mend/api-contracts";
import {
  CheckpointsRepo,
  FollowUpsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  ProjectRepositories,
  ProjectsRepo,
  ReviewSlicesRepo,
  ReviewCommentsRepo,
  CaptureSummariesRepo,
  ChangeToursRepo,
  ChangePassesRepo,
} from "@mend/db";
import type { ProjectId, WorktreeId, ChangeId, ReviewSliceId } from "@mend/domain";
import {
  type Checkpoint,
  type ReviewSlice,
  DiffDigest,
  reviewTargetExists,
  type ReviewComment,
  ReviewCommentAnchor,
  reviewTargetFile,
  checkpointAt,
  setOrdinalOf,
} from "@mend/domain/workbench";
import { JobRunner, queueReviewPass } from "@mend/jobs";
import { WorktreeReads, ChangeActions, CaptureRuntime, type ReadStamp } from "@mend/sessions";
import { ChangeSummary, pathsBeyondGitWords, type DiffFileFact, worktreePathOf } from "@mend/store";
import { Schema, Effect, Context, Duration, Option, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import {
  embedRuns,
  narrowChange,
  narrowCheckpoint,
  narrowComment,
  narrowTour,
} from "../../embed-narrow.ts";
import { CurrentEmbed } from "../../embed-scope.ts";
import {
  leadChange,
  reviewAcross,
  reviewedRepositories,
  worktreeStandsAt,
} from "../review-across.ts";
import { parseReviewDiff, digestReviewPatch } from "../review-diff.ts";
import { reviewThreads } from "../review-threads.ts";
import { observationOf, readFailure } from "./shared.ts";

const decodeChangeSummaryJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ChangeSummary));

/**
 * The worktree paths the change view cannot show because git cannot reach them (sealantd
 * carries them in the workspace class): null when there are none, or Mend cannot tell.
 */
const outsideGitOf = (
  reads: WorktreeReads["Service"],
  projectId: ProjectId,
  worktreeId: WorktreeId,
) =>
  reads.pathsBeyondGit(projectId, worktreeId).pipe(
    Effect.map((found) => {
      const label = found === null ? null : pathsBeyondGitWords(found.value);
      return found === null || label === null
        ? null
        : new PathsOutsideGit({
            count: found.value.count,
            paths: found.value.paths,
            captureN: found.stamp.captureN,
            label,
          });
    }),
  );

const reviewDiffViews = (patch: string, facts: ReadonlyArray<DiffFileFact>) =>
  parseReviewDiff(patch, facts).map(
    (file) =>
      new ReviewDiffFileView({
        ...file,
        hunks: file.hunks.map((hunk) => new ReviewDiffHunkView(hunk)),
      }),
  );

const toFailure = (error: { readonly stderr: string }) =>
  new StoreFailure({ message: error.stderr });

/**
 * How long a request that takes a checkpoint (a flush of the executor, then the snapshot derived
 * from the registered head) may run before it answers that it did not finish. Every wait inside
 * is bounded on its own; this bounds the whole request, its locks included, so none hangs for
 * minutes. A reference so a test can shorten it.
 */
export const CheckpointRequestLimit: Context.Reference<Duration.Duration> =
  Context.Reference<Duration.Duration>(
    "@mend/api-server/routes/workbench/session-changes/CheckpointRequestLimit",
    {
      defaultValue: () => Duration.seconds(90),
    },
  );

/**
 * A request that takes a checkpoint, refused honestly once `CheckpointRequestLimit` passes. What
 * it held is let go as it is interrupted: a transaction rolls back and its lock goes with it.
 */
export const withinCheckpointLimit =
  (what: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | StoreFailure, R> =>
    Effect.gen(function* () {
      const limit = yield* CheckpointRequestLimit;
      return yield* self.pipe(
        Effect.timeoutOrElse({
          duration: limit,
          orElse: () =>
            Effect.fail(
              new StoreFailure({ message: `${what} did not finish in ${Duration.format(limit)}.` }),
            ),
        }),
      );
    });

/** Where a person last reviewed a change: the checkpoint their newest follow-up on it named. */
interface LastReviewed {
  readonly checkpoint: Checkpoint;
  readonly at: Date;
}

const openReviewResult = Effect.fn("SessionChanges.openReviewResult")(function* (
  slice: ReviewSlice,
  reused: boolean,
  lastReview: LastReviewed | null,
  /** Where the review was opened, and under which key: its other repositories open there too. */
  opened: { readonly worktreeId: WorktreeId; readonly key: string },
) {
  const checkpoints = yield* CheckpointsRepo;
  const checkpointA = yield* checkpoints.byId(slice.checkpointAId);
  const checkpointB = yield* checkpoints.byId(slice.checkpointBId);
  if (checkpointA === null || checkpointB === null) {
    return yield* new NotFound({ id: slice.id });
  }
  const kind =
    checkpointA.ordinal === 0
      ? "whole"
      : checkpointA.id === lastReview?.checkpoint.id
        ? "since-last-review"
        : "custom";
  // An embed grant sees no other session's id or run on the worktree's chain (docs/adr/0031).
  const embed = yield* CurrentEmbed;
  const narrowed = (checkpoint: Checkpoint) =>
    embed === null ? checkpoint : narrowCheckpoint(checkpoint, embed);
  const repositories = yield* reviewAcross(yield* reviewedRepositories(opened.worktreeId), {
    key: opened.key,
    slice,
    checkpointA,
    checkpointB,
  }).pipe(Effect.mapError(readFailure));
  return new OpenReviewResult({
    slice,
    checkpointA: narrowed(checkpointA),
    checkpointB: narrowed(checkpointB),
    reused,
    range: { kind },
    lastReview:
      lastReview === null
        ? null
        : new LastReview({
            checkpointId: lastReview.checkpoint.id,
            ordinal: setOrdinalOf(lastReview.checkpoint),
            at: lastReview.at,
          }),
    ...(repositories === null
      ? {}
      : {
          repositories: repositories.map(
            (repository) =>
              new ReviewRepository({
                ...repository,
                checkpointA: narrowed(repository.checkpointA),
                checkpointB: narrowed(repository.checkpointB),
              }),
          ),
        }),
  });
});

/** A range Mend can't open, in a sentence a person can act on. */
const refuseRange = (reason: "unknown-checkpoint" | "reversed") =>
  new ReviewRangeRefused({
    reason,
    message:
      reason === "reversed"
        ? "A review's first checkpoint can't come after its last."
        : "That checkpoint isn't in this change, so Mend can't review from or to it.",
  });

/**
 * The asker's last review of the change: where they last sent comments on it. Null when they never
 * have, or when that checkpoint is no longer in the worktree's chain.
 */
const lastReviewOf = Effect.fnUntraced(function* (
  changeId: ChangeId,
  worktreeId: WorktreeId,
  userId: string,
) {
  const sent = yield* (yield* FollowUpsRepo).lastSentBy(changeId, userId);
  if (sent === null) return null;
  const checkpoint = yield* (yield* CheckpointsRepo).byId(sent.checkpointBId);
  if (checkpoint === null || checkpoint.worktreeId !== worktreeId) return null;
  return { checkpoint, at: sent.sentAt } satisfies LastReviewed;
});

const loadReviewContext = Effect.fnUntraced(function* (changeId: ChangeId, sliceId: ReviewSliceId) {
  const changes = yield* WorktreeChangesRepo;
  const worktrees = yield* WorktreesRepo;
  const projects = yield* ProjectsRepo;
  const slices = yield* ReviewSlicesRepo;
  const checkpoints = yield* CheckpointsRepo;
  const change = yield* changes
    .byId(changeId)
    .pipe(Effect.mapError(() => new NotFound({ id: changeId })));
  const slice = yield* slices.byId(sliceId);
  if (slice === null || slice.changeId !== changeId) {
    return yield* new NotFound({ id: sliceId });
  }
  const worktreeRow = yield* worktrees
    .byId(change.worktreeId)
    .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
  const project = yield* projects
    .byId(change.projectId)
    .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
  const checkpointA = yield* checkpoints.byId(slice.checkpointAId);
  const checkpointB = yield* checkpoints.byId(slice.checkpointBId);
  // Ownership is worktree-level: any two checkpoints of the worktree's chain
  // define a slice, whichever conversations took them.
  if (
    checkpointA === null ||
    checkpointB === null ||
    checkpointA.worktreeId !== worktreeRow.id ||
    checkpointB.worktreeId !== worktreeRow.id
  ) {
    return yield* new NotFound({ id: slice.id });
  }
  const repository = yield* (yield* ProjectRepositories).ofProject(project);
  return {
    change,
    worktreeRow,
    project,
    slice,
    checkpointA,
    checkpointB,
    worktree: worktreePathOf(repository.storePath, worktreeRow.directory),
  };
});

/**
 * Comments as an embed grant may read them (docs/adr/0031): another session's agent answers,
 * the session a comment went to and record links into its runs stay on the server.
 */
const narrowedForEmbed = (comments: ReadonlyArray<ReviewComment>) =>
  Effect.gen(function* () {
    const embed = yield* CurrentEmbed;
    if (embed === null) return comments;
    const runs = yield* embedRuns(embed);
    return comments.map((comment) => narrowComment(comment, embed, runs));
  });

export const SessionChangesHandlers = HttpApiBuilder.group(MendApi, "sessionChanges", (handlers) =>
  handlers
    .handle("openReview", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const key = payload.idempotencyKey.trim();
        if (key === "" || key.length > 200) {
          return yield* new StoreFailure({
            message: "Review idempotency keys must contain between 1 and 200 characters.",
          });
        }
        const slices = yield* ReviewSlicesRepo;
        const checkpoints = yield* CheckpointsRepo;
        const reads = yield* WorktreeReads;
        const changeActions = yield* ChangeActions;
        const caller = yield* CurrentUser;
        // No range is the whole change as it stands now: exactly what opening did before ranges.
        const range = payload.range;
        const changeRow = yield* (yield* WorktreeChangesRepo)
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const lastReview = yield* lastReviewOf(params.id, changeRow.worktreeId, caller.user.id);
        const opening = { worktreeId: changeRow.worktreeId, key };
        // Under the change's lock: a slice this key already opened, or one that still spans the
        // worktree as it stands, answers at once. Otherwise the lock is let go before the
        // checkpoint: the engine's checkpoint flushes the executor and publishes its answer, and
        // inside this transaction that answer's fence was invisible to the drain, its rows held
        // until the review committed (packaged acceptance, arm64, 2026-10-10).
        const prepared = yield* slices.withChangeLock(
          params.id,
          Effect.gen(function* () {
            const changes = yield* WorktreeChangesRepo;
            const projects = yield* ProjectsRepo;
            const change = yield* changes
              .byId(params.id)
              .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
            const existing = yield* slices.byIdempotencyKey(params.id, key);
            if (existing !== null) {
              return {
                opened: yield* openReviewResult(existing, true, lastReview, opening),
              } as const;
            }

            const worktrees = yield* WorktreesRepo;
            const worktreeRow = yield* worktrees
              .byId(change.worktreeId)
              .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
            const project = yield* projects
              .byId(change.projectId)
              .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
            // The whole change starts at ordinal 0 — the worktree's base state — so the review
            // spans every conversation's work, not one session's slice of it.
            const chain = yield* checkpoints.listForWorktree(worktreeRow.id);
            const repositories = yield* reviewedRepositories(worktreeRow.id);
            const base = chain.find((checkpoint) => checkpoint.ordinal === 0);
            if (base === undefined) {
              return yield* new StoreFailure({
                message: "The worktree has no ordinal-0 checkpoint to anchor Review.",
              });
            }
            const from = range?.from;
            const checkpointA =
              from === undefined || from === "base"
                ? base
                : from === "last-review"
                  ? (lastReview?.checkpoint ?? base)
                  : chain.find((checkpoint) => checkpoint.id === from);
            if (checkpointA === undefined) return yield* refuseRange("unknown-checkpoint");
            const sliceTo = (checkpointB: Checkpoint, digest: DiffDigest | null) =>
              Effect.gen(function* () {
                const diffDigest =
                  digest ??
                  DiffDigest.make(
                    digestReviewPatch(
                      (yield* reads
                        .diffRange(project.id, worktreeRow.id, checkpointA.sha, checkpointB.sha)
                        .pipe(Effect.mapError(readFailure))).value,
                    ),
                  );
                return yield* slices.create({
                  changeId: params.id,
                  checkpointAId: checkpointA.id,
                  checkpointBId: checkpointB.id,
                  diffDigest,
                  idempotencyKey: key,
                });
              });

            // A range that ends at a checkpoint already taken needs no new one.
            if (range?.to !== undefined) {
              const to = range.to;
              const checkpointB = chain.find((checkpoint) => checkpoint.id === to);
              if (checkpointB === undefined) return yield* refuseRange("unknown-checkpoint");
              if (checkpointB.ordinal < checkpointA.ordinal) return yield* refuseRange("reversed");
              const ranged = yield* sliceTo(checkpointB, null);
              return {
                opened: yield* openReviewResult(ranged, true, lastReview, opening),
              } as const;
            }

            const latest = yield* slices.latestForChange(params.id);
            if (latest !== null) {
              const latestB = yield* checkpoints.byId(latest.checkpointBId);
              if (latestB !== null && latestB.ordinal >= checkpointA.ordinal) {
                const worktreeMatches = yield* worktreeStandsAt(
                  project.id,
                  repositories,
                  latestB,
                ).pipe(Effect.mapError(readFailure));
                if (worktreeMatches) {
                  const reused = yield* sliceTo(
                    latestB,
                    latest.checkpointAId === checkpointA.id ? latest.diffDigest : null,
                  );
                  return {
                    opened: yield* openReviewResult(reused, true, lastReview, opening),
                  } as const;
                }
              }
            }

            const orphanedCheckpoint = chain
              .toReversed()
              .find((checkpoint) => checkpoint.trigger === "review-open");
            if (
              orphanedCheckpoint !== undefined &&
              orphanedCheckpoint.ordinal >= checkpointA.ordinal
            ) {
              const worktreeMatches = yield* worktreeStandsAt(
                project.id,
                repositories,
                orphanedCheckpoint,
              ).pipe(Effect.mapError(readFailure));
              if (worktreeMatches) {
                const recovered = yield* sliceTo(orphanedCheckpoint, null);
                return {
                  opened: yield* openReviewResult(recovered, true, lastReview, opening),
                } as const;
              }
            }

            // Snapshot through a conversation when one exists (newest live wins,
            // else the last contributor) — the checkpoint's provenance is honest
            // either way, and the chain is the worktree's.
            const viaSessionId =
              (yield* worktrees.newestLiveSessionId(worktreeRow.id)) ?? change.sessionId;
            if (viaSessionId === null) {
              return yield* new StoreFailure({
                message: "No conversation has inhabited this worktree yet — nothing to review.",
              });
            }
            return {
              opened: null,
              projectId: project.id,
              worktreeId: worktreeRow.id,
              checkpointA,
              viaSessionId,
            } as const;
          }),
        );
        if (prepared.opened !== null) return prepared.opened;
        const { projectId, worktreeId, checkpointA, viaSessionId } = prepared;
        // A checkpoint taken here and never sliced (the request gave up, or lost the race below)
        // is the orphan a later open recovers.
        const taken = yield* changeActions.checkpointNow(viaSessionId, "review-open").pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: viaSessionId })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: projectId })),
            GitError: (error) => Effect.fail(toFailure(error)),
          }),
        );
        // The engine answers its session's own checkout's: this change's, taken with it, is the one
        // of the same moment.
        const checkpointB =
          taken.worktreeId === worktreeId
            ? taken
            : (checkpointAt(yield* checkpoints.listForWorktree(worktreeId), setOrdinalOf(taken)) ??
              taken);
        const patch = (yield* reads
          .diffRange(projectId, worktreeId, checkpointA.sha, checkpointB.sha)
          .pipe(Effect.mapError(readFailure))).value;
        return yield* slices.withChangeLock(
          params.id,
          Effect.gen(function* () {
            // Another open with this key answered while the checkpoint was taken: its slice.
            const existing = yield* slices.byIdempotencyKey(params.id, key);
            if (existing !== null)
              return yield* openReviewResult(existing, true, lastReview, opening);
            const slice = yield* slices.create({
              changeId: params.id,
              checkpointAId: checkpointA.id,
              checkpointBId: checkpointB.id,
              diffDigest: DiffDigest.make(digestReviewPatch(patch)),
              idempotencyKey: key,
            });
            return yield* openReviewResult(slice, false, lastReview, opening);
          }),
        );
      }).pipe(
        Effect.catchTag("ReviewChangeBusyError", (busy) =>
          Effect.fail(
            new StoreFailure({
              message: `Review did not open: another Review open on this change held its lock for ${busy.lockTimeoutSeconds} s. Nothing was opened; try again.`,
            }),
          ),
        ),
        withinCheckpointLimit("Review did not open: the request"),
      ),
    )
    .handle("reviewDiff", ({ params, query }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const context = yield* loadReviewContext(params.id, params.sliceId);
        const reads = yield* WorktreeReads;
        const { project, worktreeRow } = context;
        const canonicalPatch = (yield* reads
          .diffRange(project.id, worktreeRow.id, context.checkpointA.sha, context.checkpointB.sha)
          .pipe(Effect.mapError(readFailure))).value;
        if (digestReviewPatch(canonicalPatch) !== context.slice.diffDigest) {
          return yield* new StoreFailure({
            message: "The Review patch did not match its persisted diff digest.",
          });
        }
        const contextLines =
          query.context === undefined ? undefined : Number.parseInt(query.context, 10);
        if (
          contextLines !== undefined &&
          (!Number.isInteger(contextLines) ||
            contextLines < 0 ||
            contextLines > 100 ||
            String(contextLines) !== query.context)
        ) {
          return yield* new StoreFailure({
            message: "Review context must be a whole number from 0 to 100.",
          });
        }
        const patch =
          query.whitespace === "ignore" || contextLines !== undefined
            ? (yield* reads
                .diffRange(
                  project.id,
                  worktreeRow.id,
                  context.checkpointA.sha,
                  context.checkpointB.sha,
                  contextLines === undefined
                    ? { ignoreWhitespace: query.whitespace === "ignore" }
                    : { ignoreWhitespace: query.whitespace === "ignore", contextLines },
                )
                .pipe(Effect.mapError(readFailure))).value
            : canonicalPatch;
        const canonicalFacts = (yield* reads
          .diffFileFacts(
            project.id,
            worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        const renderedFacts =
          query.whitespace === "ignore"
            ? (yield* reads
                .diffFileFacts(
                  project.id,
                  worktreeRow.id,
                  context.checkpointA.sha,
                  context.checkpointB.sha,
                  { ignoreWhitespace: true },
                )
                .pipe(Effect.mapError(readFailure))).value
            : canonicalFacts;
        const anchorFiles = reviewDiffViews(canonicalPatch, canonicalFacts);
        const files =
          patch === canonicalPatch ? anchorFiles : reviewDiffViews(patch, renderedFacts);
        const worktreeMatches = yield* reads
          .worktreeMatchesCommit(project.id, worktreeRow.id, context.checkpointB.sha)
          .pipe(Effect.mapError(readFailure));
        const others = (yield* reviewedRepositories(worktreeRow.id)).filter(
          (each) => each.change.id !== params.id,
        );
        const stands =
          worktreeMatches.value &&
          (yield* worktreeStandsAt(project.id, others, context.checkpointB).pipe(
            Effect.mapError(readFailure),
          ));
        // A range that starts after the base: the whole change's files it doesn't touch.
        const unchangedInRange =
          context.checkpointA.ordinal === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const chain = yield* (yield* CheckpointsRepo).listForWorktree(worktreeRow.id);
                const base = chain.find((checkpoint) => checkpoint.ordinal === 0);
                if (base === undefined) return undefined;
                const whole = (yield* reads
                  .diffFileFacts(project.id, worktreeRow.id, base.sha, context.checkpointB.sha)
                  .pipe(Effect.mapError(readFailure))).value;
                const inRange = new Set(
                  canonicalFacts.flatMap((fact) => [fact.newPath, fact.oldPath]),
                );
                return whole
                  .map((fact) => fact.newPath ?? fact.oldPath ?? "")
                  .filter((path) => path !== "" && !inRange.has(path));
              });
        const embed = yield* CurrentEmbed;
        return new ReviewDiffView({
          change: embed === null ? context.change : narrowChange(context.change, embed),
          slice: context.slice,
          checkpointA:
            embed === null ? context.checkpointA : narrowCheckpoint(context.checkpointA, embed),
          checkpointB:
            embed === null ? context.checkpointB : narrowCheckpoint(context.checkpointB, embed),
          patch,
          files,
          anchorFiles,
          worktreeChangedSinceSnapshot: !stands,
          observation: observationOf(worktreeMatches.stamp),
          outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
          ...(unchangedInRange === undefined ? {} : { unchangedInRange }),
        });
      }),
    )
    .handle("sliceComment", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const context = yield* loadReviewContext(params.id, params.sliceId);
        const comments = yield* ReviewCommentsRepo;
        const reads = yield* WorktreeReads;
        const user = yield* CurrentUser;
        const patch = (yield* reads
          .diffRange(
            context.project.id,
            context.worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        if (digestReviewPatch(patch) !== context.slice.diffDigest) {
          return yield* new StoreFailure({
            message: "The Review patch did not match its persisted diff digest.",
          });
        }
        const facts = (yield* reads
          .diffFileFacts(
            context.project.id,
            context.worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        const files = parseReviewDiff(patch, facts);
        const target = payload.target;
        const targetValid = reviewTargetExists(files, target);
        const body = payload.body.trim();
        if (!targetValid || body === "") {
          return yield* new StoreFailure({
            message:
              body === ""
                ? "Review comments cannot be empty."
                : "The comment anchor is not present in this Review slice.",
          });
        }
        const anchor = new ReviewCommentAnchor({
          reviewSliceId: context.slice.id,
          checkpointAId: context.checkpointA.id,
          checkpointBId: context.checkpointB.id,
          diffDigest: context.slice.diffDigest,
          oldPath: target.oldPath,
          newPath: target.newPath,
          side: target.side,
          startLine: target.startLine,
          endLine: target.endLine,
          hunkContextHash: target.hunkContextHash,
          mapping: "anchored",
        });
        return yield* comments.create({
          changeId: params.id,
          file: reviewTargetFile(target),
          line: target.startLine,
          endLine: target.endLine,
          anchor,
          authorKind: "reviewer",
          authorName: user.user.name === "" ? user.user.email : user.user.name,
          body,
          state: "open",
        });
      }),
    )
    .handle("diff", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const projects = yield* ProjectsRepo;
        const reads = yield* WorktreeReads;
        const capture = yield* CaptureRuntime;
        const captureSummaries = yield* CaptureSummariesRepo;
        const change = yield* changes
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const worktrees = yield* WorktreesRepo;
        const worktreeRow = yield* worktrees
          .byId(change.worktreeId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
        const project = yield* projects
          .byId(change.projectId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
        // Summary first (ADR-0002 "Review"): the executor's posted summary for the chain head,
        // stamped `claimed` until the observed pass recomputes it on a runner; a head without
        // a summary is computed here — "compute it", never an error.
        if (capture.enabled) {
          const head = (yield* capture.chains.headOf(worktreeRow.id))?.head ?? null;
          const summaryRow = head === null ? null : yield* captureSummaries.summaryOf(head.id);
          if (head !== null && summaryRow !== null) {
            const posted = yield* capture.blobs.get(summaryRow.key).pipe(
              Effect.flatMap((bytes) =>
                decodeChangeSummaryJson(Buffer.from(bytes).toString("utf8")),
              ),
              Effect.option,
            );
            if (Option.isSome(posted)) {
              if (summaryRow.state === "claimed") {
                const jobs = yield* JobRunner;
                yield* jobs
                  .enqueue({
                    name: "summary-observe",
                    payload: { worktreeId: worktreeRow.id, captureId: head.id },
                    idempotencyKey: `summary-observe:${head.id}`,
                  })
                  .pipe(
                    Effect.ignore({ log: "Warn", message: "workbench: enqueue failed; skipped" }),
                  );
              }
              const stamp: ReadStamp = {
                source: "capture",
                captureN: head.n,
                captureId: head.id,
                seq: head.seq.toString(),
                kind: head.kind,
                partial: head.kind === "auto",
                observedAt: head.createdAt.toISOString(),
              };
              return new ChangeDiff({
                change,
                diff: posted.value.diff,
                files: posted.value.files.map((file) => new ChangedFileView(file)),
                observation: observationOf(stamp, summaryRow.state),
                outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
              });
            }
          }
        }
        const diff = yield* reads
          .diffWorktree(project.id, worktreeRow.id, change.baseSha)
          .pipe(Effect.mapError(readFailure));
        const files = yield* reads
          .changedFiles(project.id, worktreeRow.id, change.baseSha)
          .pipe(Effect.mapError(readFailure));
        return new ChangeDiff({
          change,
          diff: diff.value,
          files: files.value.map((file) => new ChangedFileView(file)),
          observation: observationOf(diff.stamp),
          outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
        });
      }),
    )
    .handle("read", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const lead = yield* leadChange(
          yield* changes
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id }))),
        );
        // One pass at a time per change (`reviewPassKey`: a request while one is queued or
        // running is absorbed); a finished pass can be re-requested and reads the newer state.
        // It runs on the asker's own login, never the change owner's (ADR 0008).
        yield* queueReviewPass("read", lead.id, (yield* CurrentUser).user.id).pipe(Effect.orDie);
        return { queued: true };
      }),
    )
    .handle("tour", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const tours = yield* ChangeToursRepo;
        const lead = yield* leadChange(
          yield* changes
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id }))),
        );
        const tour = yield* tours.byChange(lead.id);
        const embed = yield* CurrentEmbed;
        return embed === null ? tour : narrowTour(tour, embed);
      }),
    )
    .handle("composeTour", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const lead = yield* leadChange(
          yield* changes
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id }))),
        );
        // The same key review prep and landing use: one tour per change in flight.
        yield* queueReviewPass("tour", lead.id, (yield* CurrentUser).user.id).pipe(Effect.orDie);
        return { queued: true };
      }),
    )
    .handle("suggest", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const lead = yield* leadChange(
          yield* changes
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id }))),
        );
        // One pass at a time per change; a finished pass can be re-requested.
        yield* queueReviewPass("suggest", lead.id, (yield* CurrentUser).user.id).pipe(Effect.orDie);
        return { queued: true };
      }),
    )
    .handle("passes", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const passes = yield* ChangePassesRepo;
        const lead = yield* leadChange(
          yield* changes
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id }))),
        );
        return yield* passes.listForChange(lead.id);
      }),
    )
    .handle("stats", ({ params }) =>
      Effect.gen(function* () {
        const change = yield* (yield* ProjectAccess).change(params.id);
        const reads = yield* WorktreeReads;
        const across = yield* (yield* WorktreeChangesRepo).acrossWorktree(change.worktreeId);
        // The worktree's own answer counts every repository; a later one's change counts itself.
        const counted =
          across[0]?.change.id === change.id ? across.map((each) => each.change) : [change];
        const [own, ...others] = yield* Effect.forEach(
          counted,
          (each) => reads.changedFiles(each.projectId, each.worktreeId, each.baseSha),
          { concurrency: "unbounded" },
        ).pipe(Effect.mapError(readFailure));
        if (own === undefined) return yield* new NotFound({ id: params.id });
        const files = [own, ...others].flatMap((read) => read.value);
        return new ChangeStats({
          files: files.length,
          additions: files.reduce((sum, file) => sum + file.additions, 0),
          deletions: files.reduce((sum, file) => sum + file.deletions, 0),
          observation: observationOf(own.stamp),
        });
      }),
    )
    .handle("comments", ({ params, query }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const change = yield* (yield* WorktreeChangesRepo)
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const sliceId = query.sliceId;
        const slice = sliceId === undefined ? null : yield* (yield* ReviewSlicesRepo).byId(sliceId);
        if (sliceId !== undefined && (slice === null || slice.changeId !== params.id)) {
          return yield* new NotFound({ id: sliceId });
        }
        const threads = yield* reviewThreads(change, slice, yield* leadChange(change)).pipe(
          Effect.mapError(readFailure),
        );
        return yield* narrowedForEmbed(threads);
      }),
    )
    .handle("reply", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const comments = yield* ReviewCommentsRepo;
        const user = yield* CurrentUser;
        const parent = yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
        if (parent.changeId !== params.id) {
          return yield* new NotFound({ id: params.commentId });
        }
        if (parent.parentId !== undefined && parent.parentId !== null) {
          return yield* new ReviewReplyRefused({
            reason: "reply-to-reply",
            message: "Replies are one level deep: reply to the comment instead.",
          });
        }
        if (parent.state === "draft") {
          return yield* new ReviewReplyRefused({
            reason: "draft",
            message: "This is one of Mend's drafts. Add it to your comments before replying.",
          });
        }
        const body = payload.body.trim();
        if (body === "") {
          return yield* new ReviewReplyRefused({
            reason: "empty",
            message: "A reply needs some words.",
          });
        }
        return yield* comments.createReply(parent, {
          authorName: user.user.name === "" ? user.user.email : user.user.name,
          body,
        });
      }),
    )
    .handle("commentState", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const comments = yield* ReviewCommentsRepo;
        const existing = yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
        // The comment must anchor to the change in the path — ids are not
        // interchangeable across changes.
        if (existing.changeId !== params.id) {
          return yield* Effect.fail(new NotFound({ id: params.commentId }));
        }
        yield* comments.setState(params.commentId, payload.state);
        const updated = yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
        const [narrowed = updated] = yield* narrowedForEmbed([updated]);
        return narrowed;
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessionChanges">>(),
  Layer.satisfiesErrorType<never>(),
);
