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
    // A procedure is a callable at its path in the router; a missing one reads as undefined.
    const at = (path: string): unknown =>
      path
        .split(".")
        .reduce<unknown>(
          (node, key) =>
            (typeof node === "object" || typeof node === "function") && node !== null
              ? Reflect.get(node, key)
              : undefined,
          appRouter,
        );
    expect([...EMBED_PROCEDURES].filter((path) => typeof at(path) !== "function")).toEqual([]);
    expect(typeof at("sessions.noSuchProcedure")).not.toBe("function");
  });

  it("are exactly these", () => {
    expect([...EMBED_PROCEDURES].toSorted()).toEqual([
      "changes.comments",
      "changes.openReview",
      "changes.passes",
      "changes.postSliceComment",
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
