import { AuditEventsRepo, ProjectsRepo, WorktreeChangesRepo } from "@mend/db";
import { ChangeId, type WorktreeId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import { JobRunner, type JobWorkerError } from "@mend/jobs";
import { type AdoptInput, LandingPullRequests } from "@mend/landing";
import { WorkspaceGitHooks } from "@mend/sessions";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Cause, Effect, Layer, Schema } from "effect";

import { auditAdoption } from "./landing-state.ts";

/**
 * Pull requests opened outside Mend (docs/adr/0007-landing.md): the agent may push its branch and
 * open a pull request itself, with `gh` in its workspace, and Mend's next landing must update that
 * one instead of opening a second. Two moments look for it, both with the owner's `gh` in a live
 * workspace of theirs, never a new one:
 *
 * - a push through the transport that moved a branch queues a look 45 s later, when a pull
 *   request from that branch has had time to be opened (`adopt-pull-request`, one per change
 *   while queued);
 * - an agent that ended while its workspace is still up is looked after at once, before the
 *   workspace may stop;
 * - a turn that ran `gh pr create` is looked after at once when it ends, by the URLs it named,
 *   so the pull request shows in the session as soon as the agent opened it. Without this, a push
 *   over HTTPS (which `gh pr create` itself can make) never reaches the transport, and the look
 *   waited for the agent to end.
 *
 * The owner's "Check GitHub" in the Land panel is the third, on demand.
 */

export const ADOPT_PULL_REQUEST_JOB = "adopt-pull-request";

/** How long after a push the look runs: `gh pr create` follows the push. */
const AFTER_PUSH_SECONDS = 45;

const AdoptPullRequestJob = Schema.Struct({ changeId: ChangeId });
const decodeJob = Schema.decodeUnknownEffect(AdoptPullRequestJob);

export const PullRequestAdoptionLayer: Layer.Layer<
  never,
  JobWorkerError,
  | WorkspaceGitHooks
  | JobRunner
  | LandingPullRequests
  | WorktreeChangesRepo
  | AuditEventsRepo
  | ProjectsRepo
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const hooks = yield* WorkspaceGitHooks;
    const jobs = yield* JobRunner;
    const landing = yield* LandingPullRequests;
    const changes = yield* WorktreeChangesRepo;
    const projects = yield* ProjectsRepo;
    // The handlers run outside any request: they carry the audit log with them.
    const audit = yield* capturedServices<AuditEventsRepo>();

    /** Look once, in the background; what came of it is logged, and an adoption audited. */
    const adopt = (changeId: ChangeId, openedInTurn?: AdoptInput["openedInTurn"]) =>
      landing
        .adoptPullRequest(
          openedInTurn === undefined
            ? { changeId, background: true }
            : { changeId, background: true, openedInTurn },
        )
        .pipe(
          Effect.tap((adoption) =>
            Effect.gen(function* () {
              if (adoption._tag !== "adopted") return;
              const project = yield* projects.byId(adoption.landing.projectId);
              yield* auditAdoption(adoption.landing, project.organizationId).pipe(
                Effect.provide(audit),
              );
              yield* Effect.logInfo("landing: a pull request opened outside Mend was adopted").pipe(
                Effect.annotateLogs({
                  changeId,
                  pullRequest: adoption.landing.pullRequest?.number,
                  branch: adoption.landing.remoteBranch,
                  fork: adoption.landing.pullRequestCrossRepository,
                }),
              );
            }),
          ),
          catchUnlessInterrupted((cause) =>
            Effect.logWarning(
              "landing: the look for a pull request opened outside Mend failed",
            ).pipe(Effect.annotateLogs({ changeId, cause: Cause.pretty(cause) })),
          ),
          Effect.asVoid,
        );

    /**
     * The changes a look covers: every repository of the worktree (docs/adr/0032). A push names a
     * remote and a turn names URLs, so each look finds its own repository's or nothing.
     */
    const changesOf = (worktreeId: WorktreeId) =>
      changes
        .acrossWorktree(worktreeId)
        .pipe(Effect.map((across) => across.map(({ change }) => change.id)));

    yield* jobs.work(ADOPT_PULL_REQUEST_JOB, (payload) =>
      decodeJob(payload).pipe(
        Effect.flatMap((job) => adopt(job.changeId)),
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("landing: an adopt-pull-request job could not be read").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
        ),
      ),
    );

    yield* hooks.register({
      branchesPushed: (event) =>
        changesOf(event.worktreeId).pipe(
          Effect.flatMap(
            Effect.forEach(
              (changeId) =>
                jobs.enqueue({
                  name: ADOPT_PULL_REQUEST_JOB,
                  payload: { changeId },
                  idempotencyKey: `${ADOPT_PULL_REQUEST_JOB}:${changeId}`,
                  startAfterSeconds: AFTER_PUSH_SECONDS,
                  // A look that found nothing is not a failure; a gh that failed is logged.
                  retryLimit: 0,
                }),
              { discard: true },
            ),
          ),
          catchUnlessInterrupted((cause) =>
            Effect.logWarning("landing: the look after a push could not be queued").pipe(
              Effect.annotateLogs({ sessionId: event.sessionId, cause: Cause.pretty(cause) }),
            ),
          ),
        ),
      agentEnded: (event) =>
        changesOf(event.worktreeId).pipe(
          Effect.flatMap(Effect.forEach((changeId) => adopt(changeId), { discard: true })),
        ),
      pullRequestOpened: (event) =>
        changesOf(event.worktreeId).pipe(
          Effect.flatMap(
            Effect.forEach(
              (changeId) => adopt(changeId, { urls: event.urls, since: event.since }),
              { discard: true },
            ),
          ),
        ),
    });
  }),
);
