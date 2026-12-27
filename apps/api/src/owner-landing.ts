import {
  AuditEventsRepo,
  ChangeLandingsRepo,
  ConversationItemsRepo,
  LinearRepo,
  ProjectRepositories,
  ProjectSettingsRepo,
  type RepositoryChange,
  SessionListsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import type { ChangeId, ProjectId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import {
  type IssueRelation,
  issueRelations,
  type LandingTrigger,
  type Project,
  type ProjectRepository,
  type Session,
} from "@mend/domain/workbench";
import {
  Landing,
  LandingNotStartedError,
  LandingPullRequests,
  type LandingReport,
  type LandInput,
} from "@mend/landing";
import { asSealantUser } from "@mend/sealant";
import { ChangeActions, WorktreeReads } from "@mend/sessions";
import { AgentBridge, MendKeys, SourcePolicy } from "@mend/store";
import { Effect, Layer, Result } from "effect";
import * as Context from "effect/Context";

import { ProjectAccess } from "./access.ts";
import { auditLanding, landingPushFor } from "./landing-state.ts";
import { withSignerContext } from "./routes/workbench.ts";
import { worktreeIssueOf } from "./worktree-issue.ts";

/**
 * Landing a session's change as its owner, from somewhere that is not the owner's own HTTP
 * request (docs/adr/0007-landing.md, "Who lands"): a completed turn, or the owner's press of "Push
 * and open pull request" in a Slack thread. The push uses the owner's credentials under the
 * project's `gitAuthMode` (a signer context for the bridge), the pull request step runs as the
 * owner's Sealant principal, and every landing is audited, whatever its outcome.
 *
 * The caller has already decided that the owner is the one landing; `Landing.land` checks it
 * again.
 */

export interface OwnerLandingInput {
  readonly session: Session;
  readonly project: Project;
  /** The change's owner (`changeOwnerOfWorktree`), who lands: the caller has checked it. */
  readonly ownerUserId: string;
  readonly trigger: LandingTrigger;
  /** Where the pull request description's links point; null writes none. */
  readonly webOrigin: string | null;
  /** The branch each is pushed to; absent or null keeps each one's own. */
  readonly branch?: string | null;
  /** False pushes only; absent opens or updates the pull request. */
  readonly pullRequest?: boolean;
  /** The owner's own title; absent or null opens with the session's label. */
  readonly title?: string | null;
}

/** A repository the owner picked in the Land dialog, with what they set for it. */
export interface RepositoryPick {
  readonly changeId: ChangeId;
  readonly title: string | null;
  /** Null names the issue as Mend would. */
  readonly relation: IssueRelation | null;
}

export interface WorktreeLandingInput extends OwnerLandingInput {
  /** Absent lands every repository with a change. */
  readonly repositories?: ReadonlyArray<RepositoryPick>;
}

/** How one repository's landing went: it ran, or it did not start. */
export interface RepositoryLanding {
  /** Null in a worktree of one repository. */
  readonly name: string | null;
  readonly changeId: ChangeId;
  readonly result: Result.Result<LandingReport, LandingNotStartedError>;
}

export class OwnerLanding extends Context.Service<
  OwnerLanding,
  {
    /**
     * Land each repository of the session's worktree on its own (docs/adr/0032, "Landing across
     * repositories"), in the project's order: one that fails stops no other, and each pull request
     * names the others. Fails only when there is nothing to land at all. In a worktree of one it is
     * `land`.
     */
    readonly landWorktree: (
      input: WorktreeLandingInput,
    ) => Effect.Effect<ReadonlyArray<RepositoryLanding>, LandingNotStartedError>;
  }
>()("@mend/api-server/OwnerLanding") {
  static readonly layer: Layer.Layer<
    OwnerLanding,
    never,
    | AgentBridge
    | AuditEventsRepo
    | Landing
    | MendKeys
    | ProjectAccess
    | ProjectRepositories
    | SourcePolicy
    | LandingPullRequests
    | WorktreeChangesRepo
    | ChangeLandingsRepo
    | WorktreeReads
    | ChangeActions
    | ConversationItemsRepo
    | LinearRepo
    | ProjectSettingsRepo
    | SessionListsRepo
    | WorktreesRepo
  > = Layer.effect(
    OwnerLanding,
    Effect.gen(function* () {
      const landing = yield* Landing;
      const projectRepositories = yield* ProjectRepositories;
      // What the push and the audit read, captured once so a landing needs nothing more.
      const context = yield* capturedServices<
        | AgentBridge
        | AuditEventsRepo
        | MendKeys
        | ProjectAccess
        | SourcePolicy
        | ConversationItemsRepo
        | LinearRepo
        | ProjectSettingsRepo
        | SessionListsRepo
        | WorktreesRepo
      >();
      const pullRequests = yield* LandingPullRequests;
      const changes = yield* WorktreeChangesRepo;
      const landings = yield* ChangeLandingsRepo;
      const reads = yield* WorktreeReads;
      const changeActions = yield* ChangeActions;

      /** One repository, with what sets it apart from the others of its worktree. */
      const landOne = Effect.fnUntraced(function* (
        input: OwnerLandingInput,
        repository: ProjectRepository,
        across: Pick<LandInput, "changeId" | "together" | "issue">,
      ) {
        const { session, project, ownerUserId } = input;
        const pushTarget = yield* landingPushFor(repository, ownerUserId);
        const report = yield* withSignerContext(
          repository.gitAuthMode,
          ownerUserId,
          `land ${session.label ?? session.id} → origin`,
          landing.land({
            sessionId: session.id,
            actorUserId: ownerUserId,
            trigger: input.trigger,
            remoteBranch: input.branch ?? null,
            pullRequest: input.pullRequest ?? true,
            title: input.title ?? null,
            body: null,
            webOrigin: input.webOrigin,
            pushTarget,
            ...across,
          }),
        ).pipe(asSealantUser(ownerUserId));
        yield* auditLanding(report.landing, project.organizationId, ownerUserId);
        return report;
      });

      /** Whether a repository has anything a landing could push. One Mend can't read may. */
      const holdsWork = (projectId: ProjectId, each: RepositoryChange) =>
        Effect.gen(function* () {
          const landed = (yield* landings.listForChange(each.change.id)).some(
            ({ pushedSha }) => pushedSha !== null,
          );
          if (landed) return true;
          return yield* reads
            .changedFiles(projectId, each.change.worktreeId, each.change.baseSha)
            .pipe(
              Effect.map(({ value }) => value.length > 0),
              Effect.orElseSucceed(() => true),
            );
        });

      const landWorktree = Effect.fn("OwnerLanding.landWorktree")(function* (
        input: WorktreeLandingInput,
      ) {
        const { session, project, repositories } = input;
        const across = yield* changes.acrossWorktree(session.worktreeId);
        if (!across.some(({ name }) => name !== null)) {
          const report = yield* landOne(input, yield* projectRepositories.ofProject(project), {});
          return [
            { name: null, changeId: report.landing.changeId, result: Result.succeed(report) },
          ] satisfies ReadonlyArray<RepositoryLanding>;
        }
        const picks =
          repositories === undefined
            ? null
            : new Map(repositories.map((pick) => [pick.changeId, pick]));
        const asked = across.filter(({ change }) => picks === null || picks.has(change.id));
        // What each holds is read as its files are now, not as of the last capture.
        yield* changeActions
          .flushCaptures(session.id, "landing a worktree")
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));
        const issue = yield* worktreeIssueOf({
          projectId: project.id,
          worktreeId: across[0]?.change.worktreeId ?? session.worktreeId,
        });
        const togetherId = crypto.randomUUID();
        const landed: Array<RepositoryLanding> = [];
        const described = new Map<ChangeId, ReadonlyArray<string>>();
        let moment: number | null = null;
        for (const each of asked) {
          const { change, name } = each;
          if (!(yield* holdsWork(project.id, each))) {
            // Nobody asked for this one by name: it has nothing to say.
            if (picks === null) continue;
            landed.push({
              name,
              changeId: change.id,
              result: Result.fail(
                new LandingNotStartedError({
                  reason: "no-change",
                  message: "landing not started · the repository has no change",
                }),
              ),
            });
            continue;
          }
          const pick = picks?.get(change.id);
          // Read again for each: "Fixes" goes in the first pull request that opened, and one before
          // this may just have failed to.
          const histories = yield* Effect.forEach(across, (other) =>
            landings.listForChange(other.change.id).pipe(
              Effect.map((history) => ({
                changeId: other.change.id,
                landings: history,
                lands: other.change.id === change.id,
              })),
            ),
          );
          const relation =
            issue === null
              ? null
              : (pick?.relation ?? issueRelations(histories, issue).get(change.id) ?? "part-of");
          const result: RepositoryLanding["result"] = yield* landOne(
            { ...input, title: pick?.title ?? input.title ?? null },
            yield* projectRepositories.ofWorktree(change.worktreeId),
            {
              changeId: change.id,
              together: { id: togetherId, moment },
              issue: issue === null || relation === null ? null : { key: issue, relation },
            },
          ).pipe(Effect.result);
          landed.push({ name, changeId: change.id, result });
          if (Result.isFailure(result)) continue;
          moment ??= result.success.moment;
          const step = result.success.pullRequest._tag;
          if (step === "opened" || step === "updated") {
            described.set(change.id, result.success.siblings);
          }
        }
        const first = asked[0];
        if (landed.length === 0 || first === undefined) {
          return yield* new LandingNotStartedError({
            reason: "no-change",
            message: "landing not started · no repository has a change",
          });
        }
        yield* pullRequests.linkSiblings({ changeId: first.change.id, described });
        return landed;
      });

      return {
        landWorktree: (input: WorktreeLandingInput) =>
          landWorktree(input).pipe(Effect.provideContext(context)),
      };
    }),
  );
}
