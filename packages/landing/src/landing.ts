import {
  ChangeLandingsRepo,
  RemovalFencesRepo,
  whileAdmittedOrRefused,
  ChangeToursRepo,
  type LandingResult,
  ProjectRepositories,
  ProjectsRepo,
  SessionGitOpsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SessionListsRepo,
  UsersRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import type { ChangeId, ChangeLandingId, SessionId, Sha, WorktreeId } from "@mend/domain";
import type { WorktreeGitRefused, ProjectRepository } from "@mend/domain/workbench";
import {
  agentPushedBranches,
  type ChangeLanding,
  type Checkpoint,
  forkPullRequestReason,
  isLiveProcess,
  isOneOffLanding,
  nextLandingBranch,
  openForkPullRequest,
  pullRequestToUpdate,
  setOrdinalOf,
  type CheckpointTrigger,
  type LandedIssue,
  type LandedPullRequest,
  type LandingTrigger,
  type PullRequestMediaReport,
  type Project,
  type Session,
  type Worktree,
} from "@mend/domain/workbench";
import type {
  GitRemoteEnvironment,
  BundleEmptyError,
  BundleTooLargeError,
  ChangeBundle,
  DiffFileFact,
  LandingAuthor,
  Pushed,
  PushRefusedError,
  RemoteBranchState,
} from "@mend/store";
import { Clock, Effect, Layer, Result, Schema } from "effect";
import * as Context from "effect/Context";

import { acrossWorktreeOf, siblingReferences, wentTo } from "./across.ts";
import {
  describedFileOf,
  describePullRequest,
  landingCommitMessage,
  pullRequestTitle,
} from "./description.ts";
import { pullRequestNumbersIn } from "./gh.ts";
import { missingWords } from "./git-words.ts";
import { pullRequestAvailability, pullRequestBase } from "./github.ts";
import { PullRequests, PullRequestStepError } from "./pull-requests.ts";

/**
 * Landing a change (docs/adr/0007-landing.md, "One action: land"): take a checkpoint, commit what
 * the agent left uncommitted, push the branch to origin, and open or update the pull request,
 * stopping at the first step that fails. Every attempt that starts is recorded as a
 * `change_landings` row with its outcome and, when it did not finish, the words of whatever
 * stopped it. Nothing retries.
 *
 * Only the change's owner lands (`Worktree.changeOwnerUserId`: the owner of the worktree's first session), not
 * whoever owns the session that asked: the push signs with their key, Mend's commit is theirs, and
 * the pull request speaks as them on GitHub. Callers that serve other people refuse before
 * calling here, and `land` checks again.
 */

// ─── The git half, per store kind ───────────────────────────────────────────

/** A step of the git half that did not finish, in git's words or the remote's. */
export class LandingStepError extends Schema.TaggedError<LandingStepError>()("LandingStepError", {
  step: Schema.Literals(["checkpoint", "commit", "push", "files", "probe", "bundle"]),
  message: Schema.String,
}) {}

/** Where a change lives: its project, the repository it lands to, and its worktree. */
export interface LandingPlace {
  readonly project: Project;
  readonly repository: ProjectRepository;
  readonly worktree: Worktree;
}

/** What a landing acts on, resolved once. */
export interface LandingScope extends LandingPlace {
  readonly session: Session;
}

/**
 * Steps 1 to 3, where the worktree's authority is: the project store for a co-located session,
 * the runner cache for a capture-backed one (ADR 0002). Each runs on the host, never in an
 * executor.
 */
export class LandingGit extends Context.Service<
  LandingGit,
  {
    /** The engine orders a whole landing against explicit worktree Git actions. */
    readonly withMutation?: <A, E, R>(
      id: WorktreeId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | WorktreeGitRefused, R>;
    /**
     * Step 1: a checkpoint of what the worktree holds now, with the agent's branch head as the
     * checkpoint saw it (H), which step 2 parents on. The branch itself is never moved.
     */
    readonly checkpoint: (
      scope: LandingScope,
      trigger: CheckpointTrigger,
      /**
       * The moment (a checkpoint's set ordinal) the worktree's other repositories just landed at:
       * this one lands what it held then, unless it has moved on since.
       */
      moment?: number,
    ) => Effect.Effect<
      { readonly checkpoint: Checkpoint; readonly agentHead: Sha },
      LandingStepError
    >;
    /**
     * The latest checkpoint the worktree already has, and the agent's head as of it, without
     * taking one: what someone other than the change's owner pulls, so pulling adds nothing to
     * the owner's record. Null when the worktree has no checkpoint yet.
     */
    readonly latest: (
      scope: LandingScope,
    ) => Effect.Effect<
      { readonly checkpoint: Checkpoint | null; readonly agentHead: Sha },
      LandingStepError
    >;
    /**
     * Step 2: Mend's commit of the checkpoint's tree, by the change's owner, parented on the last
     * landing (L) and the agent's head (H) by `planLanding`, and kept under
     * `refs/mend/landed/<worktree>`. `head` is what step 3 pushes; `commitSha` is null when an
     * existing commit already is what lands; `nothingNew` says the last landing already pushed it.
     */
    readonly commit: (
      scope: LandingScope,
      input: {
        readonly checkpoint: Checkpoint;
        readonly agentHead: Sha;
        readonly lastLanded: Sha | null;
        readonly author: LandingAuthor;
        readonly message: string;
        /**
         * Keep the head under `refs/mend/landed/<worktree>` (a landing). False keeps nothing: a
         * bundle's commit lives only in the bundle.
         */
        readonly keep: boolean;
      },
    ) => Effect.Effect<
      {
        readonly head: Sha;
        readonly commitSha: Sha | null;
        readonly nothingNew: boolean;
      },
      LandingStepError
    >;
    /** Step 3: a fast-forward-only push; a refusal is typed and in the remote's words. */
    readonly push: (
      scope: LandingScope,
      input: LandingPushTarget & {
        readonly sha: Sha;
        readonly remoteBranch: string;
      },
    ) => Effect.Effect<Pushed, PushRefusedError | LandingStepError>;
    /** The landed range's files with their line counts, for the description. */
    readonly changedFiles: (
      place: LandingPlace,
      input: { readonly base: Sha; readonly head: Sha },
    ) => Effect.Effect<ReadonlyArray<DiffFileFact>, LandingStepError>;
    /**
     * Origin's branch against a landed commit, as a fetch observes it: "origin has moved" and
     * "the landed commit is on origin". Nothing is written to the store or the cache.
     */
    readonly probe: (
      place: LandingPlace,
      input: {
        readonly sha: Sha;
        readonly remoteBranch: string;
        readonly remoteEnv: GitRemoteEnvironment;
      },
    ) => Effect.Effect<RemoteBranchState, LandingStepError>;
    /**
     * The `mend pull` bundle of `base..tip`, naming the branch, without what `have` (the
     * recipient's last pull) reaches; refused over the limit.
     */
    readonly bundle: (
      scope: LandingScope,
      input: {
        readonly base: Sha;
        readonly tip: Sha;
        readonly branch: string;
        readonly limitBytes: number;
        readonly have?: Sha;
        /** The selected historical snapshot; captured adapters restore only its retained objects. */
        readonly checkpoint?: Checkpoint;
      },
    ) => Effect.Effect<ChangeBundle, LandingStepError | BundleTooLargeError | BundleEmptyError>;
    /**
     * Whether the store holds `sha` as a commit on `base`: a commit an earlier `mend pull` carried,
     * which the next one builds on. False when it is not there, or no longer is.
     */
    readonly holds: (
      scope: LandingScope,
      input: {
        readonly sha: Sha;
        readonly base: Sha;
        readonly checkpoint?: Checkpoint;
      },
    ) => Effect.Effect<boolean>;
  }
>()("@mend/landing/LandingGit") {}

// ─── The tour a landing asks for ────────────────────────────────────────────

/**
 * Asks for a change's review tour when a landing opens or updates its pull request and finds
 * none (docs/adr/0007-landing.md, "The pull request's description"). The landing does not wait:
 * the pull request opens with the file list, and `LandingDescriptions` writes the tour in once it
 * completes. Asking while a tour is queued or composing for the change asks once; the tour reads
 * the change as it is when it runs. Never fails a landing.
 */
export class TourRequests extends Context.Service<
  TourRequests,
  {
    /** `requestedBy` is the lander, whose login pays for the tour. */
    readonly request: (input: {
      readonly changeId: ChangeId;
      readonly requestedBy: string;
    }) => Effect.Effect<void>;
  }
>()("@mend/landing/TourRequests") {}

// ─── The service ────────────────────────────────────────────────────────────

/** Why a landing did not start. Nothing is recorded: no attempt was made. */
export class LandingNotStartedError extends Schema.TaggedError<LandingNotStartedError>()(
  "LandingNotStartedError",
  {
    reason: Schema.Literals([
      "not-found",
      "worktree-held",
      "no-owner",
      "not-owner",
      "no-change",
      /** The branch named is the project's default branch or the pull request's base. */
      "branch",
      /** The worktree and the agent's branch hold nothing the last landing did not push. */
      "nothing-new",
    ]),
    message: Schema.String,
  },
) {}

/** A push's operand and credential preparation, selected together for this landing only. */
export interface LandingPushTarget {
  /** Omitted to retain the adapter's origin operand, including a named remote's push URLs. */
  readonly remote?: string;
  readonly remoteEnv: GitRemoteEnvironment;
}

/** An owner's publication request, with credential preparation deferred until the push. */
export interface LandInput {
  readonly sessionId: SessionId;
  /**
   * Which repository's change of the session's worktree (docs/adr/0032); absent is the first's, the
   * only one in a worktree of one.
   */
  readonly changeId?: ChangeId;
  /** Landing this repository together with others of its worktree. */
  readonly together?: {
    readonly id: string;
    /** The moment the ones before it landed at (`LandingReport.moment`); null for the first. */
    readonly moment: number | null;
  };
  /** The Linear issue its pull request names. Absent keeps what the last landing said. */
  readonly issue?: LandedIssue | null;
  /** Who asked. Only the change's owner lands. */
  readonly actorUserId: string;
  readonly trigger: LandingTrigger;
  /**
   * The branch on origin. Null keeps the branch the change last pushed to, else the session's.
   * Never the project's default branch or the pull request's base.
   */
  readonly remoteBranch: string | null;
  /** False skips step 4, as `mend land --no-pr` does. */
  readonly pullRequest: boolean;
  /** The owner's own title. Null opens with the session's label and keeps a title edited since. */
  readonly title: string | null;
  /**
   * The owner's own words for the description, written above Mend's section in place of
   * whatever sat outside it. Null keeps what people wrote on GitHub and replaces only the
   * section.
   */
  readonly body: string | null;
  /** The web origin the description's and the commit's links are built from; null writes none. */
  readonly webOrigin: string | null;
  /**
   * The destination and authentication for step 3, pinned by the caller's source policy.
   * Resolved only after owner authorization and only when the landing reaches the push.
   */
  readonly pushTarget: Effect.Effect<LandingPushTarget, LandingStepError>;
}

/** How step 4 went, beside the recorded row. */
export type PullRequestStep =
  | {
      readonly _tag: "opened";
      readonly pullRequest: LandedPullRequest;
      readonly media?: PullRequestMediaReport;
    }
  | {
      readonly _tag: "updated";
      readonly pullRequest: LandedPullRequest;
      readonly media?: PullRequestMediaReport;
    }
  /** The owner turned it off for this landing. */
  | { readonly _tag: "off" }
  /** Origin is not on GitHub, or the project has none. */
  | { readonly _tag: "unavailable"; readonly reason: string }
  | { readonly _tag: "failed"; readonly message: string }
  /** An earlier step stopped the landing. */
  | { readonly _tag: "not-reached" };

export interface LandingReport {
  readonly landing: ChangeLanding;
  readonly pullRequest: PullRequestStep;
  /** The set ordinal of the checkpoint it landed; null when it took none. */
  readonly moment: number | null;
  /** The worktree's other pull requests, as this one's body names them. */
  readonly siblings: ReadonlyArray<string>;
}

/** A look for a pull request opened outside Mend ("Pull requests opened outside Mend"). */
export interface AdoptInput {
  readonly changeId: ChangeId;
  /**
   * A check nobody asked for (after the agent pushed, when its turn ended): `gh` runs only in a
   * live workspace of the owner's, and nothing is asked when the change has no commit of the
   * agent's and no push. False is the owner's "Check GitHub", which may use a short-lived
   * workspace.
   */
  readonly background: boolean;
  /**
   * A turn that ran `gh pr create`: the pull request URLs it named and when it started
   * (`pullRequestUrlsOpenedIn`). Those are looked at first, and the look runs even when nothing
   * the agent committed or pushed reached Mend yet. Absent for every other look.
   */
  readonly openedInTurn?: {
    readonly urls: ReadonlyArray<string>;
    readonly since: Date;
  };
}

/** What the look came to. Only `adopted` records a row; `observed` refreshed an existing one. */
export type Adoption =
  | { readonly _tag: "adopted"; readonly landing: ChangeLanding }
  | { readonly _tag: "observed"; readonly landing: ChangeLanding }
  | { readonly _tag: "none" }
  | { readonly _tag: "skipped"; readonly reason: string };

/** A `mend pull` bundle of a session's change (docs/adr/0007-landing.md, "Pulling a change"). */
export interface BundleChangeInput {
  readonly sessionId: SessionId;
  /**
   * Who asked. Only the change's owner gets a fresh checkpoint; anyone else the latest one. The
   * commit Mend writes for leftovers is by the change's owner, or by the asker when it has none.
   */
  readonly actorUserId: string;
  readonly webOrigin: string | null;
  /** The largest bundle handed back; a larger one is refused with its size. */
  readonly limitBytes: number;
  /**
   * The commit the asker's clone pulled last for this change. When the store still holds it,
   * Mend's commit builds on it as a landing builds on the last one, so the pull fast-forwards.
   */
  readonly onto?: Sha;
}

/** A `mend pull` bundle, and the earlier pull it builds on when it does. */
export interface PullBundle extends ChangeBundle {
  readonly onto: Sha | null;
}

/** Landing a change and pulling it: the git half and the record of each attempt. */
export interface LandingShape {
  readonly land: (input: LandInput) => Effect.Effect<LandingReport, LandingNotStartedError>;
  /**
   * Commit the leftovers exactly as a landing's step 2 does, without pushing, and bundle the
   * commits from the session's base to that head. No side effects on the owner's history: no
   * branch moves, no ref is written, and only the change's owner gets a checkpoint taken; anyone
   * else gets the latest one that exists. Nothing is recorded as a landing.
   */
  readonly bundle: (
    input: BundleChangeInput,
  ) => Effect.Effect<
    PullBundle,
    LandingNotStartedError | LandingStepError | BundleTooLargeError | BundleEmptyError
  >;
}

/** The change's pull request on GitHub: refreshed on request, or adopted when opened outside Mend. */
export interface LandingPullRequestsShape {
  /**
   * Ask `gh` for the landing's pull request now and record what it said. A landing with no pull
   * request comes back unchanged.
   */
  readonly refreshPullRequest: (
    landingId: ChangeLandingId,
  ) => Effect.Effect<ChangeLanding, LandingNotStartedError | PullRequestStepError>;
  /**
   * Look for a pull request someone opened outside Mend for the change (the agent, through
   * `gh`, or a person) and record it as the change's pull request, so the next landing updates
   * it instead of opening a second one. The lookup is `gh` as the change's owner: the change's
   * branch and every branch the agent pushed, on origin only, then any pull request that holds
   * the agent's head commit, a fork's included. A pull request already recorded has its state
   * refreshed instead.
   */
  readonly adoptPullRequest: (
    input: AdoptInput,
  ) => Effect.Effect<Adoption, LandingNotStartedError | PullRequestStepError>;
  /**
   * Bring the line naming the other pull requests up to date in each open pull request of the
   * change's worktree, touching nothing else in them (docs/adr/0032). `described` were just written
   * with these very siblings and are left alone. One that can't be updated is logged: the next
   * landing says it again.
   */
  readonly linkSiblings: (input: {
    readonly changeId: ChangeId;
    readonly described: ReadonlyMap<ChangeId, ReadonlyArray<string>>;
  }) => Effect.Effect<void>;
}

// ─── Links ──────────────────────────────────────────────────────────────────

const originOf = (webOrigin: string) => webOrigin.replace(/\/+$/, "");

export const sessionLink = (webOrigin: string, sessionId: string): string =>
  `${originOf(webOrigin)}/sessions/${encodeURIComponent(sessionId)}`;

export const reviewLink = (webOrigin: string, changeId: string): string =>
  `${originOf(webOrigin)}/changes/${encodeURIComponent(changeId)}`;

/** The session page lists its checkpoints; the fragment names the landed one. */
export const checkpointLink = (webOrigin: string, sessionId: string, ordinal: number): string =>
  `${sessionLink(webOrigin, sessionId)}#checkpoint-${ordinal}`;

/** The description's links back to Mend; none without a web origin to build them from. */
export const linksOf = (
  webOrigin: string | null,
  sessionId: string,
  changeId: string,
  ordinal: number,
) =>
  webOrigin === null
    ? { session: null, review: null, checkpoint: null }
    : {
        session: sessionLink(webOrigin, sessionId),
        review: reviewLink(webOrigin, changeId),
        checkpoint: checkpointLink(webOrigin, sessionId, ordinal),
      };

// ─── Live ───────────────────────────────────────────────────────────────────

const notStarted = (reason: LandingNotStartedError["reason"], message: string) =>
  new LandingNotStartedError({ reason, message });

const momentOf = (checkpoint: Checkpoint | null): number | null =>
  checkpoint === null ? null : setOrdinalOf(checkpoint);

/** An adoption that did not look, and why. */
const skipped = (reason: string): Adoption => ({ _tag: "skipped", reason });

/** Where the pull request step runs `gh`: the session's workspace only when it is the owner's. */
const workspaceTarget = (session: Session, owner: string) => ({
  ownerUserId: owner,
  sessionId: session.ownerUserId === owner ? session.id : null,
});

/** A diverged refusal says what the probe counted before the remote's own words. */
const refusalWords = (error: PushRefusedError): string =>
  error.reason === "diverged" && error.unseen !== null
    ? `origin has moved · ${error.remoteBranch} has ${error.unseen} ${error.unseen === 1 ? "commit" : "commits"} Mend has not seen · ${error.message}`
    : error.message;

/**
 * The branches the agent pushed itself through the workspace's transport, newest first,
 * across every session of the worktree (`session_git_ops`).
 */
const agentBranchesOf = (
  gitOps: SessionGitOpsRepo["Service"],
  members: ReadonlyArray<Session>,
  /** The repository of a worktree of several; null counts every push. */
  repository: ProjectRepository | null,
) =>
  Effect.gen(function* () {
    const ops = (yield* Effect.forEach(members, (member) => gitOps.listForSession(member.id)))
      .flat()
      .filter((op) => repository === null || wentTo(op, repository))
      .filter((op) => op.kind === "push" && op.exitCode === 0)
      .toSorted((left, right) => right.startedAt.getTime() - left.startedAt.getTime());
    return agentPushedBranches(ops.flatMap((op) => op.refUpdates ?? []));
  });

const makeLanding: Effect.Effect<
  LandingShape,
  never,
  | RemovalFencesRepo
  | WorktreesRepo
  | WorktreeChangesRepo
  | ChangeLandingsRepo
  | ChangeToursRepo
  | UsersRepo
  | SessionGitOpsRepo
  | LandingGit
  | PullRequests
  | TourRequests
  | SessionListsRepo
  | SessionsRepo
  | ProjectsRepo
  | ProjectRepositories
> = Effect.gen(function* () {
  const sessions = yield* SessionsRepo;
  const sessionLists = yield* SessionListsRepo;
  const admissions = yield* RemovalFencesRepo;
  const projects = yield* ProjectsRepo;
  const projectRepositories = yield* ProjectRepositories;
  const worktrees = yield* WorktreesRepo;
  const changes = yield* WorktreeChangesRepo;
  const landings = yield* ChangeLandingsRepo;
  const tours = yield* ChangeToursRepo;
  const users = yield* UsersRepo;
  const git = yield* LandingGit;
  const pullRequests = yield* PullRequests;
  const tourRequests = yield* TourRequests;
  const gitOps = yield* SessionGitOpsRepo;

  const scopeOf = (sessionId: SessionId, changeId?: ChangeId) =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId);
      const project = yield* projects.byId(session.projectId);
      if (changeId !== undefined) {
        const across = yield* changes.acrossWorktree(session.worktreeId);
        const own = across.find((each) => each.change.id === changeId);
        if (own === undefined) {
          return yield* notStarted("not-found", "landing not started · not this worktree's change");
        }
        const worktree = yield* worktrees.byId(own.change.worktreeId);
        const repository = yield* projectRepositories.ofWorktree(worktree.id);
        return { session, project, repository, worktree } satisfies LandingScope;
      }
      const repository = yield* projectRepositories.ofProject(project);
      const worktree = yield* worktrees.byId(session.worktreeId);
      return { session, project, repository, worktree } satisfies LandingScope;
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("landing: the session's records could not be read").pipe(
          Effect.annotateLogs({ sessionId, error: error._tag }),
        ),
      ),
      Effect.mapError((error) =>
        error._tag === "LandingNotStartedError"
          ? error
          : notStarted("not-found", `landing not started · ${missingWords(error._tag)}`),
      ),
    );

  /** Step 2: the checkpoint's tree as the owner's commit on the branch head, when it differs. */
  const commitWork = (
    scope: LandingScope,
    input: {
      readonly checkpoint: Checkpoint;
      readonly agentHead: Sha;
      readonly lastLanded: Sha | null;
      readonly keep: boolean;
      readonly authorUserId: string;
      readonly tourSummary: string | null;
      readonly sessionUrl: string | null;
    },
  ) =>
    Effect.gen(function* () {
      const author = yield* users.byId(input.authorUserId);
      if (author === null) {
        return yield* new LandingStepError({
          step: "commit",
          message: "the owner's account no longer exists",
        });
      }
      return yield* git.commit(scope, {
        checkpoint: input.checkpoint,
        agentHead: input.agentHead,
        lastLanded: input.lastLanded,
        keep: input.keep,
        author: { name: author.name, email: author.email },
        message: landingCommitMessage({
          tourSummary: input.tourSummary,
          label: scope.session.label,
          sessionId: scope.session.id,
          sessionUrl: input.sessionUrl,
        }),
      });
    });

  const land = Effect.fn("Landing.land")(function* (input: LandInput) {
    const scope = yield* scopeOf(input.sessionId, input.changeId);
    const { session, project, repository, worktree } = scope;
    // The change's owner, not the calling session's: a teammate who started a session in
    // this worktree, or steers one under shared control, never lands it.
    const owner = worktree.changeOwnerUserId;
    if (owner === null) {
      return yield* notStarted("no-owner", "landing not started · the change has no owner");
    }
    if (owner !== input.actorUserId) {
      return yield* notStarted(
        "not-owner",
        "landing not started · only the change's owner lands it",
      );
    }
    const change = yield* changes.byWorktree(worktree.id);
    if (change === null) {
      return yield* notStarted("no-change", "landing not started · the session has no change");
    }
    const across = yield* acrossWorktreeOf({ changes, landings }, change);
    const history = yield* landings.listForChange(change.id);
    // The issue its pull request names, once anything said it does.
    const issue =
      input.issue === undefined
        ? (history.find((landing) => landing.issue !== null)?.issue ?? null)
        : input.issue;
    const siblings = siblingReferences(across);
    const worktreeSection = across.name === null ? {} : { worktree: { siblings, issue } };
    // L: what the change's last landing pushed. A landing that pushed nothing (an adoption
    // included) leaves no commit to build on.
    const lastPush = history.find((landing) => landing.pushedSha !== null);
    const base = pullRequestBase(worktree.baseRef, repository.defaultBranch);
    // The branch: the owner's, the last ordinary landing's (never a one-off's), the agent's own
    // push, the change's pull request's head on origin, else the worktree's.
    const remoteBranch = nextLandingBranch({
      requested: input.remoteBranch,
      landings: history,
      agentBranches: yield* agentBranchesOf(
        gitOps,
        yield* sessionLists.listForWorktree(across.lead.worktreeId),
        across.name === null ? null : repository,
      ),
      worktreeBranch: worktree.branch,
      protectedBranches: [repository.defaultBranch, base],
    });
    if (remoteBranch === repository.defaultBranch || remoteBranch === base) {
      const which =
        remoteBranch === repository.defaultBranch
          ? "the project's default branch"
          : "the pull request's base";
      return yield* notStarted(
        "branch",
        `landing not started · ${remoteBranch} is ${which} · name another branch`,
      );
    }

    const finish = (
      checkpoint: Checkpoint | null,
      commitSha: Sha | null,
      result: LandingResult,
      pullRequest: PullRequestStep,
    ) =>
      landings
        .record({
          changeId: change.id,
          sessionId: session.id,
          projectId: project.id,
          checkpoint:
            checkpoint === null
              ? null
              : { id: checkpoint.id, ref: checkpoint.ref, sha: checkpoint.sha },
          commitSha,
          remoteBranch,
          oneOff: isOneOffLanding({
            requestedBranch: input.remoteBranch,
            pullRequest: input.pullRequest,
          }),
          trigger: input.trigger,
          userId: owner,
          togetherId: input.together?.id ?? null,
          issue: across.name === null ? null : issue,
          result,
        })
        .pipe(
          Effect.map(
            (landing): LandingReport => ({
              landing,
              pullRequest,
              moment: momentOf(checkpoint),
              siblings,
            }),
          ),
        );
    const failed = (checkpoint: Checkpoint | null, commitSha: Sha | null, message: string) =>
      finish(
        checkpoint,
        commitSha,
        { outcome: "failed", pushedSha: null, message },
        { _tag: "not-reached" },
      );

    // 1. Checkpoint: what the worktree holds now, as a recorded object.
    const taken = yield* git
      .checkpoint(
        scope,
        input.trigger === "manual" ? "user-mark" : "turn-boundary",
        input.together?.moment ?? undefined,
      )
      .pipe(Effect.result);
    if (Result.isFailure(taken)) return yield* failed(null, null, taken.failure.message);
    const { checkpoint, agentHead } = taken.success;

    // 2. Commit what the agent left uncommitted, as the owner.
    const tour = yield* tours.byChange(across.lead.changeId);
    const links = linksOf(input.webOrigin, session.id, change.id, checkpoint.ordinal);
    const committed = yield* commitWork(scope, {
      checkpoint,
      agentHead,
      lastLanded: lastPush?.pushedSha ?? null,
      keep: true,
      authorUserId: owner,
      tourSummary: tour?.summary ?? null,
      sessionUrl: links.session,
    }).pipe(Effect.result);
    if (Result.isFailure(committed)) {
      return yield* failed(checkpoint, null, committed.failure.message);
    }
    const { head, commitSha, nothingNew } = committed.success;
    const titleGiven = input.title !== null && input.title.trim() !== "";
    // Nothing new since a landing to this branch that finished what is asked now: no push, no
    // row. A landing whose pull request step failed, or one asked to open a pull request or
    // retitle it, goes on, and so does one to a branch a one-off push to another left behind.
    const latest = history.find((landing) => landing.remoteBranch === remoteBranch);
    const wantsPullRequest =
      input.pullRequest && pullRequestAvailability(repository.originUrl).available;
    const mediaAvailability = pullRequestAvailability(repository.originUrl);
    const mediaItems =
      wantsPullRequest && mediaAvailability.available
        ? yield* pullRequests
            .proofItems(change.id, mediaAvailability.repository)
            .pipe(Effect.orElseSucceed(() => []))
        : [];
    if (
      nothingNew &&
      !titleGiven &&
      input.body === null &&
      latest !== undefined &&
      latest.pushedSha === head &&
      (latest.outcome === "pull-request" || (latest.outcome === "pushed" && !wantsPullRequest))
    ) {
      if (
        wantsPullRequest &&
        mediaAvailability.available &&
        latest.pullRequest !== null &&
        latest.pullRequest.state === "open" &&
        !latest.pullRequestCrossRepository &&
        mediaItems.some(
          (item) =>
            ("missing" in item.ref && item.ref.missing === "upload pending") ||
            (item.createdAt !== undefined &&
              Date.parse(item.createdAt) > latest.createdAt.getTime()),
        )
      ) {
        const ordinal =
          latest.checkpointId === null
            ? null
            : Number(latest.checkpointRef?.split("/").at(-1)) || null;
        const media = yield* pullRequests.attachProof({
          changeId: change.id,
          repository: mediaAvailability.repository,
          target: workspaceTarget(session, owner),
          number: latest.pullRequest.number,
          checkpointOrdinal: ordinal,
          section: describePullRequest({
            tour: tour === null ? null : { summary: tour.summary, approach: tour.approach },
            files: yield* git.changedFiles(scope, { base: worktree.baseSha, head }).pipe(
              Effect.map((facts) => facts.map(describedFileOf)),
              Effect.orElseSucceed(() => null),
            ),
            checks: [],
            checkpoint: ordinal === null ? null : { ordinal, sha: latest.checkpointSha ?? head },
            links: linksOf(input.webOrigin, session.id, change.id, ordinal ?? 0),
            media: mediaItems,
            ...worktreeSection,
          }),
        });
        return {
          landing: latest,
          pullRequest: {
            _tag: "updated",
            pullRequest: latest.pullRequest,
            media,
          },
          moment: momentOf(checkpoint),
          siblings,
        } satisfies LandingReport;
      }
      return yield* notStarted(
        "nothing-new",
        "landing not started · nothing new since the last landing",
      );
    }

    // 3. Push, fast-forward only.
    const pushed = yield* input.pushTarget.pipe(
      Effect.flatMap((target) => git.push(scope, { sha: head, remoteBranch, ...target })),
      Effect.result,
    );
    if (Result.isFailure(pushed)) {
      const error = pushed.failure;
      return yield* error._tag === "PushRefusedError"
        ? finish(
            checkpoint,
            commitSha,
            { outcome: "refused", message: refusalWords(error) },
            { _tag: "not-reached" },
          )
        : failed(checkpoint, commitSha, error.message);
    }
    const pushedSha = pushed.success.pushedSha;
    const pushedOnly = (step: PullRequestStep) =>
      finish(checkpoint, commitSha, { outcome: "pushed", pushedSha }, step);

    // 4. The pull request, when asked for and origin is on GitHub.
    if (!input.pullRequest) return yield* pushedOnly({ _tag: "off" });
    const availability = pullRequestAvailability(repository.originUrl);
    if (!availability.available) {
      return yield* pushedOnly({
        _tag: "unavailable",
        reason: availability.reason,
      });
    }
    // The change is under review in a pull request from a fork: Mend pushes to origin only,
    // and a second pull request from origin is not what anyone asked for.
    const fork = openForkPullRequest(history);
    if (fork !== null) {
      return yield* pushedOnly({
        _tag: "unavailable",
        reason: forkPullRequestReason(fork),
      });
    }
    const files = yield* git.changedFiles(scope, { base: worktree.baseSha, head: pushedSha }).pipe(
      Effect.map((facts) => facts.map(describedFileOf)),
      Effect.catch((error) =>
        Effect.logWarning("landing: the landed files could not be listed").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            error: error.message,
          }),
          Effect.as(null),
        ),
      ),
    );
    // The recorded pull request on origin, adopted or Mend's own; a closed one leads to a
    // lookup by branch, and a fork's is never updated.
    const previous =
      pullRequestToUpdate(history) ??
      history.find((landing) => landing.pullRequest !== null && !landing.pullRequestCrossRepository)
        ?.pullRequest ??
      null;
    const published = yield* pullRequests
      .publish({
        target: workspaceTarget(session, owner),
        repository: availability.repository,
        head: remoteBranch,
        base,
        title: pullRequestTitle({
          explicit: input.title,
          label: session.label,
          sessionId: session.id,
        }),
        titleGiven,
        body: input.body,
        section: describePullRequest({
          tour: tour === null ? null : { summary: tour.summary, approach: tour.approach },
          files,
          media: mediaItems,
          checks: [],
          checkpoint: { ordinal: checkpoint.ordinal, sha: checkpoint.sha },
          links,
          ...worktreeSection,
        }),
        previous: previous?.number ?? null,
        proof: { changeId: change.id, checkpointOrdinal: checkpoint.ordinal },
      })
      .pipe(Effect.result);
    if (Result.isFailure(published)) {
      const message = published.failure.message;
      return yield* finish(
        checkpoint,
        commitSha,
        { outcome: "failed", pushedSha, message },
        { _tag: "failed", message },
      );
    }
    const { action, pullRequest, media } = published.success;
    // No tour yet: the pull request opened with the file list, and gains the tour when it
    // completes (`LandingDescriptions`).
    if (tour === null) {
      yield* tourRequests.request({ changeId: across.lead.changeId, requestedBy: owner });
    }
    return yield* finish(
      checkpoint,
      commitSha,
      { outcome: "pull-request", pushedSha, pullRequest },
      { _tag: action, pullRequest, media },
    );
  });

  const bundle = Effect.fn("Landing.bundle")(function* (input: BundleChangeInput) {
    const scope = yield* scopeOf(input.sessionId);
    const { session, worktree } = scope;
    const change = yield* changes.byWorktree(worktree.id);
    if (change === null) {
      return yield* notStarted("no-change", "bundle not made · the session has no change");
    }
    const owner = worktree.changeOwnerUserId;
    // Pulling someone's change never adds to their record: only the change's owner gets a
    // checkpoint taken, anyone else the latest one there is.
    const recorded =
      owner !== null && owner === input.actorUserId
        ? yield* git.checkpoint(scope, "user-mark")
        : yield* git.latest(scope);
    const { checkpoint, agentHead } = recorded;
    if (checkpoint === null) {
      return yield* notStarted("no-change", "bundle not made · the worktree has no checkpoint yet");
    }
    // A clone that pulled before has that pull's commit: building on it, as a landing builds on
    // the last landing, makes this pull a fast-forward of the last. A store that no longer holds
    // it (or never did) bundles as for a first pull, and the clone says why it cannot move.
    const onto =
      input.onto !== undefined &&
      (yield* git.holds(scope, {
        sha: input.onto,
        base: worktree.baseSha,
        checkpoint,
      }))
        ? input.onto
        : null;
    const lastPush = (yield* landings.listForChange(change.id)).find(
      (landing) => landing.pushedSha !== null,
    );
    const tour = yield* tours.byChange(change.id);
    const { head } = yield* commitWork(scope, {
      checkpoint,
      agentHead,
      lastLanded: onto ?? lastPush?.pushedSha ?? null,
      keep: false,
      authorUserId: owner ?? input.actorUserId,
      tourSummary: tour?.summary ?? null,
      sessionUrl: linksOf(input.webOrigin, session.id, change.id, checkpoint.ordinal).session,
    });
    const bundled = yield* git.bundle(scope, {
      checkpoint,
      base: worktree.baseSha,
      tip: head,
      branch: worktree.branch,
      limitBytes: input.limitBytes,
      // Nothing new since that pull: the bundle carries its commit again, and the clone stays.
      ...(onto !== null && onto !== head ? { have: onto } : {}),
    });
    return { ...bundled, onto } satisfies PullBundle;
  });

  return {
    land: (input: LandInput) =>
      whileAdmittedOrRefused(
        admissions,
        input.sessionId,
        Effect.gen(function* () {
          if (git.withMutation === undefined) return yield* land(input);
          // The Git actions of a worktree's sessions are ordered on its first checkout.
          const scope = yield* scopeOf(input.sessionId);
          return yield* git
            .withMutation(scope.worktree.id, land(input))
            .pipe(
              Effect.catchTag("WorktreeGitRefused", (error) =>
                Effect.fail(notStarted("worktree-held", error.message)),
              ),
            );
        }),
      ).pipe(
        Effect.catchTags({
          HistoryAdmissionRefusedError: (refusal) =>
            Effect.fail(notStarted("worktree-held", refusal.message)),
          // A removal's mark is the refusal every start answers alike.
          RemovalFencedError: (refusal) => Effect.die(refusal.cause),
        }),
      ),
    bundle,
  };
});

export class Landing extends Context.Service<Landing, LandingShape>()("@mend/landing/Landing") {
  static readonly layer: Layer.Layer<
    Landing,
    never,
    | RemovalFencesRepo
    | WorktreesRepo
    | WorktreeChangesRepo
    | ChangeLandingsRepo
    | ChangeToursRepo
    | UsersRepo
    | SessionGitOpsRepo
    | LandingGit
    | PullRequests
    | TourRequests
    | SessionListsRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Layer.effect(Landing, makeLanding);
}

const makeLandingPullRequests: Effect.Effect<
  LandingPullRequestsShape,
  never,
  | WorktreesRepo
  | WorktreeChangesRepo
  | ChangeLandingsRepo
  | SessionGitOpsRepo
  | PullRequests
  | SessionListsRepo
  | SessionsRepo
  | ProjectRepositories
  | SessionProcessesRepo
> = Effect.gen(function* () {
  const sessions = yield* SessionsRepo;
  const sessionLists = yield* SessionListsRepo;
  const projectRepositories = yield* ProjectRepositories;
  const worktrees = yield* WorktreesRepo;
  const changes = yield* WorktreeChangesRepo;
  const landings = yield* ChangeLandingsRepo;
  const pullRequests = yield* PullRequests;
  const gitOps = yield* SessionGitOpsRepo;
  const processes = yield* SessionProcessesRepo;

  const refreshPullRequest = Effect.fn("LandingPullRequests.refreshPullRequest")(function* (
    landingId: ChangeLandingId,
  ) {
    const landing = yield* landings.byId(landingId);
    if (landing === null) {
      return yield* notStarted("not-found", `no landing ${landingId}`);
    }
    if (landing.pullRequest === null) return landing;
    const repository = yield* changes.byId(landing.changeId).pipe(
      Effect.flatMap((change) => projectRepositories.ofWorktree(change.worktreeId)),
      Effect.mapError(() => notStarted("not-found", `no repository for landing ${landing.id}`)),
    );
    const availability = pullRequestAvailability(repository.originUrl);
    if (!availability.available) {
      return yield* new PullRequestStepError({ message: availability.reason });
    }
    // `gh` speaks as the landing's owner, in the landing session's workspace only when that
    // session is theirs.
    const session =
      landing.sessionId === null
        ? null
        : yield* sessions
            .byId(landing.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    const observed = yield* pullRequests.observe({
      target:
        session === null
          ? { ownerUserId: landing.userId, sessionId: null }
          : workspaceTarget(session, landing.userId),
      repository: availability.repository,
      number: landing.pullRequest.number,
    });
    const updated = yield* landings.observePullRequest(landing.id, observed);
    return updated ?? landing;
  });

  const adoptPullRequest = Effect.fn("LandingPullRequests.adoptPullRequest")(function* (
    input: AdoptInput,
  ) {
    const change = yield* changes
      .byId(input.changeId)
      .pipe(Effect.mapError(() => notStarted("not-found", `no change ${input.changeId}`)));
    const place = yield* Effect.all({
      repository: projectRepositories.ofWorktree(change.worktreeId),
      worktree: worktrees.byId(change.worktreeId),
    }).pipe(
      Effect.mapError((error) =>
        notStarted("not-found", `pull request not looked for · ${error._tag}`),
      ),
    );
    const { repository, worktree } = place;
    const availability = pullRequestAvailability(repository.originUrl);
    if (!availability.available) return skipped(availability.reason);
    const across = yield* acrossWorktreeOf({ changes, landings }, change);
    const members = yield* sessionLists.listForWorktree(across.lead.worktreeId);
    const owner = worktree.changeOwnerUserId;
    if (owner === null) return skipped("the change has no owner");
    const agentBranches = yield* agentBranchesOf(
      gitOps,
      members,
      across.name === null ? null : repository,
    );
    const commit =
      change.headSha !== null && change.headSha !== worktree.baseSha ? change.headSha : null;
    const opened =
      input.openedInTurn === undefined
        ? null
        : {
            numbers: pullRequestNumbersIn(availability.repository, input.openedInTurn.urls),
            since: input.openedInTurn.since,
          };
    // Nothing the agent committed, pushed or named: no pull request of its can exist.
    if (
      input.background &&
      commit === null &&
      agentBranches.length === 0 &&
      (opened === null || opened.numbers.length === 0)
    ) {
      return { _tag: "none" } satisfies Adoption;
    }
    // `gh` speaks as the owner, in a workspace of the owner's own sessions: the newest live
    // one, else (the owner's button) a short-lived one.
    const ownerSessions = members
      .filter((member) => member.ownerUserId === owner)
      .toSorted((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    const liveIds = new Set<string>(
      (yield* processes.listForSessions(ownerSessions.map((member) => member.id)))
        .filter(isLiveProcess)
        .map((process) => process.sessionId),
    );
    const session = ownerSessions.find((member) => liveIds.has(member.id)) ?? null;
    if (session === null && input.background) {
      return skipped("no live workspace of the owner's to ask gh in");
    }
    const base = pullRequestBase(worktree.baseRef, repository.defaultBranch);
    const branches = [...new Set([worktree.branch, ...agentBranches])].filter(
      (branch) => branch !== repository.defaultBranch && branch !== base,
    );
    const found = yield* pullRequests.find({
      target: {
        ownerUserId: owner,
        sessionId: session?.id ?? null,
        liveOnly: input.background,
      },
      repository: availability.repository,
      branches,
      commit,
      opened,
    });
    if (found === null) return { _tag: "none" } satisfies Adoption;
    const pullRequest: LandedPullRequest = {
      number: found.number,
      url: found.url,
      state: found.state,
      title: found.title,
      observedAt: new Date(yield* Clock.currentTimeMillis),
      ...(found.conflict ? { conflict: true } : {}),
    };
    const history = yield* landings.listForChange(change.id);
    const recorded = history.find((landing) => landing.pullRequest?.number === found.number);
    if (recorded !== undefined) {
      const updated = yield* landings.observePullRequest(recorded.id, pullRequest);
      return {
        _tag: "observed",
        landing: updated ?? recorded,
      } satisfies Adoption;
    }
    const landing = yield* landings.record({
      changeId: change.id,
      sessionId: session?.id ?? change.sessionId,
      projectId: change.projectId,
      checkpoint: null,
      commitSha: null,
      remoteBranch: found.headRefName === "" ? worktree.branch : found.headRefName,
      oneOff: false,
      trigger: "adopted",
      userId: owner,
      result: {
        outcome: "adopted",
        pullRequest,
        crossRepository: found.crossRepository,
        headOwner: found.headOwner,
      },
    });
    return { _tag: "adopted", landing } satisfies Adoption;
  });

  const linkSiblings = Effect.fn("LandingPullRequests.linkSiblings")(function* (input: {
    readonly changeId: ChangeId;
    readonly described: ReadonlyMap<ChangeId, ReadonlyArray<string>>;
  }) {
    const change = yield* changes
      .byId(input.changeId)
      .pipe(Effect.catchTag("SessionChangeNotFoundError", () => Effect.succeed(null)));
    if (change === null) return;
    for (const each of yield* changes.acrossWorktree(change.worktreeId)) {
      const siblings = siblingReferences(
        yield* acrossWorktreeOf({ changes, landings }, each.change),
      );
      const landing = (yield* landings.listForChange(each.change.id)).find(
        (candidate) => candidate.pullRequest !== null,
      );
      // Mend writes to a pull request on origin only, never to a fork's.
      if (
        each.name === null ||
        landing === undefined ||
        landing.pullRequest?.state !== "open" ||
        landing.pullRequestCrossRepository ||
        input.described.get(each.change.id)?.join() === siblings.join()
      ) {
        continue;
      }
      const { number } = landing.pullRequest;
      yield* Effect.gen(function* () {
        const repository = yield* projectRepositories.ofWorktree(each.change.worktreeId);
        const availability = pullRequestAvailability(repository.originUrl);
        if (!availability.available) return;
        const session =
          landing.sessionId === null
            ? null
            : yield* sessions
                .byId(landing.sessionId)
                .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        yield* pullRequests.link({
          target:
            session === null
              ? { ownerUserId: landing.userId, sessionId: null }
              : workspaceTarget(session, landing.userId),
          repository: availability.repository,
          number,
          siblings,
        });
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("landing: a pull request does not name its siblings yet", error).pipe(
            Effect.annotateLogs({ changeId: each.change.id, pullRequest: number }),
          ),
        ),
      );
    }
  });

  return { refreshPullRequest, adoptPullRequest, linkSiblings };
});

export class LandingPullRequests extends Context.Service<
  LandingPullRequests,
  LandingPullRequestsShape
>()("@mend/landing/LandingPullRequests") {
  static readonly layer: Layer.Layer<
    LandingPullRequests,
    never,
    | WorktreesRepo
    | WorktreeChangesRepo
    | ChangeLandingsRepo
    | SessionGitOpsRepo
    | PullRequests
    | SessionListsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(LandingPullRequests, makeLandingPullRequests);
}
