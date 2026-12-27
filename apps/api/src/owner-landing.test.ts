import {
  AuditEventsRepo,
  ChangeLandingsRepo,
  ChangeToursRepo,
  ConversationItemsRepo,
  LinearRepo,
  type NewChangeLanding,
  ProjectRepositories,
  ProjectSettingsRepo,
  ProjectsRepo,
  ProofArtifactsRepo,
  PullRequestProofUploadsRepo,
  RemovalFencesRepo,
  SessionAdmissionId,
  SessionGitOpsRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  UserFacts,
  UsersRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import { repositoryOf } from "@mend/db/testing";
import {
  ChangeId,
  ChangeLandingId,
  CheckpointId,
  defaultWorkspaceImage,
  OrganizationId,
  ProjectId,
  ProjectRepositoryId,
  SessionId,
  Sha,
  WorktreeId,
  WorktreeSetId,
} from "@mend/domain";
import {
  Change,
  ChangeLanding,
  Checkpoint,
  emptyFeatureMap,
  Project,
  ProjectRepository,
  Session,
  Worktree,
} from "@mend/domain/workbench";
import {
  Landing,
  LandingGit,
  LandingPullRequests,
  PullRequests,
  PullRequestWorkspaces,
  TourRequests,
} from "@mend/landing";
import { ChangeActions, WorktreeReads } from "@mend/sessions";
import {
  AgentBridge,
  BlobStore,
  makeSourcePolicy,
  MendKeys,
  PushRefusedError,
  SourcePolicy,
} from "@mend/store";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

import { ProjectAccess } from "./access.ts";
import { OwnerLanding, type WorktreeLandingInput } from "./owner-landing.ts";

/**
 * Landing a worktree of several repositories (docs/adr/0032, "Landing across repositories"), through
 * the real landing and pull request services: only git and GitHub are stand-ins, and GitHub keeps
 * the bodies Mend writes to it.
 */

const NOW = new Date("2026-12-27T09:00:00Z");
const OWNER = "ada";
const PROJECT = ProjectId.make("p-shop");
const SESSION = SessionId.make("22222222-2222-2222-2222-222222222222");
const BASE = Sha.make("1".repeat(40));

interface GitHubPullRequest {
  readonly number: number;
  readonly head: string;
  readonly base: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeable: string;
}

const flag = (argv: ReadonlyArray<string>, name: string) =>
  argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);
const url = (slug: string, number: number) => `https://github.com/${slug}/pull/${number}`;

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });

/** `gh` in the owner's workspace, over pull requests kept in memory. */
const makeGitHub = () => {
  const repositories = new Map<string, Array<GitHubPullRequest>>();
  const files = new Map<string, string>();
  const calls: Array<string> = [];
  const failing = new Set<string>();
  let next = 40;
  const wire = (slug: string, each: GitHubPullRequest) => ({
    number: each.number,
    url: url(slug, each.number),
    state: each.state,
    title: each.title,
    body: each.body,
    headRefName: each.head,
    headRefOid: "",
    isCrossRepository: false,
    headRepositoryOwner: null,
    createdAt: NOW.toISOString(),
    mergeable: each.mergeable,
  });
  const exec = (argv: ReadonlyArray<string>) => {
    if (argv[0] === "sh") {
      const [file = "", ...chunks] = argv.slice(4);
      files.set(file, Buffer.from(chunks.join(""), "base64").toString("utf8"));
      return ok("");
    }
    const at = argv.indexOf("gh");
    if (at === -1) return ok("");
    const [, verb = "", ref = ""] = argv.slice(at + 1);
    const slug = flag(argv, "repo") ?? "";
    calls.push(`${verb} ${slug}`);
    const held = repositories.get(slug) ?? [];
    repositories.set(slug, held);
    if (failing.has(`${verb} ${slug}`)) {
      return { exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
    }
    const body = files.get(flag(argv, "body-file") ?? "") ?? "";
    const named = held.find(
      (each) => ref === String(each.number) || ref === url(slug, each.number),
    );
    switch (verb) {
      case "list":
        return ok(
          JSON.stringify(
            held
              .filter((each) => each.head === flag(argv, "head") && each.state === "OPEN")
              .map((each) => wire(slug, each)),
          ),
        );
      case "create": {
        next += 1;
        held.push({
          number: next,
          head: flag(argv, "head") ?? "",
          base: flag(argv, "base") ?? "",
          title: flag(argv, "title") ?? "",
          body,
          state: "OPEN",
          mergeable: "UNKNOWN",
        });
        return ok(url(slug, next));
      }
      case "edit":
        if (named === undefined) return { exitCode: 1, stdout: "", stderr: "not found" };
        named.body = body;
        named.title = flag(argv, "title") ?? named.title;
        return ok(url(slug, named.number));
      default:
        return named === undefined
          ? { exitCode: 1, stdout: "", stderr: "not found" }
          : ok(JSON.stringify(wire(slug, named)));
    }
  };
  return {
    exec,
    calls,
    failing,
    of: (name: string) => {
      const [pullRequest] = repositories.get(`org/${name}`) ?? [];
      if (pullRequest === undefined) throw new Error(`no pull request in ${name}`);
      return pullRequest;
    },
    count: (name: string) => repositories.get(`org/${name}`)?.length ?? 0,
  };
};

const project = new Project({
  id: PROJECT,
  name: "shop",
  organizationId: OrganizationId.make("org-acme"),
  visibility: "shared",
  createdByUserId: OWNER,
  originUrl: "git@github.com:org/api.git",
  storePath: "/store/p-shop/repo.git",
  defaultBranch: "main",
  adoptedSha: BASE,
  autoTour: "inherit",
  autoSuggest: "inherit",
  autoName: "inherit",
  autoLand: "inherit",
  backgroundSessions: "inherit",
  gitAuthMode: "mend-key",
  workspaceImage: defaultWorkspaceImage,
  applyDotfiles: false,
  defaultShellProfile: true,
  inheritUserSkills: true,
  hotSessions: 0,
  installCommand: null,
  installEnabled: true,
  createdAt: NOW,
  updatedAt: NOW,
});

interface Place {
  readonly repository: ProjectRepository;
  readonly worktree: Worktree;
  readonly change: Change;
}

const placeOf = (name: string, position: number, defaultBranch: string): Place => {
  const worktree = new Worktree({
    id: WorktreeId.make(`wt-${name}`),
    projectId: PROJECT,
    name: "tax-lines",
    changeOwnerUserId: OWNER,
    directory: `wt-${name}`,
    branch: "mend/tax-lines",
    baseSha: BASE,
    baseRef: defaultBranch,
    handoff: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return {
    worktree,
    repository: new ProjectRepository({
      ...repositoryOf(project),
      id: ProjectRepositoryId.make(position === 0 ? PROJECT : `r-${name}`),
      name,
      originUrl: `git@github.com:org/${name}.git`,
      defaultBranch,
      position,
    }),
    change: new Change({
      id: ChangeId.make(`c-${name}`),
      projectId: PROJECT,
      worktreeId: worktree.id,
      sessionId: SESSION,
      branch: worktree.branch,
      baseSha: BASE,
      headSha: null,
      createdAt: NOW,
      updatedAt: NOW,
    }),
  };
};

const makeWorld = (options: { readonly label?: string; readonly teamKey?: string } = {}) => {
  const github = makeGitHub();
  const places = [
    placeOf("api", 0, "main"),
    placeOf("web", 1, "main"),
    placeOf("sdk", 2, "master"),
  ];
  const at = (id: string) => {
    const found = places.find(({ worktree, change }) => worktree.id === id || change.id === id);
    if (found === undefined) throw new Error(`no place ${id}`);
    return found;
  };
  /** Which repositories hold work past their base, and what each push is answered. */
  const changed = new Set(["api", "web", "sdk"]);
  const refused = new Map<string, PushRefusedError>();
  const settled = new Set<string>();
  const landings: Array<ChangeLanding> = [];
  const moments: Array<number | undefined> = [];
  const pushed: Array<string> = [];
  const session = new Session({
    id: SESSION,
    projectId: PROJECT,
    worktreeId: at("wt-api").worktree.id,
    harness: "claude",
    providerSessionId: null,
    label: options.label ?? "Show tax per line",
    worktree: "tax-lines",
    branch: "mend/tax-lines",
    baseSha: BASE,
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: OWNER,
    hasTranscript: true,
    status: "idle",
    summary: null,
    lastSeenSequence: 0n,
    recordHistoryComplete: true,
    startedAt: NOW,
    settledAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const record = ({ result, checkpoint, ...landing }: NewChangeLanding) =>
    new ChangeLanding({
      ...landing,
      togetherId: landing.togetherId ?? null,
      issue: landing.issue ?? null,
      id: ChangeLandingId.make(`landing-${landings.length + 1}`),
      checkpointId: checkpoint?.id ?? null,
      checkpointRef: checkpoint?.ref ?? null,
      checkpointSha: checkpoint?.sha ?? null,
      pushedSha: "pushedSha" in result ? result.pushedSha : null,
      pullRequest: "pullRequest" in result ? result.pullRequest : null,
      outcome: result.outcome,
      message: "message" in result ? result.message : null,
      createdAt: new Date(NOW.getTime() + landings.length * 1000),
    });
  const repos = Layer.mergeAll(
    Layer.mock(RemovalFencesRepo, {
      admit: () => Effect.succeed(SessionAdmissionId.make("admission")),
      renewAdmission: () => Effect.void,
      endAdmission: () => Effect.void,
    }),
    Layer.mock(SessionsRepo, { byId: () => Effect.succeed(session) }),
    Layer.mock(SessionListsRepo, { listForWorktree: () => Effect.succeed([session]) }),
    Layer.mock(SessionProcessesRepo, {}),
    Layer.mock(ProjectsRepo, { byId: () => Effect.succeed(project) }),
    Layer.mock(ProjectRepositories, {
      ofProject: () => Effect.succeed(at("wt-api").repository),
      ofWorktree: (id) => Effect.sync(() => at(id).repository),
    }),
    Layer.mock(WorktreesRepo, {
      byId: (id) => Effect.sync(() => at(id).worktree),
      checkoutsOf: () =>
        Effect.succeed({
          setId: WorktreeSetId.make("wt-api"),
          rootId: WorktreeId.make("wt-root"),
          checkouts: places,
        }),
    }),
    Layer.mock(WorktreeChangesRepo, {
      byId: (id) => Effect.sync(() => at(id).change),
      byWorktree: (id) => Effect.sync(() => at(id).change),
      acrossWorktree: () =>
        Effect.succeed(
          places.map(({ repository, worktree, change }) => ({
            change,
            repositoryId: repository.id,
            name: repository.name,
            baseRef: worktree.baseRef,
          })),
        ),
    }),
    Layer.mock(ChangeLandingsRepo, {
      record: (landing) =>
        Effect.sync(() => {
          const row = record(landing);
          landings.unshift(row);
          return row;
        }),
      listForChange: (id) => Effect.sync(() => landings.filter((row) => row.changeId === id)),
    }),
    Layer.mock(ChangeToursRepo, { byChange: () => Effect.succeed(null) }),
    Layer.mock(UsersRepo, {
      byId: () =>
        Effect.succeed(new UserFacts({ id: OWNER, name: "Ada", email: "ada@example.com" })),
    }),
    Layer.mock(SessionGitOpsRepo, { listForSession: () => Effect.succeed([]) }),
    Layer.mock(ConversationItemsRepo, { firstMessages: () => Effect.succeed([]) }),
    Layer.mock(LinearRepo, {
      projectMapping: () =>
        Effect.succeed(
          options.teamKey === undefined
            ? null
            : {
                projectId: PROJECT,
                teamId: "t",
                teamKey: options.teamKey,
                teamName: "Checkout",
                linearProjectId: null,
                linearProjectName: null,
                updatedAt: NOW,
              },
        ),
    }),
    Layer.mock(ProjectSettingsRepo, {
      featureMapsForProjects: () => Effect.succeed([{ projectId: PROJECT, map: emptyFeatureMap }]),
    }),
    Layer.mock(AuditEventsRepo, { record: () => Effect.void }),
    Layer.mock(ProofArtifactsRepo, { listForChange: () => Effect.succeed([]) }),
    Layer.mock(PullRequestProofUploadsRepo, { listForChange: () => Effect.succeed([]) }),
  );
  const git = Layer.mock(LandingGit, {
    withMutation: (_id, effect) => effect,
    checkpoint: (scope, trigger, moment) =>
      Effect.sync(() => {
        moments.push(moment);
        return {
          checkpoint: new Checkpoint({
            id: CheckpointId.make(`cp-${scope.worktree.id}`),
            worktreeId: scope.worktree.id,
            sessionId: SESSION,
            ordinal: 3,
            setOrdinal: 7,
            ref: `refs/mend/checkpoints/${scope.worktree.id}/3`,
            sha: Sha.make("c".repeat(40)),
            sealantRunId: null,
            seq: 0n,
            trigger,
            createdAt: NOW,
          }),
          agentHead: BASE,
        };
      }),
    commit: (scope, { lastLanded }) =>
      Effect.sync(() => {
        const nothingNew = lastLanded !== null && settled.has(scope.repository.name);
        const head = nothingNew ? lastLanded : Sha.make("a".repeat(40));
        return { head, commitSha: head, nothingNew };
      }),
    push: (scope, { sha, remoteBranch }) =>
      Effect.suspend(() => {
        const refusal = refused.get(scope.repository.name);
        if (refusal !== undefined) return Effect.fail(refusal);
        pushed.push(`${scope.repository.originUrl} ${remoteBranch}`);
        return Effect.succeed({ remoteBranch, pushedSha: sha, created: true, upToDate: false });
      }),
    changedFiles: () => Effect.succeed([]),
  });
  const beside = Layer.mergeAll(
    Layer.mock(WorktreeReads, {
      changedFiles: (_project, id) =>
        Effect.sync(() => ({
          value: changed.has(at(id).repository.name)
            ? [{ path: "a.ts", additions: 1, deletions: 0 }]
            : [],
          stamp: {
            source: "worktree" as const,
            captureN: null,
            captureId: null,
            seq: null,
            kind: null,
            partial: false,
            observedAt: null,
          },
        })),
    }),
    Layer.mock(ChangeActions, { flushCaptures: () => Effect.succeed("flushed") }),
    Layer.mock(TourRequests, { request: () => Effect.void }),
    Layer.mock(BlobStore, { identity: "test" }),
    Layer.succeed(PullRequestWorkspaces, {
      within: (_target, use) =>
        use({
          kind: "session",
          supportsAttachments: false,
          exec: (argv) => Effect.sync(() => github.exec(argv)),
        }),
    }),
    Layer.mock(ProjectAccess, { isOperator: () => Effect.succeed(false) }),
    Layer.succeed(
      SourcePolicy,
      makeSourcePolicy({ profile: "operator", allowedHosts: [], resolve: async () => [] }),
    ),
    Layer.mock(MendKeys, {}),
    Layer.mock(AgentBridge, { socketPath: () => "/unused/agent.sock" }),
  );
  const layer = OwnerLanding.layer.pipe(
    Layer.provide(Layer.mergeAll(Landing.layer, LandingPullRequests.layer)),
    Layer.provide(PullRequests.layer),
    Layer.provide(Layer.mergeAll(repos, git, beside)),
  );
  const run = (more: Partial<WorktreeLandingInput> = {}) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* OwnerLanding).landWorktree({
          session,
          project,
          ownerUserId: OWNER,
          trigger: "manual",
          webOrigin: "https://mend.example.com",
          ...more,
        });
      }).pipe(Effect.provide(layer)),
    );
  return { github, places, changed, refused, settled, landings, moments, pushed, run };
};

type World = ReturnType<typeof makeWorld>;

const moved = (branch: string) =>
  new PushRefusedError({
    remoteBranch: branch,
    reason: "diverged",
    unseen: 1,
    remoteSha: "b".repeat(40),
    message: "! [rejected] (non-fast-forward)",
  });

const outcomes = (landed: Awaited<ReturnType<World["run"]>>) =>
  Object.fromEntries(
    landed.map(({ name, result }) => [
      name,
      Result.isSuccess(result) ? result.success.landing.outcome : result.failure.reason,
    ]),
  );

const alsoIn = (body: string) => /^Also in this worktree: (.*)$/m.exec(body)?.[1] ?? null;

const issueIn = (body: string) => /^(Fixes|Part of) \S+$/m.exec(body)?.[0] ?? null;

describe("landing a worktree of several repositories", () => {
  it("lands each on its own origin and base, all at one moment, and names each in the others", async () => {
    const w = makeWorld();
    expect(outcomes(await w.run())).toEqual({
      api: "pull-request",
      web: "pull-request",
      sdk: "pull-request",
    });
    expect(w.pushed).toEqual([
      "git@github.com:org/api.git mend/tax-lines",
      "git@github.com:org/web.git mend/tax-lines",
      "git@github.com:org/sdk.git mend/tax-lines",
    ]);
    expect(w.github.of("sdk").base).toBe("master");
    // The first takes the checkpoint; the others land what they held at that moment.
    expect(w.moments).toEqual([undefined, 7, 7]);
    expect(new Set(w.landings.map(({ togetherId }) => togetherId)).size).toBe(1);
    expect(alsoIn(w.github.of("api").body)).toBe("org/web#42, org/sdk#43");
    expect(alsoIn(w.github.of("web").body)).toBe("org/api#41, org/sdk#43");
    expect(alsoIn(w.github.of("sdk").body)).toBe("org/api#41, org/web#42");
  });

  it("lands the others when one is refused, and links it once it lands", async () => {
    const w = makeWorld();
    w.refused.set("web", moved("mend/tax-lines"));
    expect(outcomes(await w.run())).toEqual({
      api: "pull-request",
      web: "refused",
      sdk: "pull-request",
    });
    expect(alsoIn(w.github.of("api").body)).toBe("org/sdk#42");

    // Someone writes around Mend's section meanwhile.
    const api = w.github.of("api");
    api.body = `Read this one first.\n\n${api.body}\n\nReviewed by Bob.`;
    w.refused.clear();
    w.settled.add("api").add("sdk");
    expect(outcomes(await w.run())).toEqual({
      api: "nothing-new",
      web: "pull-request",
      sdk: "nothing-new",
    });
    expect(alsoIn(api.body)).toBe("org/web#43, org/sdk#42");
    expect(api.body.startsWith("Read this one first.\n\n")).toBe(true);
    expect(api.body.endsWith("\n\nReviewed by Bob.")).toBe(true);
    expect([w.github.count("api"), w.github.count("web"), w.github.count("sdk")]).toEqual([
      1, 1, 1,
    ]);
  });

  it("keeps the landing when a sibling's body can't be updated, and says it at the next", async () => {
    const w = makeWorld();
    w.changed.delete("sdk");
    w.github.failing.add("edit org/api");
    expect(outcomes(await w.run())).toEqual({ api: "pull-request", web: "pull-request" });
    expect(alsoIn(w.github.of("api").body)).toBeNull();
    w.github.failing.clear();
    w.settled.add("api").add("web");
    await w.run();
    expect(alsoIn(w.github.of("api").body)).toBe("org/web#42");
  });

  it("says nothing about a repository with no change, unless it was asked for", async () => {
    const w = makeWorld();
    w.changed.delete("web");
    expect(outcomes(await w.run())).toEqual({ api: "pull-request", sdk: "pull-request" });
    const picks = [{ changeId: ChangeId.make("c-web"), title: null, relation: null }];
    expect(outcomes(await w.run({ repositories: picks }))).toEqual({ web: "no-change" });
  });

  it("lands only what was picked, with each one's own title", async () => {
    const w = makeWorld();
    await w.run({
      title: "Tax per line",
      repositories: [
        { changeId: ChangeId.make("c-web"), title: "Show tax in the summary", relation: null },
        { changeId: ChangeId.make("c-sdk"), title: null, relation: null },
      ],
    });
    expect(w.github.count("api")).toBe(0);
    expect(w.github.of("web").title).toBe("Show tax in the summary");
    expect(w.github.of("sdk").title).toBe("Tax per line");
  });

  it("does not start when nothing anywhere has a change", async () => {
    const w = makeWorld();
    w.changed.clear();
    await expect(w.run()).rejects.toMatchObject({ reason: "no-change" });
    expect(w.pushed).toEqual([]);
  });
});

describe("the Linear issue in each pull request", () => {
  it("is fixed by the first one opened, and the others are part of it", async () => {
    const w = makeWorld({ label: "CHK-212: tax per line", teamKey: "CHK" });
    await w.run();
    expect(issueIn(w.github.of("api").body)).toBe("Fixes CHK-212");
    expect(issueIn(w.github.of("web").body)).toBe("Part of CHK-212");
    expect(issueIn(w.github.of("sdk").body)).toBe("Part of CHK-212");
  });

  it("is fixed by the first that opened, not by one that was refused", async () => {
    const w = makeWorld({ label: "CHK-212: tax per line", teamKey: "CHK" });
    w.refused.set("api", moved("mend/tax-lines"));
    await w.run();
    expect(issueIn(w.github.of("web").body)).toBe("Fixes CHK-212");
    w.refused.clear();
    await w.run();
    expect(issueIn(w.github.of("api").body)).toBe("Part of CHK-212");
    expect(issueIn(w.github.of("web").body)).toBe("Fixes CHK-212");
  });

  it("keeps what a person chose when a later turn lands by itself", async () => {
    const w = makeWorld({ label: "CHK-212: tax per line", teamKey: "CHK" });
    await w.run({
      repositories: [
        { changeId: ChangeId.make("c-api"), title: null, relation: "part-of" },
        { changeId: ChangeId.make("c-web"), title: null, relation: "fixes" },
      ],
    });
    await w.run({ trigger: "automatic" });
    expect(issueIn(w.github.of("api").body)).toBe("Part of CHK-212");
    expect(issueIn(w.github.of("web").body)).toBe("Fixes CHK-212");
    expect(issueIn(w.github.of("sdk").body)).toBe("Part of CHK-212");
  });

  it("is not named when the worktree has none", async () => {
    const w = makeWorld({ label: "RFC-7231 headers" });
    await w.run();
    expect(issueIn(w.github.of("api").body)).toBeNull();
  });
});
