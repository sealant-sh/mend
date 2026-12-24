import { ProjectId } from "@mend/domain";
import { LinearConnectionInput, LinearProjectMappingInput } from "@mend/domain/workbench";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

/** Organization-level Linear connection, per-project team/project mappings, and live issues. */
export const linearRouter = router({
  orgStatus: procedure.query(({ ctx }) => run(ctx, (api) => api.linear.orgStatus())),
  connect: procedure
    .input(input(LinearConnectionInput))
    .mutation(({ ctx, input: payload }) => run(ctx, (api) => api.linear.connect({ payload }))),
  disconnect: procedure.mutation(({ ctx }) => run(ctx, (api) => api.linear.disconnect())),
  teams: procedure.query(({ ctx }) => run(ctx, (api) => api.linear.teams())),
  teamProjects: procedure
    .input(input(Schema.Struct({ teamId: Schema.String })))
    .query(({ ctx, input: query }) => run(ctx, (api) => api.linear.teamProjects({ query }))),
  projectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .query(({ ctx, input: { projectId } }) =>
      run(ctx, (api) => api.linear.projectMapping({ params: { id: projectId } })),
    ),
  saveProjectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId, ...LinearProjectMappingInput.fields })))
    .mutation(({ ctx, input: { projectId, ...payload } }) =>
      run(ctx, (api) => api.linear.saveProjectMapping({ params: { id: projectId }, payload })),
    ),
  removeProjectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .mutation(({ ctx, input: { projectId } }) =>
      run(ctx, (api) => api.linear.removeProjectMapping({ params: { id: projectId } })),
    ),
  projectIssues: procedure
    .input(
      input(
        Schema.Struct({
          projectId: ProjectId,
          query: Schema.optionalKey(Schema.String),
          includeCompleted: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    )
    .query(({ ctx, input: { projectId, query, includeCompleted } }) =>
      run(ctx, (api) =>
        api.linear.projectIssues({
          params: { id: projectId },
          query: {
            ...(query !== undefined ? { query } : {}),
            ...(includeCompleted !== undefined
              ? { includeCompleted: includeCompleted ? "true" : "false" }
              : {}),
          },
        }),
      ),
    ),
});
