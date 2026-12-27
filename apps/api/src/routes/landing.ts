import {
  BUNDLE_HEADERS,
  BundleTooLarge,
  ChangeLandingsView,
  CurrentUser,
  GIT_BUNDLE_CONTENT_TYPE,
  LandingNotAllowed,
  LandingNotStarted,
  LandingReportView,
  MendApi,
  NotFound,
  PullRequestAvailabilityView,
  PullRequestCheckView,
  PullRequestStepFailed,
  LandWorktreeReport,
  RepositoryLandingResult,
  RemoteBranchObservation,
  SessionGitOpView,
  StoreFailure,
} from "@mend/api-contracts";
import {
  AuditEventsRepo,
  ChangeLandingsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionGitOpsRepo,
  SessionsRepo,
  SessionListsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import { Sha } from "@mend/domain";
import type { Change, Session } from "@mend/domain/workbench";
import {
  Landing,
  LandingPullRequests,
  PullRequests,
  type LandingNotStartedError,
  pullRequestAvailability,
} from "@mend/landing";
import { NetworkConfig } from "@mend/network";
import { Clock, Effect, Layer, Result } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { budgetMessage, Budgets } from "../budgets.ts";
import { embedProbe, narrowLandings, readsProofs } from "../embed-narrow.ts";
import { CurrentEmbed } from "../embed-scope.ts";
import {
  auditAdoption,
  auditLanding,
  changeOwnerOfWorktree,
  observeLandings,
  observeWorktree,
  landingPushFor,
} from "../landing-state.ts";
import { OwnerLanding } from "../owner-landing.ts";
import { configuredOriginForRequest } from "./devices.ts";
import { withSignerContext } from "./workbench.ts";

/**
 * Landing over HTTP (docs/adr/0007-landing.md): land a session's change, read its record with
 * the facts observed about it, refresh a pull request's state, pull the change as a bundle, and
 * read the pushes the agent made itself.
 *
 * Landing pushes with the owner's key and speaks as the owner on GitHub, so only the change's
 * owner (the owner of its worktree's first session) lands or refreshes: not a teammate under
 * shared control, not a teammate who started a session in the owner's worktree, not an
 * organization owner. Anyone who can see the project reads the record, and pulls the bundle as
 * they would read the review diff; every download is audited.
 */

const ONLY_THE_OWNER = "only the change's owner lands it";

const notAllowed = (message: string) => new LandingNotAllowed({ message });

/** A landing that did not start, as the contract states it. */
const notStartedAs =
  (id: string) =>
  (error: LandingNotStartedError): NotFound | LandingNotAllowed | LandingNotStarted => {
    switch (error.reason) {
      case "not-found":
        return new NotFound({ id });
      case "no-owner":
      case "not-owner":
        return notAllowed(error.message);
      case "worktree-held":
      case "no-change":
      case "branch":
      case "nothing-new":
        return new LandingNotStarted({ message: error.message });
    }
  };

/** The origin every link in a commit message or a description starts with. */
const webOriginOfRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return configuredOriginForRequest(yield* NetworkConfig, request.headers);
});

const projectOf = (change: { readonly projectId: Change["projectId"] }) =>
  Effect.gen(function* () {
    return yield* (yield* ProjectsRepo)
      .byId(change.projectId)
      .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
  });

/**
 * Whether this account may fetch origin now: "Check origin" is a call to a remote any viewer can
 * ask for, so each account's are bounded (`MEND_BUDGET_ACCOUNT_ORIGIN_CHECKS_PER_MINUTE`). Null
 * when it may; otherwise what the record says instead of the fetch.
 */
const originCheckRefusal = (userId: string) =>
  Effect.gen(function* () {
    const { limits, originChecks } = yield* Budgets;
    const wait = originChecks.take(
      userId,
      limits.accountOriginChecksPerMinute,
      yield* Clock.currentTimeMillis,
    );
    return wait === null
      ? null
      : `origin not checked · ${budgetMessage("accountOriginChecksPerMinute", limits.accountOriginChecksPerMinute)} · try again in ${wait} s`;
  });

/** The record and the observed facts for a change, as the Land panel reads them. */
/**
 * The landings view, as an embed grant reads it (docs/adr/0031): it never asks origin (a fetch
 * runs as the change's owner and costs the remote a round trip the frame does not need), and it
 * names no other session as the change's landing session.
 */
const embedLandings = (change: Change | null, session: Session | null, probe: boolean) =>
  Effect.gen(function* () {
    const embed = yield* CurrentEmbed;
    const view = yield* landingsView(change, session, embedProbe(embed, probe), readsProofs(embed));
    return embed === null ? view : narrowLandings(view, embed);
  });

const landingsView = (
  change: Change | null,
  session: Session | null,
  probe: boolean,
  /** The change-wide proof list: captures of every session of the worktree. Never for a grant. */
  proofs = true,
) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const worktreeId = change?.worktreeId ?? session?.worktreeId ?? null;
    const owner = worktreeId === null ? null : yield* changeOwnerOfWorktree(worktreeId);
    const land = owner !== null && owner === caller.user.id;
    if (change === null) {
      return new ChangeLandingsView({
        changeId: null,
        sessionId: session?.id ?? null,
        land,
        landings: [],
        facts: [],
        remote: null,
        remoteFailure: null,
        pullRequest: new PullRequestAvailabilityView({ available: false, reason: null }),
        nextBranch: null,
      });
    }
    const project = yield* projectOf(change);
    const worktree = yield* (yield* WorktreesRepo)
      .byId(change.worktreeId)
      .pipe(Effect.mapError(() => new NotFound({ id: change.id })));
    const refused = probe ? yield* originCheckRefusal(caller.user.id) : null;
    const observed = yield* observeLandings({
      change,
      project,
      worktree,
      probeAs: probe && refused === null ? caller.user.id : null,
    });
    const { originUrl } = observed;
    const several = yield* observeWorktree({ change, project });
    const availability = pullRequestAvailability(originUrl);
    const media =
      availability.available && proofs
        ? yield* (yield* PullRequests)
            .proofItems(change.id, availability.repository)
            .pipe(Effect.orElseSucceed(() => []))
        : [];
    return new ChangeLandingsView({
      media,
      changeId: change.id,
      sessionId: session?.id ?? change.sessionId,
      land,
      landings: observed.landings,
      facts: observed.facts,
      remote:
        observed.remote === null
          ? null
          : new RemoteBranchObservation({
              remoteBranch: observed.remote.remoteBranch,
              remoteSha: observed.remote.remoteSha,
              unseen: observed.remote.unseen,
              ahead: observed.remote.ahead,
              holds: observed.remote.holds,
              observedAt: observed.remote.observedAt,
            }),
      remoteFailure: refused ?? observed.remoteFailure,
      pullRequest: new PullRequestAvailabilityView(
        availability.available
          ? { available: true, reason: null }
          : { available: false, reason: availability.reason },
      ),
      nextBranch: observed.nextBranch,
      ...(several === null ? {} : { worktree: several }),
    });
  });

/** Whether a header can carry the value as it is: nothing above U+00FF and no control character. */
const headerCarries = (value: string): boolean => /^[\x20-\x7e\x80-\xff]*$/.test(value);

/**
 * The bundle's `content-disposition` (RFC 6266): an ASCII `filename` for clients that read only
 * that, and the branch's own name as UTF-8 in `filename*` (RFC 5987). A git branch may hold `"`
 * and any Unicode, which a raw `filename` cannot.
 */
const bundleDisposition = (branch: string): string => {
  const name = `${branch.replaceAll("/", "-")}.bundle`;
  const fallback = name.replaceAll(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replaceAll(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
};

/** The session a change lands as: its own, else the newest one in its worktree. */
const sessionOfChange = (change: Change) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    if (change.sessionId !== null) {
      const own = yield* sessions
        .byId(change.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (own !== null) return own;
    }
    const live = yield* (yield* WorktreesRepo).newestLiveSessionId(change.worktreeId);
    const members = yield* sessionLists.listForWorktree(change.worktreeId);
    return members.find((member) => member.id === live) ?? members[0] ?? null;
  });

export const LandingsHandlers = HttpApiBuilder.group(MendApi, "landings", (handlers) =>
  handlers
    .handle("land", ({ params, payload }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        // Refused before anything moves: shared control lends steering, and a session in the
        // owner's worktree lends a place to work, never the change owner's key.
        const owner = yield* changeOwnerOfWorktree(session.worktreeId);
        if (owner === null || owner !== caller.user.id) {
          return yield* notAllowed(ONLY_THE_OWNER);
        }
        const project = yield* projectOf(session);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        const pushTarget = yield* landingPushFor(repository, caller.user.id);
        const branch = payload.branch?.trim() ?? "";
        const report = yield* withSignerContext(
          repository.gitAuthMode,
          caller.user.id,
          `land ${session.label ?? session.id} → origin`,
          (yield* Landing).land({
            sessionId: session.id,
            actorUserId: caller.user.id,
            trigger: "manual",
            remoteBranch: branch === "" ? null : branch,
            pullRequest: payload.pullRequest,
            title: payload.title,
            body: payload.body,
            webOrigin: yield* webOriginOfRequest,
            pushTarget,
          }),
        ).pipe(Effect.mapError(notStartedAs(params.id)));
        yield* auditLanding(report.landing, project.organizationId, caller.user.id);
        return new LandingReportView({
          landing: report.landing,
          pullRequest: report.pullRequest,
        });
      }),
    )
    .handle("landWorktree", ({ params, payload }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        const owner = yield* changeOwnerOfWorktree(session.worktreeId);
        if (owner === null || owner !== caller.user.id) {
          return yield* notAllowed(ONLY_THE_OWNER);
        }
        const branch = payload.branch?.trim() ?? "";
        const landed = yield* (yield* OwnerLanding)
          .landWorktree({
            session,
            project: yield* projectOf(session),
            ownerUserId: caller.user.id,
            trigger: "manual",
            webOrigin: yield* webOriginOfRequest,
            branch: branch === "" ? null : branch,
            pullRequest: payload.pullRequest,
            title: payload.title,
            ...(payload.repositories === null ? {} : { repositories: payload.repositories }),
          })
          .pipe(Effect.mapError(notStartedAs(params.id)));
        return new LandWorktreeReport({
          repositories: landed.map(
            ({ name, changeId, result }) =>
              new RepositoryLandingResult({
                name: name ?? session.worktree,
                changeId,
                report: Result.isSuccess(result)
                  ? new LandingReportView({
                      landing: result.success.landing,
                      pullRequest: result.success.pullRequest,
                    })
                  : null,
                notStarted: Result.isFailure(result) ? result.failure.message : null,
              }),
          ),
        });
      }),
    )
    .handle("forSession", ({ params, query }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        const change = yield* (yield* WorktreeChangesRepo).byWorktree(session.worktreeId);
        return yield* embedLandings(change, session, query.probe === "true");
      }),
    )
    .handle("forChange", ({ params, query }) =>
      Effect.gen(function* () {
        const change = yield* (yield* ProjectAccess).change(params.id);
        const session = yield* sessionOfChange(change);
        return yield* embedLandings(change, session, query.probe === "true");
      }),
    )
    .handle("checkGitHub", ({ params }) =>
      Effect.gen(function* () {
        const change = yield* (yield* ProjectAccess).change(params.id);
        const caller = yield* CurrentUser;
        // `gh` speaks as the change's owner, so only they ask it.
        const owner = yield* changeOwnerOfWorktree(change.worktreeId);
        if (owner === null || owner !== caller.user.id) return yield* notAllowed(ONLY_THE_OWNER);
        const adoption = yield* (yield* LandingPullRequests)
          .adoptPullRequest({ changeId: change.id, background: false })
          .pipe(
            Effect.catchTags({
              LandingNotStartedError: () => Effect.fail(new NotFound({ id: params.id })),
              PullRequestStepError: (error) =>
                Effect.fail(new PullRequestStepFailed({ message: error.message })),
            }),
          );
        if (adoption._tag === "adopted") {
          yield* auditAdoption(adoption.landing, (yield* projectOf(change)).organizationId);
        }
        return new PullRequestCheckView({
          outcome: adoption._tag,
          reason: adoption._tag === "skipped" ? adoption.reason : null,
          landing:
            adoption._tag === "adopted" || adoption._tag === "observed" ? adoption.landing : null,
        });
      }),
    )
    .handle("refresh", ({ params }) =>
      Effect.gen(function* () {
        const landing = yield* (yield* ChangeLandingsRepo).byId(params.id);
        if (landing === null) return yield* new NotFound({ id: params.id });
        // Visible exactly when its change is; the id in a refusal is the one asked for.
        const change = yield* (yield* ProjectAccess)
          .change(landing.changeId)
          .pipe(Effect.catchTag("NotFound", () => Effect.fail(new NotFound({ id: params.id }))));
        const caller = yield* CurrentUser;
        // `gh` speaks as the change's owner, so only they ask it.
        const owner = yield* changeOwnerOfWorktree(change.worktreeId);
        if (owner === null || owner !== caller.user.id || landing.userId !== caller.user.id) {
          return yield* notAllowed(ONLY_THE_OWNER);
        }
        const refreshed = yield* (yield* LandingPullRequests).refreshPullRequest(params.id).pipe(
          Effect.catchTags({
            LandingNotStartedError: () => Effect.fail(new NotFound({ id: params.id })),
            PullRequestStepError: (error) =>
              Effect.fail(new PullRequestStepFailed({ message: error.message })),
          }),
        );
        if (refreshed.pullRequest !== null) {
          const project = yield* projectOf(refreshed);
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: "change.pull_request_refreshed",
            subjectType: "change",
            subjectId: refreshed.changeId,
            data: {
              landingId: refreshed.id,
              pullRequest: refreshed.pullRequest.number,
              state: refreshed.pullRequest.state,
            },
          });
        }
        return refreshed;
      }),
    )
    .handle("bundle", ({ params, query }) =>
      Effect.gen(function* () {
        const change = yield* (yield* ProjectAccess).change(params.id);
        const session = yield* sessionOfChange(change);
        if (session === null) {
          return yield* new StoreFailure({
            message: "No conversation has inhabited this worktree yet — nothing to bundle.",
          });
        }
        const caller = yield* CurrentUser;
        const { limits } = yield* Budgets;
        const project = yield* projectOf(change);
        const audit = yield* AuditEventsRepo;
        // An earlier pull is something to build on only when this endpoint served it, to this
        // person, for this change: another session's commit, or one nobody was sent, bundles as
        // a first pull (review 2 of mend#666).
        const requested = query.onto === undefined ? null : Sha.make(query.onto);
        const served =
          requested !== null &&
          (yield* audit.recorded({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: "change.bundle_downloaded",
            subjectId: change.id,
            field: "tip",
            value: requested,
          }));
        const bundle = yield* (yield* Landing)
          .bundle({
            sessionId: session.id,
            actorUserId: caller.user.id,
            webOrigin: yield* webOriginOfRequest,
            // `0` turns the budget off.
            limitBytes: limits.bundleBytes > 0 ? limits.bundleBytes : Number.MAX_SAFE_INTEGER,
            ...(served ? { onto: requested } : {}),
          })
          .pipe(
            Effect.catchTags({
              LandingNotStartedError: (error) =>
                Effect.fail(
                  error.reason === "not-found"
                    ? new NotFound({ id: params.id })
                    : new StoreFailure({ message: error.message }),
                ),
              LandingStepError: (error) =>
                Effect.fail(new StoreFailure({ message: `${error.step} · ${error.message}` })),
              BundleTooLargeError: (error) =>
                Effect.fail(
                  new BundleTooLarge({
                    size: error.size,
                    limit: error.limit,
                    message: `bundle not sent · ${error.size} bytes · the limit is ${error.limit} bytes (MEND_BUDGET_BUNDLE_BYTES)`,
                  }),
                ),
              BundleEmptyError: () =>
                Effect.fail(
                  new StoreFailure({
                    message: "nothing to bundle · the change has no commits past its base",
                  }),
                ),
            }),
          );
        yield* audit.record({
          organizationId: project.organizationId,
          actorUserId: caller.user.id,
          action: "change.bundle_downloaded",
          subjectType: "change",
          subjectId: change.id,
          data: {
            sessionId: session.id,
            branch: bundle.branch,
            base: bundle.base,
            tip: bundle.tip,
            // What this download carried: only the new commits when it built on `onto`.
            commits: bundle.commits,
            bytes: bundle.bytes.byteLength,
            // What the clone asked to build on, and what the bundle built on: a request that
            // was not served here, or no longer held, stays visible.
            ontoRequested: requested,
            onto: bundle.onto,
          },
        });
        return HttpServerResponse.uint8Array(bundle.bytes, {
          contentType: GIT_BUNDLE_CONTENT_TYPE,
          headers: {
            "content-disposition": bundleDisposition(bundle.branch),
            ...(headerCarries(bundle.branch) ? { [BUNDLE_HEADERS.branch]: bundle.branch } : {}),
            [BUNDLE_HEADERS.branchEncoded]: encodeURIComponent(bundle.branch),
            [BUNDLE_HEADERS.base]: bundle.base,
            [BUNDLE_HEADERS.tip]: bundle.tip,
            [BUNDLE_HEADERS.commits]: String(bundle.commits),
            ...(bundle.onto === null ? {} : { [BUNDLE_HEADERS.onto]: bundle.onto }),
          },
        });
      }),
    )
    .handle("gitOps", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const ops = yield* (yield* SessionGitOpsRepo).listForSession(params.id);
        return ops.map(
          (op) =>
            new SessionGitOpView({
              id: op.id,
              sessionId: op.sessionId,
              host: op.host,
              port: op.port,
              kind: op.kind,
              command: op.command,
              authMode: op.authMode,
              refUpdates: op.refUpdates,
              exitCode: op.exitCode,
              startedAt: op.startedAt,
              finishedAt: op.finishedAt,
            }),
        );
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "landings">>(),
  Layer.satisfiesErrorType<never>(),
);
