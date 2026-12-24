import { ProjectId } from "@mend/domain";
import {
  LinearConnectedResult,
  LinearConnectionInput,
  LinearOrgStatus,
  LinearProjectIssuesResponse,
  LinearProjectMapping,
  LinearProjectMappingInput,
  LinearProjectMappingResponse,
  LinearProjectsResponse,
  LinearRemoved,
  LinearTeamsResponse,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import { RemovalInProgress } from "./workbench-views.ts";

export class LinearRejected extends Schema.TaggedError<LinearRejected>()(
  "LinearRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class LinearUnavailable extends Schema.TaggedError<LinearUnavailable>()(
  "LinearUnavailable",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

/** Organization-level Linear API key and per-project team/project mappings + live issues. */
export const linearGroup = HttpApiGroup.make("linear")
  .add(
    HttpApiEndpoint.get("orgStatus", "/organization/linear", {
      success: LinearOrgStatus,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("connect", "/organization/linear", {
      payload: LinearConnectionInput,
      success: LinearConnectedResult,
      error: [NotFound, LinearRejected, LinearUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.delete("disconnect", "/organization/linear", {
      success: LinearRemoved,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("teams", "/organization/linear/teams", {
      success: LinearTeamsResponse,
      error: [NotFound, LinearRejected, LinearUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("teamProjects", "/organization/linear/projects", {
      query: { teamId: Schema.String },
      success: LinearProjectsResponse,
      error: [NotFound, LinearRejected, LinearUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("projectMapping", "/projects/:id/linear", {
      params: { id: ProjectId },
      success: LinearProjectMappingResponse,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveProjectMapping", "/projects/:id/linear", {
      params: { id: ProjectId },
      payload: LinearProjectMappingInput,
      success: LinearProjectMapping,
      error: [NotFound, LinearRejected, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeProjectMapping", "/projects/:id/linear", {
      params: { id: ProjectId },
      success: LinearRemoved,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("projectIssues", "/projects/:id/linear/issues", {
      params: { id: ProjectId },
      query: {
        query: Schema.optionalKey(Schema.String),
        includeCompleted: Schema.optionalKey(Schema.String),
      },
      success: LinearProjectIssuesResponse,
      error: [NotFound, LinearRejected, LinearUnavailable],
    }),
  )
  .middleware(AuthMiddleware);
