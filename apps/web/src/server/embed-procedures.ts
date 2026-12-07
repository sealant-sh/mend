/**
 * The procedures the embed page calls (docs/adr/0031), each a plain call to an API endpoint the
 * contract marks `EmbedAllowed`. A grant's request reaches no other procedure
 * (`routers/trpc.ts`); `embed-procedures.test.ts` holds this list to the router.
 */
export const EMBED_PROCEDURES: ReadonlySet<string> = new Set([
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

/** An embed grant's bearer, as the API mints it. */
export const EMBED_GRANT_PREFIX = "meg_";
