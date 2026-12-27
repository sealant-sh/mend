import { ProjectId } from "@mend/domain";
import {
  SentryAgentWritesInput,
  SentryConnectionInput,
  SentryProjectMappingInput,
} from "@mend/domain/workbench";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

/** The organization's Sentry connection, and each project's Sentry projects. */
export const sentryRouter = router({
  orgStatus: procedure.query(({ ctx }) => run(ctx, (api) => api.sentry.orgStatus())),
  connect: procedure
    .input(input(SentryConnectionInput))
    .mutation(({ ctx, input: payload }) => run(ctx, (api) => api.sentry.connect({ payload }))),
  setAgentWrites: procedure
    .input(input(SentryAgentWritesInput))
    .mutation(({ ctx, input: payload }) =>
      run(ctx, (api) => api.sentry.setAgentWrites({ payload })),
    ),
  disconnect: procedure.mutation(({ ctx }) => run(ctx, (api) => api.sentry.disconnect())),
  projects: procedure.query(({ ctx }) => run(ctx, (api) => api.sentry.projects())),
  environments: procedure.query(({ ctx }) => run(ctx, (api) => api.sentry.environments())),
  projectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId })))
    .query(({ ctx, input: { projectId } }) =>
      run(ctx, (api) => api.sentry.projectMapping({ params: { id: projectId } })),
    ),
  saveProjectMapping: procedure
    .input(input(Schema.Struct({ projectId: ProjectId, ...SentryProjectMappingInput.fields })))
    .mutation(({ ctx, input: { projectId, ...payload } }) =>
      run(ctx, (api) => api.sentry.saveProjectMapping({ params: { id: projectId }, payload })),
    ),
});
