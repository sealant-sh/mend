import { ProjectPreviewTarget } from "@mend/api-contracts";
import { ProjectId, WorktreeId } from "@mend/domain";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

const byId = input(Schema.Struct({ id: ProjectId }));

/** Fixed project preview reads, target/start actions, and read-only server previews (ADR 0030 §6). */
export const previewsRouter = router({
  project: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.previews.project({ params: { id: i.id } })),
    ),
  start: procedure
    .input(byId)
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.previews.startProject({ params: { id: i.id } })),
    ),
  use: procedure
    .input(input(Schema.Struct({ id: ProjectId, target: ProjectPreviewTarget })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        i.target._tag === "Default"
          ? api.previews.useProject({ params: { id: i.id }, payload: i.target })
          : api.previews.useProject({ params: { id: i.id }, payload: i.target }),
      ),
    ),
  startServerPreview: procedure
    .input(
      input(
        Schema.Struct({
          worktreeId: WorktreeId,
          serviceName: Schema.optional(Schema.NullOr(Schema.String)),
          autoRefresh: Schema.optional(Schema.Boolean),
        }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.previews.startServerPreview({
          params: { id: i.worktreeId },
          payload: {
            serviceName: i.serviceName ?? null,
            autoRefresh: i.autoRefresh ?? true,
          },
        }),
      ),
    ),
  refreshServerPreview: procedure
    .input(
      input(
        Schema.Struct({
          worktreeId: WorktreeId,
          serviceName: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.previews.refreshServerPreview({
          params: { id: i.worktreeId },
          payload: { serviceName: i.serviceName ?? null },
        }),
      ),
    ),
  stopServerPreview: procedure
    .input(
      input(
        Schema.Struct({
          worktreeId: WorktreeId,
          serviceName: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.previews.stopServerPreview({
          params: { id: i.worktreeId },
          payload: { serviceName: i.serviceName ?? null },
        }),
      ),
    ),
});
