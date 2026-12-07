import { describe, expect, it } from "vitest";

import { EMBED_PROCEDURES } from "./embed-procedures.ts";
import { appRouter } from "./routers/index.ts";

/**
 * The procedures a grant's request may run (docs/adr/0031). Each must exist, so a rename never
 * leaves the page calling something the list silently stopped naming; the set itself is pinned, so
 * adding one is a decision made in review, beside the API's own list (`embed-allowlist.test.ts`).
 */
describe("the embed page's procedures", () => {
  it("all exist in the router", () => {
    const procedures = new Set(Object.keys(appRouter._def.procedures));
    expect([...EMBED_PROCEDURES].filter((path) => !procedures.has(path))).toEqual([]);
  });

  it("are exactly these", () => {
    expect([...EMBED_PROCEDURES].toSorted()).toEqual([
      "changes.comments",
      "changes.openReview",
      "changes.passes",
      "changes.postSliceComment",
      "changes.proofArtifacts",
      "changes.reply",
      "changes.reviewDiff",
      "changes.setCommentState",
      "changes.stats",
      "changes.tour",
      "landings.forChange",
      "landings.forSession",
      "services.list",
      "services.restart",
      "services.stop",
      "sessions.deliverFollowUp",
      "sessions.detail",
      "sessions.pendingFollowUp",
      "sessions.recipes",
      "sessions.runServiceRecipe",
      "worktrees.previews",
    ]);
  });
});
