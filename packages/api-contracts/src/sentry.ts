import { ProjectId } from "@mend/domain";
import {
  SentryAgentWritesInput,
  SentryConnectionInput,
  SentryConnectionStatus,
  SentryEnvironmentsResponse,
  SentryOrgStatus,
  SentryProjectMapping,
  SentryProjectMappingInput,
  SentryProjectMappingResponse,
  SentryProjectsResponse,
  SentryRemoved,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import { RemovalInProgress } from "./workbench-views.ts";

export class SentryRejected extends Schema.TaggedError<SentryRejected>()(
  "SentryRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class SentryUnavailable extends Schema.TaggedError<SentryUnavailable>()(
  "SentryUnavailable",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

/** An organization's Sentry connection, and which Sentry projects report on each project's code. */
export const sentryGroup = HttpApiGroup.make("sentry")
  .add(
    HttpApiEndpoint.get("orgStatus", "/organization/sentry", {
      success: SentryOrgStatus,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("connect", "/organization/sentry", {
      payload: SentryConnectionInput,
      success: SentryConnectionStatus,
      error: [NotFound, SentryRejected, SentryUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.put("setAgentWrites", "/organization/sentry/agent-writes", {
      payload: SentryAgentWritesInput,
      success: SentryConnectionStatus,
      error: [NotFound, SentryRejected],
    }),
  )
  .add(
    HttpApiEndpoint.delete("disconnect", "/organization/sentry", {
      success: SentryRemoved,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("projects", "/organization/sentry/projects", {
      success: SentryProjectsResponse,
      error: [NotFound, SentryRejected, SentryUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("environments", "/organization/sentry/environments", {
      success: SentryEnvironmentsResponse,
      error: [NotFound, SentryRejected, SentryUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("projectMapping", "/projects/:id/sentry", {
      params: { id: ProjectId },
      success: SentryProjectMappingResponse,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveProjectMapping", "/projects/:id/sentry", {
      params: { id: ProjectId },
      payload: SentryProjectMappingInput,
      success: SentryProjectMapping,
      error: [NotFound, SentryRejected, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);
