import { createHash } from "node:crypto";

import {
  ChangeId,
  CheckpointId,
  FollowUpId,
  AgentTurnId,
  ProjectRepositoryId,
  ReviewCommentId,
  ReviewSliceId,
  Sha,
  WorktreeId,
  WorktreeSetId,
  ProjectId,
} from "@mend/domain";
import {
  Change,
  Checkpoint,
  DiffDigest,
  FollowUp,
  ProjectRepository,
  ReviewComment,
  ReviewCommentAnchor,
  ReviewSlice,
  Worktree,
} from "@mend/domain/workbench";
import { WORKTREE_STAMP } from "@mend/sessions";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

/**
 * A review of a worktree of three repositories through the real routes: its first (`own`), one that
 * joined later and changed (`web`), and one that joined and changed nothing (`sdk`). Git is canned:
 * a patch is its two commits' names.
 */
const world = ids("shared-a");
const at = (minute: number) => new Date(Date.UTC(2026, 11, 27, 10, minute));
const digest = (patch: string) => DiffDigest.make(createHash("sha256").update(patch).digest("hex"));
const PROJECT = ProjectId.make(world.project);
const OWN = WorktreeId.make(world.worktree);
const WEB = WorktreeId.make("worktree-web");
const SDK = WorktreeId.make("worktree-sdk");
const ROOT = WorktreeId.make("worktree-root");
const WEB_CHANGE = ChangeId.make("change-web");
const SDK_CHANGE = ChangeId.make("change-sdk");

const checkpoint = (worktreeId: WorktreeId, ordinal: number, setOrdinal = ordinal) =>
  new Checkpoint({
    id: CheckpointId.make(`${worktreeId}@${setOrdinal}`),
    worktreeId,
    sessionId: null,
    ordinal,
    ...(setOrdinal === ordinal ? {} : { setOrdinal }),
    ref: `refs/mend/checkpoints/${worktreeId}/${ordinal}`,
    sha: Sha.make(createHash("sha1").update(`${worktreeId}@${setOrdinal}`).digest("hex")),
    sealantRunId: null,
    seq: 0n,
    trigger: "turn-boundary",
    createdAt: at(setOrdinal * 10),
  });
// The first repository has every moment. The others joined between 1 and 2, from their bases.
const chains = new Map([
  [OWN, [0, 1, 2, 3].map((ordinal) => checkpoint(OWN, ordinal))],
  [WEB, [checkpoint(WEB, 0), checkpoint(WEB, 1, 2), checkpoint(WEB, 2, 3)]],
  [SDK, [checkpoint(SDK, 0), checkpoint(SDK, 1, 2), checkpoint(SDK, 2, 3)]],
]);
const shaOf = (worktreeId: WorktreeId, setOrdinal: number): string =>
  chains.get(worktreeId)?.find(({ id }) => id === `${worktreeId}@${setOrdinal}`)?.sha ?? "";
const patchOf = (worktreeId: string, a: string, b: string) =>
  worktreeId === SDK || a === b ? "" : `patch ${a.slice(0, 7)}..${b.slice(0, 7)}\n`;

const slices = new Map<string, ReviewSlice>();
/** Where each checkout stands now: the last moment, until a test moves one. */
const standing = new Map<string, string>();
const comments: Array<ReviewComment> = [];
const queued: Array<string> = [];

const webComment = new ReviewComment({
  id: ReviewCommentId.make("comment-web"),
  changeId: WEB_CHANGE,
  file: "src/money.ts",
  line: null,
  endLine: null,
  anchor: new ReviewCommentAnchor({
    reviewSliceId: ReviewSliceId.make("slice-web"),
    checkpointAId: CheckpointId.make(`${WEB}@0`),
    checkpointBId: CheckpointId.make(`${WEB}@2`),
    diffDigest: digest("x"),
    oldPath: "src/money.ts",
    newPath: "src/money.ts",
    side: null,
    startLine: null,
    endLine: null,
    hunkContextHash: null,
    mapping: "anchored",
  }),
  authorKind: "reviewer",
  authorName: "Alice",
  body: "Round per order.",
  kind: "note",
  suggestion: null,
  state: "open",
  evidence: [],
  sentToSessionId: null,
  createdAt: at(21),
  updatedAt: at(21),
});
/** The send that carried it: kept on the worktree's own change, at its own checkpoint 2. */
const followUp = new FollowUp({
  id: FollowUpId.make("follow-up-across"),
  sessionId: world.session,
  changeId: world.change,
  reviewSliceId: ReviewSliceId.make("slice-own"),
  checkpointAId: CheckpointId.make(`${OWN}@0`),
  checkpointBId: CheckpointId.make(`${OWN}@2`),
  diffDigest: digest("x"),
  commentIds: [webComment.id],
  idempotencyKey: "send-across",
  instruction: "Review comments…",
  status: "delivered",
  deliveryProcessId: null,
  deliverySealantRunId: null,
  deliveryError: null,
  deliveryStartedAt: at(22),
  createdAt: at(22),
  deliveredAt: at(22),
});

let api: TenancyApi;
const repository = (name: string, position: number) =>
  new ProjectRepository({
    id: ProjectRepositoryId.make(`repository-${name}`),
    projectId: PROJECT,
    name,
    originUrl: null,
    storePath: `/store/${name}/repo.git`,
    defaultBranch: "main",
    adoptedSha: null,
    gitAuthMode: "mend-key",
    installCommand: null,
    position,
    createdAt: at(0),
    updatedAt: at(0),
  });

beforeAll(async () => {
  const setId = WorktreeSetId.make(world.worktree);
  api = await createTenancyApi(
    {},
    {
      implement: {
        laterRepositories: new Map([[PROJECT, [repository("web", 1), repository("sdk", 2)]]]),
        worktreePlaces: new Map([
          [OWN, { setId, repositoryId: ProjectRepositoryId.make(world.project) }],
          [WEB, { setId, repositoryId: ProjectRepositoryId.make("repository-web") }],
          [SDK, { setId, repositoryId: ProjectRepositoryId.make("repository-sdk") }],
          [ROOT, { setId, repositoryId: null }],
        ]),
        checkpoints: {
          listForWorktree: (id) => Effect.succeed(chains.get(id) ?? []),
          byId: (id) =>
            Effect.succeed([...chains.values()].flat().find((row) => row.id === id) ?? null),
        },
        reads: {
          diffRange: (_project, worktree, a, b) =>
            Effect.succeed({ value: patchOf(worktree, a, b), stamp: WORKTREE_STAMP }),
          diffFileFacts: (_project, worktree, a, b) =>
            Effect.succeed({
              value:
                worktree === WEB && a === shaOf(WEB, 2) && b === shaOf(WEB, 3)
                  ? [
                      {
                        oldPath: "src/money.ts",
                        newPath: "src/money.ts",
                        status: "modified" as const,
                        additions: 1,
                        deletions: 1,
                        binary: false,
                      },
                    ]
                  : [],
              stamp: WORKTREE_STAMP,
            }),
          diffFileFactsBounded: (_project, worktree, a, b) =>
            Effect.succeed({
              value: {
                facts: [
                  {
                    oldPath: null,
                    newPath: `${worktree}/${a.slice(0, 7)}..${b.slice(0, 7)}.ts`,
                    status: "added" as const,
                    additions: 1,
                    deletions: 0,
                    binary: false,
                  },
                ],
                cut: false,
              },
              stamp: WORKTREE_STAMP,
            }),
          worktreeMatchesCommit: (_project, worktree, commit) =>
            Effect.succeed({ value: commit === standing.get(worktree), stamp: WORKTREE_STAMP }),
          changedFiles: (_project, worktree) =>
            Effect.succeed({
              value: worktree === SDK ? [] : [{ path: "src/a.ts", additions: 10, deletions: 1 }],
              stamp: WORKTREE_STAMP,
            }),
          pathsBeyondGit: () => Effect.succeed(null),
        },
        slices: {
          withChangeLock: (_changeId, effect) => effect,
          byIdempotencyKey: (changeId, key) =>
            Effect.succeed(slices.get(`${changeId}:${key}`) ?? null),
          latestForChange: (changeId) =>
            Effect.succeed(
              [...slices.values()].findLast((row) => row.changeId === changeId) ?? null,
            ),
          byId: (id) => Effect.succeed([...slices.values()].find((row) => row.id === id) ?? null),
          create: (input) =>
            Effect.sync(() => {
              const created = new ReviewSlice({
                id: ReviewSliceId.make(`slice-${input.changeId}-${input.idempotencyKey}`),
                changeId: input.changeId,
                checkpointAId: input.checkpointAId,
                checkpointBId: input.checkpointBId,
                diffDigest: input.diffDigest,
                createdAt: at(50),
              });
              slices.set(`${input.changeId}:${input.idempotencyKey}`, created);
              return created;
            }),
        },
        followUps: {
          lastSentBy: () => Effect.succeed(null),
          turnsForChange: (changeId) =>
            Effect.succeed(
              changeId !== world.change
                ? []
                : [
                    {
                      followUp,
                      harness: "codex",
                      turnId: AgentTurnId.make("turn-across"),
                      ordinal: 2,
                      status: "completed",
                      startedAt: at(23),
                      endedAt: at(29),
                      createdAt: at(22),
                      lastMessage: "Rounded per order.",
                    },
                  ],
            ),
        },
        comments: {
          listForChange: (changeId) =>
            Effect.succeed(comments.filter((row) => row.changeId === changeId)),
          listReplies: () => Effect.succeed([]),
        },
        changePasses: {
          queue: (changeId) => Effect.sync(() => void queued.push(changeId)),
          listForChange: (changeId) => Effect.sync(() => (queued.push(changeId), [])),
        },
        jobs: { enqueue: () => Effect.succeed({ _tag: "Queued", id: "job-1" }) },
      },
    },
  );
  const own = api.world.worktrees.get(OWN);
  const change = api.world.changes.get(world.change);
  if (own === undefined || change === undefined) throw new Error("the harness has no shared-a");
  for (const [id, changeId] of [
    [WEB, WEB_CHANGE],
    [SDK, SDK_CHANGE],
  ] as const) {
    api.world.addWorktree(new Worktree({ ...own, id, directory: id, baseRef: "trunk" }));
    api.world.addChange(new Change({ ...change, id: changeId, worktreeId: id }));
  }
  api.world.addWorktree(new Worktree({ ...own, id: ROOT, directory: ROOT }));
});
afterAll(() => api.dispose());
beforeEach(() => {
  slices.clear();
  comments.length = 0;
  queued.length = 0;
  for (const id of [OWN, WEB, SDK]) standing.set(id, shaOf(id, 3));
});

const call = async (method: "GET" | "POST", path: string, body?: Record<string, unknown>) => {
  const response = await api.request("alice", method, `/api/changes/${path}`, body);
  const json: unknown = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(200);
  return json;
};
const moments = (opened: unknown) => expect.objectContaining({ repositories: opened }) as unknown;

describe("a review across a worktree's repositories", () => {
  it("slices every changed repository between the same two moments", async () => {
    const range = { from: `${OWN}@2`, to: `${OWN}@3` };
    const opened = await call("POST", `${world.change}/reviews/open`, {
      idempotencyKey: "two-three",
      range,
    });
    const slice = (changeId: string, worktree: WorktreeId) => ({
      changeId,
      slice: expect.objectContaining({
        changeId,
        checkpointAId: `${worktree}@2`,
        checkpointBId: `${worktree}@3`,
        diffDigest: digest(patchOf(worktree, shaOf(worktree, 2), shaOf(worktree, 3))),
      }),
    });
    expect(opened).toEqual(
      moments([
        expect.objectContaining(slice(world.change, OWN)),
        expect.objectContaining({ name: "web", ...slice(WEB_CHANGE, WEB) }),
        // Nothing changed in it, so there is nothing to slice.
        expect.objectContaining({ name: "sdk", changeId: SDK_CHANGE, slice: null }),
      ]),
    );
    // The same key again answers the same slices.
    const before = slices.size;
    expect(
      await call("POST", `${world.change}/reviews/open`, { idempotencyKey: "two-three", range }),
    ).toMatchObject({ slice: { id: `slice-${world.change}-two-three` } });
    expect(slices.size).toBe(before);
  });

  it("starts a repository that joined later at its base", async () => {
    const opened = await call("POST", `${world.change}/reviews/open`, {
      idempotencyKey: "one-three",
      range: { from: `${OWN}@1`, to: `${OWN}@3` },
    });
    expect(opened).toMatchObject({
      checkpointA: { id: `${OWN}@1` },
      repositories: [{}, { checkpointA: { id: `${WEB}@0` }, checkpointB: { ordinal: 2 } }, {}],
    });
  });

  it("says a review is behind once any repository moved, an unchanged one included", async () => {
    await call("POST", `${world.change}/reviews/open`, {
      idempotencyKey: "whole",
      range: { from: "base", to: `${OWN}@3` },
    });
    const diff = () => call("GET", `${world.change}/reviews/slice-${world.change}-whole/diff`);
    expect(await diff()).toMatchObject({ worktreeChangedSinceSnapshot: false });
    standing.set(SDK, "moved");
    expect(await diff()).toMatchObject({ worktreeChangedSinceSnapshot: true });
  });

  it("answers a comment on another repository from the worktree's own send", async () => {
    comments.push(webComment);
    expect(await call("GET", `${WEB_CHANGE}/comments`)).toEqual([
      expect.objectContaining({
        file: "src/money.ts",
        sentInTurn: 2,
        answers: [
          expect.objectContaining({
            body: "Rounded per order.",
            outcome: "changed-code",
            // The checkpoint the review's own range can be opened at.
            changedAt: { checkpointId: `${OWN}@3`, ordinal: 3 },
          }),
        ],
      }),
    ]);
  });

  it("keeps the passes and the counts of the whole worktree on its own change", async () => {
    await call("POST", `${WEB_CHANGE}/read`);
    await call("GET", `${SDK_CHANGE}/passes`);
    expect(new Set(queued)).toEqual(new Set([world.change]));
    expect(await call("GET", `${world.change}/stats`)).toMatchObject({
      files: 2,
      additions: 20,
      deletions: 2,
    });
    expect(await call("GET", `${WEB_CHANGE}/stats`)).toMatchObject({ files: 1 });
  });

  it("is an embed grant's to read across the worktree, and nothing beside it", async () => {
    const minted = await api.request(
      "alice",
      "POST",
      `/api/sessions/${world.session}/embed-links`,
      {
        frameOrigin: "http://127.0.0.1:38886",
      },
    );
    const url = new URL((await minted.json()).url);
    const traded = await api.request(null, "POST", "/api/embed-links/redeem", {
      embedId: url.pathname.slice("/embed/".length),
      link: url.hash.slice(1),
    });
    const { grant }: { readonly grant: string } = await traded.json();
    const read = async (changeId: string) =>
      (
        await api.request(null, "GET", `/api/changes/${changeId}/comments`, undefined, {
          authorization: `Bearer ${grant}`,
        })
      ).status;
    expect(await read(WEB_CHANGE)).toBe(200);
    // Alice may read this one herself; her session's frame may not.
    expect(await read(ids("shared-b").change)).toBe(404);
  });
});

describe("a worktree of several repositories", () => {
  const read = async (path: string): Promise<unknown> => {
    const response = await api.request("alice", "GET", `/api/worktrees/${OWN}${path}`);
    const json: unknown = await response.json();
    expect(response.status, JSON.stringify(json)).toBe(200);
    return json;
  };
  const changed = (worktree: WorktreeId, from: number, to: number) => [
    expect.objectContaining({
      newPath: `${worktree}/${shaOf(worktree, from).slice(0, 7)}..${shaOf(worktree, to).slice(0, 7)}.ts`,
    }),
  ];

  it("lists what the others changed between a slice's two moments, when asked", async () => {
    const slice = `/diff?from=${OWN}@1&to=${OWN}@2`;
    // The others joined after moment 1: until then they held their bases.
    expect(await read(`${slice}&across=true`)).toMatchObject({
      repository: expect.any(String),
      others: [
        { repository: "web", files: changed(WEB, 0, 2) },
        { repository: "sdk", files: changed(SDK, 0, 2) },
      ],
    });
    expect(await read(slice)).not.toHaveProperty("others");
  });
});
