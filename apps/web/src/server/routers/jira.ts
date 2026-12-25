import { ProjectId } from "@mend/domain";
import { JiraConnectionInput, JiraProjectMappingInput } from "@mend/domain/workbench";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

/** Organization-level Jira connection, per-project space/epic mappings, and live issues. */
export const jiraRouter = router({
  orgStatus: procedure.query(({ ctx }) => run(ctx, (api) => api.jira.orgStatus())),
  connect: procedure
    .input(input(JiraConnectionInput))
    .mutation(({ ctx, input: payload }) => run(ctx, (api) => api.jira.connect({ payload }))),
  disconnect: procedure.mutation(({ ctx }) => run(ctx, (api) => api.jira.disconnect())),
  projects: procedure.query(({ ctx }) => run(ctx, (api) => api.jira.projects())),
  epics: procedure
    .input(input(Schema.Struct({ projectKey: Schema.String })))
    .query(({ ctx, input: { projectKey } }) =>
      run(ctx, (api) => api.jira.epics({ query: { project: projectKey } })),
    ),
  projectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .query(({ ctx, input: { projectId } }) =>
      run(ctx, (api) => api.jira.projectMapping({ params: { id: projectId } })),
    ),
  saveProjectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId, ...JiraProjectMappingInput.fields })))
    .mutation(({ ctx, input: { projectId, ...payload } }) =>
      run(ctx, (api) => api.jira.saveProjectMapping({ params: { id: projectId }, payload })),
    ),
  removeProjectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .mutation(({ ctx, input: { projectId } }) =>
      run(ctx, (api) => api.jira.removeProjectMapping({ params: { id: projectId } })),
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
        api.jira.projectIssues({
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
