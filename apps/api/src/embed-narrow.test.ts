import type { EmbedScope } from "@mend/db";
import {
  ChangeId,
  FollowUpId,
  OrganizationId,
  ProjectId,
  ReviewCommentId,
  SessionEmbedId,
  SessionId,
  WorktreeId,
} from "@mend/domain";
import { AgentAnswer, RecordLink, ReviewComment } from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import { embedProbe, narrowComment } from "./embed-narrow.ts";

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
  replies: [],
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

  it("keeps the session a comment went to when it is the grant's own", () => {
    const sentHere = new ReviewComment({ ...comment, sentToSessionId: OWN });
    expect(narrowComment(sentHere, scope, new Set()).sentToSessionId).toBe(OWN);
  });
});

describe("a landings read with a probe", () => {
  it("never asks origin for a grant, and does for the person when asked", () => {
    expect(embedProbe(scope, true)).toBe(false);
    expect(embedProbe(null, true)).toBe(true);
    expect(embedProbe(null, false)).toBe(false);
  });
});
