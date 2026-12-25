import { ProjectId } from "@mend/domain";
import {
  JiraConnectedResult,
  JiraConnectionInput,
  JiraEpicsResponse,
  JiraOrgStatus,
  JiraProjectIssuesResponse,
  JiraProjectMapping,
  JiraProjectMappingInput,
  JiraProjectMappingResponse,
  JiraProjectsResponse,
  JiraRemoved,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import { RemovalInProgress } from "./workbench-views.ts";

export class JiraRejected extends Schema.TaggedError<JiraRejected>()(
  "JiraRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class JiraUnavailable extends Schema.TaggedError<JiraUnavailable>()(
  "JiraUnavailable",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

/** Organization-level Jira Cloud credentials and per-project space/epic mappings + live issues. */
export const jiraGroup = HttpApiGroup.make("jira")
  .add(
    HttpApiEndpoint.get("orgStatus", "/organization/jira", {
      success: JiraOrgStatus,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("connect", "/organization/jira", {
      payload: JiraConnectionInput,
      success: JiraConnectedResult,
      error: [NotFound, JiraRejected, JiraUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.delete("disconnect", "/organization/jira", {
      success: JiraRemoved,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.get("projects", "/organization/jira/projects", {
      success: JiraProjectsResponse,
      error: [NotFound, JiraRejected, JiraUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("epics", "/organization/jira/epics", {
      query: { project: Schema.String },
      success: JiraEpicsResponse,
      error: [NotFound, JiraRejected, JiraUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("projectMapping", "/projects/:id/jira", {
      params: { id: ProjectId },
      success: JiraProjectMappingResponse,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveProjectMapping", "/projects/:id/jira", {
      params: { id: ProjectId },
      payload: JiraProjectMappingInput,
      success: JiraProjectMapping,
      error: [NotFound, JiraRejected, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeProjectMapping", "/projects/:id/jira", {
      params: { id: ProjectId },
      success: JiraRemoved,
      error: [NotFound, RemovalInProgress],
    }),
  )
  .add(
    HttpApiEndpoint.get("projectIssues", "/projects/:id/jira/issues", {
      params: { id: ProjectId },
      query: {
        query: Schema.optionalKey(Schema.String),
        includeCompleted: Schema.optionalKey(Schema.String),
      },
      success: JiraProjectIssuesResponse,
      error: [NotFound, JiraRejected, JiraUnavailable],
    }),
  )
  .middleware(AuthMiddleware);
