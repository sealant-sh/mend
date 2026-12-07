import type { EmbedScope } from "@mend/db";
import {
  AgentTurnId,
  ChangeId,
  CheckpointId,
  FollowUpId,
  OrganizationId,
  ProjectId,
  ReviewCommentId,
  SessionEmbedId,
  SealantRunId,
  SequenceNumber,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import {
  AgentAnswer,
  Checkpoint,
  RecordLink,
  ReviewComment,
  ReviewReply,
} from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import { embedProbe, narrowCheckpoint, narrowComment, readsProofs } from "./embed-narrow.ts";

/**
 * What an embed grant reads of a change its session shares with a sibling (docs/adr/0031,
 * finding 4): the change's own objects stay; the sibling's own (its agent's answers, the session a
 * comment went to, record links into its runs) are left on the server.
 */
const OWN = SessionId.make("session-own");
const SIBLING = SessionId.make("session-sibling");
const AT = new Date("2026-12-07T10:00:00.000Z");

const scope: EmbedScope = {
  embedId: SessionEmbedId.make("0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11"),
  userId: "alice",
  credential: "session:alice",
  organizationId: OrganizationId.make("org-A"),
  projectId: ProjectId.make("project-a"),
  sessionId: OWN,
  worktreeId: WorktreeId.make("worktree-a"),
  frameOrigin: "http://127.0.0.1:38886",
  client: "bb",
  expiresAt: AT,
};

const answerOf = (sessionId: SessionId, body: string) =>
  new AgentAnswer({
    followUpId: FollowUpId.make(`follow-up-${sessionId}`),
    sessionId,
    harness: "codex",
    turnOrdinal: 3,
    turnStatus: "completed",
    body,
    outcome: "changed-code",
    changedAt: null,
    at: AT,
  });

const comment = new ReviewComment({
  id: ReviewCommentId.make("comment-1"),
  changeId: ChangeId.make("change-1"),
  file: "src/retry.ts",
  line: 3,
  endLine: null,
  anchor: null,
  authorKind: "mend",
  authorName: "Mend",
  body: "The retry loop never backs off.",
  kind: "note",
  suggestion: null,
  state: "open",
  evidence: [
    new RecordLink({ sealantRunId: "run-own", sequence: 4n, excerpt: "own record" }),
    new RecordLink({ sealantRunId: "run-sibling", sequence: 9n, excerpt: "sibling record" }),
  ],
  sentToSessionId: SIBLING,
  createdAt: AT,
  updatedAt: AT,
  sentInTurn: 7,
  replies: [
    new ReviewReply({
      id: ReviewCommentId.make("reply-1"),
      changeId: ChangeId.make("change-1"),
      file: "src/retry.ts",
      line: 3,
      endLine: null,
      anchor: null,
      authorKind: "reviewer",
      authorName: "Bob",
      body: "Agreed.",
      kind: "note",
      suggestion: null,
      state: "open",
      evidence: [
        new RecordLink({
          sealantRunId: "run-sibling",
          sequence: 11n,
          excerpt: "sibling reply record",
        }),
      ],
      sentToSessionId: SIBLING,
      createdAt: AT,
      updatedAt: AT,
      parentId: ReviewCommentId.make("comment-1"),
    }),
  ],
  answers: [answerOf(OWN, "own answer"), answerOf(SIBLING, "the sibling agent's words")],
});

describe("a comment as a grant reads it", () => {
  it("keeps the change's comment and the session's own, and leaves the sibling's out", () => {
    const narrowed = narrowComment(comment, scope, new Set(["run-own"]));
    expect(narrowed.body).toBe(comment.body);
    expect(narrowed.answers?.map(({ body }) => body)).toEqual(["own answer"]);
    expect(narrowed.sentToSessionId).toBeNull();
    expect(narrowed.evidence.map(({ excerpt }) => excerpt)).toEqual(["own record"]);
    expect(
      JSON.stringify(narrowed, (_key, value: unknown) =>
        typeof value === "bigint" ? String(value) : value,
      ),
    ).not.toContain(SIBLING);
  });

  // Round 3, finding 1: replies, turn provenance and "already sent" (populated).
  it("narrows its replies too, drops the sibling's turn, and still says it was sent", () => {
    const narrowed = narrowComment(comment, scope, new Set(["run-own"]));
    expect(narrowed.sent).toBe(true);
    expect(narrowed.sentInTurn).toBeUndefined();
    expect(
      narrowed.replies?.map((reply) => [reply.body, reply.sentToSessionId, reply.sent]),
    ).toEqual([["Agreed.", null, true]]);
    expect(narrowed.replies?.[0]?.evidence).toEqual([]);
    expect(
      JSON.stringify(narrowed, (_key, value: unknown) =>
        typeof value === "bigint" ? String(value) : value,
      ),
    ).not.toMatch(/session-sibling|run-sibling|sibling reply record/);
  });

  it("keeps its own turn and its own session", () => {
    const own = narrowComment(
      new ReviewComment({ ...comment, sentToSessionId: OWN }),
      scope,
      new Set(["run-own"]),
    );
    expect([own.sentToSessionId, own.sent, own.sentInTurn]).toEqual([OWN, true, 7]);
  });

  it("keeps the session a comment went to when it is the grant's own", () => {
    const sentHere = new ReviewComment({ ...comment, sentToSessionId: OWN });
    expect(narrowComment(sentHere, scope, new Set()).sentToSessionId).toBe(OWN);
  });
});

describe("a landings read with a probe", () => {
  it("never lists the change's proofs for a grant, and does for the person", () => {
    expect(readsProofs(scope)).toBe(false);
    expect(readsProofs(null)).toBe(true);
  });

  it("never asks origin for a grant, and does for the person when asked", () => {
    expect(embedProbe(scope, true)).toBe(false);
    expect(embedProbe(null, true)).toBe(true);
    expect(embedProbe(null, false)).toBe(false);
  });
});

describe("a checkpoint of a sibling session, as a grant reads it", () => {
  it("names no session, run, turn or legacy ref of the sibling", () => {
    const checkpoint = new Checkpoint({
      id: CheckpointId.make("checkpoint-4"),
      worktreeId: WorktreeId.make("worktree-a"),
      sessionId: SIBLING,
      ordinal: 4,
      ref: `refs/mend/sessions/${SIBLING}/checkpoints/4`,
      sha: Sha.make("a".repeat(40)),
      sealantRunId: SealantRunId.make("run-sibling"),
      seq: SequenceNumber.make(12n),
      trigger: "turn-boundary",
      createdAt: AT,
      turnId: AgentTurnId.make("turn-sibling-7"),
    });
    const narrowed = narrowCheckpoint(checkpoint, scope);
    expect([narrowed.sessionId, narrowed.sealantRunId, narrowed.turnId]).toEqual([
      null,
      null,
      undefined,
    ]);
    expect(narrowed.ref).toBe("refs/mend/checkpoints/worktree-a/4");
    expect(narrowed.sha).toBe(checkpoint.sha);
    expect(narrowCheckpoint(new Checkpoint({ ...checkpoint, sessionId: OWN }), scope).turnId).toBe(
      "turn-sibling-7",
    );
  });
});
