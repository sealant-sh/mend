import { ProofArtifactsRepo, PullRequestProofUploadsRepo } from "@mend/db";
import type { ChangeId } from "@mend/domain";
import type { SessionId } from "@mend/domain";
import {
  type LandedPullRequest,
  type PullRequestMediaItem,
  type PullRequestMediaReport,
  withSiblings,
} from "@mend/domain/workbench";
import { BlobStore } from "@mend/store";
import { Clock, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { mergeDescription, ownerDescription } from "./description.ts";
import {
  anyForBranchArgv,
  anyWithCommitArgv,
  createArgv,
  createDirectoryArgv,
  createdUrl,
  editArgv,
  firstOnOrigin,
  ghWords,
  openForBranchArgv,
  parsePullRequest,
  parsePullRequests,
  type PullRequestView,
  removeDirectoryArgv,
  viewArgv,
  writeFileArgv,
} from "./gh.ts";
import type { GitHubRepository } from "./github.ts";
import { makeProofAttachments, type AttachProofInput } from "./proof-attachments.ts";

/**
 * Step 4 of a landing (docs/adr/0007-landing.md, "Where each step runs"): open or update the
 * pull request with `gh`, as the session's owner. The owner's GitHub token exists only on the
 * platform and in the workspaces it builds, so the calls run in a workspace through the SDK's
 * `exec`, and the token never reaches Mend's process or database.
 */

/** The pull request step did not finish: `gh`'s or the platform's own words. */
export class PullRequestStepError extends Schema.TaggedError<PullRequestStepError>()(
  "PullRequestStepError",
  { message: Schema.String },
) {}

/** What one command in the workspace printed. A nonzero exit is a fact, not an error. */
export interface ExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A workspace the pull request step runs `gh` in. */
export interface PullRequestWorkspace {
  /** The session's own live workspace, or a short-lived one made for this call. */
  readonly kind: "session" | "short-lived";
  /** Checked once when this workspace is selected. */
  readonly supportsAttachments: boolean;
  readonly exec: (argv: ReadonlyArray<string>) => Effect.Effect<ExecOutput, PullRequestStepError>;
}

/** Whose GitHub account speaks, and the session whose live workspace to use when it has one. */
export interface PullRequestWorkspaceTarget {
  readonly ownerUserId: string;
  /** Null asks for a short-lived workspace outright. */
  readonly sessionId: SessionId | null;
  /**
   * Only the session's live workspace: no short-lived one is made, and without a live workspace
   * the call fails with `PullRequestStepError`. A background check never starts a workspace.
   */
  readonly liveOnly?: boolean;
}

/**
 * Where `gh` runs: in the session's workspace when its gh authenticates and supports attachments,
 * otherwise in a short-lived workspace for the owner with the GitHub credential and nothing else, destroyed when `use`
 * returns.
 */
export class PullRequestWorkspaces extends Context.Service<
  PullRequestWorkspaces,
  {
    readonly within: <A, E>(
      target: PullRequestWorkspaceTarget,
      use: (workspace: PullRequestWorkspace) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | PullRequestStepError>;
  }
>()("@mend/landing/PullRequestWorkspaces") {}

export interface PublishInput {
  readonly target: PullRequestWorkspaceTarget;
  readonly repository: GitHubRepository;
  /** The pushed branch, without `refs/heads/`. */
  readonly head: string;
  /** The branch the pull request merges into. */
  readonly base: string;
  /** The title a new pull request opens with. */
  readonly title: string;
  /** Whether the owner gave `title` for this landing; only then does an update send it. */
  readonly titleGiven: boolean;
  /** Mend's section of the description, markers included. */
  readonly section: string;
  /**
   * The owner's own words, written above the section in place of the rest of the body. Null
   * keeps what people wrote outside the section.
   */
  readonly body: string | null;
  /** The pull request an earlier landing of this change opened, as recorded. */
  readonly previous: number | null;
  /** Deliver captures in the same workspace as the rest of this PR step. */
  readonly proof?: {
    readonly changeId: ChangeId;
    readonly checkpointOrdinal: number | null;
  };
}

export interface FindInput {
  readonly target: PullRequestWorkspaceTarget;
  readonly repository: GitHubRepository;
  readonly branches: ReadonlyArray<string>;
  readonly commit: string | null;
  /** What a turn that ran `gh pr create` named, and when that turn started; null otherwise. */
  readonly opened: OpenedInTurn | null;
}

/** The pull requests a turn named after it ran `gh pr create` (`pullRequestUrlsOpenedIn`). */
export interface OpenedInTurn {
  /** Of the project's repository only, newest first. */
  readonly numbers: ReadonlyArray<number>;
  readonly since: Date;
}

/** `gh`'s clock and Mend's may disagree by this much. */
const CLOCK_SLACK_MS = 2 * 60_000;

/** Opened since the turn started: a pull request it merely mentioned was opened before. */
const openedSince = (pullRequest: PullRequestView, since: Date): boolean =>
  pullRequest.createdAt !== null &&
  pullRequest.createdAt.getTime() >= since.getTime() - CLOCK_SLACK_MS;

export interface Published {
  readonly action: "opened" | "updated";
  readonly pullRequest: LandedPullRequest;
  readonly workspace: PullRequestWorkspace["kind"];
  readonly media: PullRequestMediaReport;
}

export class PullRequests extends Context.Service<
  PullRequests,
  {
    /** Stored GitHub uploads are reused in landing previews and later section updates. */
    readonly proofItems: (
      changeId: ChangeId,
      repository: GitHubRepository,
    ) => Effect.Effect<ReadonlyArray<PullRequestMediaItem>, PullRequestStepError>;
    /** Delivery failures are reported independently of the already published pull request. */
    readonly attachProof: (input: AttachProofInput) => Effect.Effect<PullRequestMediaReport>;
    /**
     * Open the pull request, or update the open one: the one an earlier landing opened, else one
     * already open from the branch. Only Mend's marked section of the body is replaced.
     */
    readonly publish: (input: PublishInput) => Effect.Effect<Published, PullRequestStepError>;
    /**
     * The pull request for a change, wherever it was opened from (docs/adr/0007-landing.md,
     * "Pull requests opened outside Mend"). Each branch in order, keeping only pull requests
     * whose head is on origin (a fork's branch of the same name is someone else's); then, when a
     * commit is given, any pull request that contains it, a fork's included. Among several, an
     * open one first, then the newest. Null when none is found.
     *
     * Before any of that, the pull requests the agent's turn named after it ran `gh pr create`,
     * newest first: the first `gh` says was opened since the turn started is the one.
     */
    readonly find: (
      input: FindInput,
    ) => Effect.Effect<PullRequestView | null, PullRequestStepError>;
    /**
     * Name `siblings` in the pull request's body as the worktree's others (docs/adr/0032), and
     * change nothing else there; a body that names them already is not written.
     */
    readonly link: (input: {
      readonly target: PullRequestWorkspaceTarget;
      readonly repository: GitHubRepository;
      readonly number: number;
      readonly siblings: ReadonlyArray<string>;
    }) => Effect.Effect<void, PullRequestStepError>;
    /** The pull request's number, URL and state as `gh` reports them now. */
    readonly observe: (input: {
      readonly target: PullRequestWorkspaceTarget;
      readonly repository: GitHubRepository;
      readonly number: number;
    }) => Effect.Effect<LandedPullRequest, PullRequestStepError>;
  }
>()("@mend/landing/PullRequests") {
  static readonly layer: Layer.Layer<
    PullRequests,
    never,
    PullRequestWorkspaces | ProofArtifactsRepo | PullRequestProofUploadsRepo | BlobStore
  > = Layer.effect(
    PullRequests,
    Effect.gen(function* () {
      const workspaces = yield* PullRequestWorkspaces;
      const proof = yield* makeProofAttachments;

      const publish = Effect.fn("PullRequests.publish")((input: PublishInput) =>
        workspaces.within(input.target, (workspace) =>
          Effect.gen(function* () {
            const target = yield* openTarget(workspace, input);
            const body =
              input.body === null
                ? mergeDescription(target?.body ?? null, input.section)
                : ownerDescription(input.body, input.section);
            return yield* withBodyFile(workspace, body, (bodyFile) =>
              Effect.gen(function* () {
                if (target !== null) {
                  yield* ghOk(
                    workspace,
                    editArgv({
                      repository: input.repository,
                      number: target.number,
                      title: input.titleGiven ? input.title : null,
                      bodyFile,
                    }),
                    "gh pr edit",
                  );
                  const updated = yield* view(workspace, input.repository, target.number);
                  return {
                    action: "updated" as const,
                    pullRequest: landed(updated, yield* observedAt),
                    workspace: workspace.kind,
                  };
                }
                const created = yield* ghOk(
                  workspace,
                  createArgv({
                    repository: input.repository,
                    head: input.head,
                    base: input.base,
                    title: input.title,
                    bodyFile,
                  }),
                  "gh pr create",
                );
                const url = createdUrl(created.stdout);
                if (url === null) {
                  return yield* failure("gh pr create · it printed no pull request URL");
                }
                const opened = yield* view(workspace, input.repository, url);
                return {
                  action: "opened" as const,
                  pullRequest: landed(opened, yield* observedAt),
                  workspace: workspace.kind,
                };
              }),
            ).pipe(
              Effect.flatMap((published) =>
                Effect.map(
                  input.proof === undefined
                    ? Effect.succeed({ delivered: 0, reused: 0, failed: [] })
                    : proof.attachProof(workspace, {
                        ...input.proof,
                        target: input.target,
                        repository: input.repository,
                        number: published.pullRequest.number,
                        section: input.section,
                      }),
                  (media) => ({ ...published, media }),
                ),
              ),
            );
          }),
        ),
      );

      const find = Effect.fn("PullRequests.find")((input: FindInput) =>
        workspaces.within(input.target, (workspace) =>
          Effect.gen(function* () {
            for (const number of input.opened?.numbers ?? []) {
              const named = yield* view(workspace, input.repository, number).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (
                named !== null &&
                input.opened !== null &&
                openedSince(named, input.opened.since)
              ) {
                return named;
              }
            }
            for (const branch of input.branches) {
              const onOrigin = (yield* listed(
                workspace,
                anyForBranchArgv(input.repository, branch),
              )).filter((pullRequest) => !pullRequest.crossRepository);
              const found = preferred(onOrigin);
              if (found !== null) return found;
            }
            if (input.commit === null) return null;
            const commit = input.commit;
            const containing = yield* listed(
              workspace,
              anyWithCommitArgv(input.repository, commit),
            );
            // The commit at the head beats one further down another pull request's history.
            return (
              preferred(containing.filter((pullRequest) => pullRequest.headRefOid === commit)) ??
              preferred(containing)
            );
          }),
        ),
      );

      const observe = Effect.fn("PullRequests.observe")(
        (input: {
          readonly target: PullRequestWorkspaceTarget;
          readonly repository: GitHubRepository;
          readonly number: number;
        }) =>
          workspaces.within(input.target, (workspace) =>
            Effect.gen(function* () {
              const current = yield* view(workspace, input.repository, input.number);
              return landed(current, yield* observedAt);
            }),
          ),
      );

      const link = Effect.fn("PullRequests.link")(
        (input: {
          readonly target: PullRequestWorkspaceTarget;
          readonly repository: GitHubRepository;
          readonly number: number;
          readonly siblings: ReadonlyArray<string>;
        }) =>
          workspaces.within(input.target, (workspace) =>
            Effect.gen(function* () {
              const current = yield* view(workspace, input.repository, input.number);
              const body = withSiblings(current.body, input.siblings);
              if (body === current.body || current.state !== "open") return;
              yield* withBodyFile(workspace, body, (bodyFile) =>
                ghOk(
                  workspace,
                  editArgv({
                    repository: input.repository,
                    number: input.number,
                    title: null,
                    bodyFile,
                  }),
                  "gh pr edit",
                ),
              );
            }),
          ),
      );

      return {
        publish,
        find,
        link,
        observe,
        proofItems: (changeId, repository) =>
          proof
            .proofItems(changeId, repository)
            .pipe(Effect.mapError(() => failure("proof capture metadata unavailable"))),
        attachProof: (input) =>
          workspaces
            .within(input.target, (workspace) => proof.attachProof(workspace, input))
            .pipe(
              Effect.catch(() =>
                Effect.succeed({
                  delivered: 0,
                  reused: 0,
                  failed: [],
                  unavailable: "media workspace unavailable",
                }),
              ),
            ),
      };
    }),
  );
}

// ─── Live ───────────────────────────────────────────────────────────────────

const failure = (message: string) => new PullRequestStepError({ message });

/** Run one `gh` call, failing with its words, prefixed with what it was doing, when it exits nonzero. */
const ghOk = (
  workspace: PullRequestWorkspace,
  argv: ReadonlyArray<string>,
  doing: string,
): Effect.Effect<ExecOutput, PullRequestStepError> =>
  workspace
    .exec(argv)
    .pipe(
      Effect.flatMap((output) =>
        output.exitCode === 0
          ? Effect.succeed(output)
          : Effect.fail(failure(`${doing} · ${ghWords(output)}`)),
      ),
    );

/** `body` in a file of the workspace's for `use`, gone again after it. */
const withBodyFile = <A>(
  workspace: PullRequestWorkspace,
  body: string,
  use: (bodyFile: string) => Effect.Effect<A, PullRequestStepError>,
): Effect.Effect<A, PullRequestStepError> => {
  const directory = `/tmp/mend-pull-request-${crypto.randomUUID()}`;
  return Effect.acquireUseRelease(
    ghOk(workspace, createDirectoryArgv(directory), "creating the description directory"),
    () =>
      Effect.gen(function* () {
        const bodyFile = `${directory}/body.md`;
        const written = yield* workspace.exec(writeFileArgv(bodyFile, body));
        if (written.exitCode !== 0) {
          return yield* failure(`writing the description · ${ghWords(written)}`);
        }
        return yield* use(bodyFile);
      }),
    () =>
      // The writer never mkdirs: after removal a late open fails, or writes an unlinked fd.
      workspace
        .exec(removeDirectoryArgv(directory))
        .pipe(Effect.ignore({ log: "Warn", message: "pull requests: exec failed; skipped" })),
  );
};

const view = (
  workspace: PullRequestWorkspace,
  repository: GitHubRepository,
  ref: number | string,
) =>
  ghOk(workspace, viewArgv(repository, ref), "gh pr view").pipe(
    Effect.flatMap((output) => {
      const parsed = parsePullRequest(output.stdout);
      return parsed === null
        ? Effect.fail(failure("gh pr view · the answer was not the pull request's JSON"))
        : Effect.succeed(parsed);
    }),
  );

const observedAt = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis));

const landed = (pullRequest: PullRequestView, at: Date): LandedPullRequest => ({
  number: pullRequest.number,
  url: pullRequest.url,
  state: pullRequest.state,
  title: pullRequest.title,
  observedAt: at,
  ...(pullRequest.conflict ? { conflict: true } : {}),
});

/** The open pull request an update targets, or null when the landing opens a new one. */
const openTarget = (
  workspace: PullRequestWorkspace,
  input: PublishInput,
): Effect.Effect<PullRequestView | null, PullRequestStepError> =>
  Effect.gen(function* () {
    if (input.previous !== null) {
      // A recorded pull request that is gone or unreadable is not fatal: the branch lookup below
      // finds any open one, and a create reports GitHub's words if that fails too.
      const recorded = yield* view(workspace, input.repository, input.previous).pipe(
        Effect.orElseSucceed(() => null),
      );
      // A fork's pull request is never updated: Mend pushes to origin only.
      if (recorded !== null && recorded.state === "open" && !recorded.crossRepository) {
        return recorded;
      }
    }
    const listed = yield* ghOk(
      workspace,
      openForBranchArgv(input.repository, input.head),
      "gh pr list",
    );
    return firstOnOrigin(listed.stdout);
  });

/** Open first, then the newest (the highest number). */
const preferred = (candidates: ReadonlyArray<PullRequestView>): PullRequestView | null =>
  candidates.toSorted(
    (left, right) =>
      Number(right.state === "open") - Number(left.state === "open") || right.number - left.number,
  )[0] ?? null;

const listed = (workspace: PullRequestWorkspace, argv: ReadonlyArray<string>) =>
  ghOk(workspace, argv, "gh pr list").pipe(
    Effect.flatMap((output) => {
      const parsed = parsePullRequests(output.stdout);
      return parsed === null
        ? Effect.fail(failure("gh pr list · the answer was not the pull requests' JSON"))
        : Effect.succeed(parsed);
    }),
  );
