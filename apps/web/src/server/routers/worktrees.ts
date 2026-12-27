import {
  CheckpointRequest,
  NewWorktree,
  NewWorktreeSession,
  type WorktreeRangeDiff,
} from "@mend/api-contracts";
import { CheckpointId, ProjectId, WorktreeId } from "@mend/domain";
import { Effect, Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

const byId = input(Schema.Struct({ id: WorktreeId }));

/** How many of a slice's changed files the browser is told by path. */
const SLICE_PATHS = 3;

/**
 * A slice's changed files as the browser reads them. Asked for across the worktree, each of its
 * repositories has its first few paths, with its name in front.
 */
const sliceFilesOf = (slice: WorktreeRangeDiff) => {
  const parts = [
    { repository: slice.repository, files: slice.files, listingCut: slice.listingCut },
    ...(slice.others ?? []),
  ];
  return {
    count: parts.reduce((total, { files }) => total + files.length, 0),
    /** The worktree changed more files than Mend listed in time. */
    more: parts.some(({ listingCut }) => listingCut),
    paths: parts.flatMap(({ repository, files }) =>
      files.slice(0, SLICE_PATHS).map((file) => {
        const path = file.newPath ?? file.oldPath ?? "";
        return repository === undefined || path === "" ? path : `${repository}:${path}`;
      }),
    ),
  };
};

/** The worktree container: the durable place sessions are conversations inside. */
export const worktreesRouter = router({
  list: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.list({ params: { id: i.projectId } })),
    ),
  detail: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.detail({ params: { id: i.id } })),
    ),
  previews: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.previews({ params: { id: i.id } })),
    ),
  create: procedure
    .input(input(Schema.Struct({ projectId: ProjectId, worktree: NewWorktree })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.create({ params: { id: i.projectId }, payload: i.worktree })),
    ),
  remove: procedure
    .input(input(Schema.Struct({ id: WorktreeId, force: Schema.optional(Schema.Boolean) })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.worktrees.remove({
          params: { id: i.id },
          query: i.force === true ? { force: "true" } : {},
        }),
      ),
    ),
  createSession: procedure
    .input(input(Schema.Struct({ id: WorktreeId, session: NewWorktreeSession })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.createSession({ params: { id: i.id }, payload: i.session })),
    ),
  /**
   * Which files changed between two checkpoints of the worktree (`from` left out: its base), for
   * the conversation's line after a turn. Only the count and the first few paths cross to the
   * browser, not the patches. Both ends are fixed commits, so the answer never changes. `across`
   * answers for every repository of the worktree, each path naming its own: `api:src/x.ts`.
   */
  sliceFiles: procedure
    .input(
      input(
        Schema.Struct({
          id: WorktreeId,
          from: Schema.optional(CheckpointId),
          to: CheckpointId,
          across: Schema.optional(Schema.Boolean),
        }),
      ),
    )
    .query(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.worktrees
          .diff({
            params: { id: i.id },
            query: {
              to: i.to,
              ...(i.from === undefined ? {} : { from: i.from }),
              ...(i.across === true ? { across: "true" as const } : {}),
            },
          })
          .pipe(Effect.map(sliceFilesOf)),
      ),
    ),
  checkpoint: procedure
    .input(input(Schema.Struct({ id: WorktreeId, request: CheckpointRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.worktrees.checkpoint({ params: { id: i.id }, payload: i.request })),
    ),
});
