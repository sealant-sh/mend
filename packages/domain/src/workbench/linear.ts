import { Schema } from "effect";

import { ProjectId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";

/** Organization-level Linear API key, write-only once saved. */
export const LinearConnectionInput = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.String),
});
export type LinearConnectionInput = typeof LinearConnectionInput.Type;

export const LinearOrgStatus = Schema.Struct({
  connected: Schema.Boolean,
  workspaceName: Schema.NullOr(Schema.String),
  workspaceUrlKey: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Timestamp),
});
export type LinearOrgStatus = typeof LinearOrgStatus.Type;

export const LinearConnectedResult = Schema.Struct({
  connected: Schema.Boolean,
  workspaceName: Schema.String,
  workspaceUrlKey: Schema.String,
});
export type LinearConnectedResult = typeof LinearConnectedResult.Type;

export const LinearRemoved = Schema.Struct({
  removed: Schema.Boolean,
});
export type LinearRemoved = typeof LinearRemoved.Type;

export const LinearTeam = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
});
export type LinearTeam = typeof LinearTeam.Type;

export const LinearTeamsResponse = Schema.Struct({
  teams: Schema.Array(LinearTeam),
});
export type LinearTeamsResponse = typeof LinearTeamsResponse.Type;

export const LinearInitiative = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
});
export type LinearInitiative = typeof LinearInitiative.Type;

export const LinearProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type LinearProject = typeof LinearProject.Type;

export const LinearProjectsResponse = Schema.Struct({
  projects: Schema.Array(LinearProject),
  initiatives: Schema.optionalKey(Schema.Array(LinearInitiative)),
});
export type LinearProjectsResponse = typeof LinearProjectsResponse.Type;

export const LinearProjectMappingInput = Schema.Struct({
  teamId: Schema.String,
  teamKey: Schema.String,
  teamName: Schema.String,
  linearProjectId: Schema.NullOr(Schema.String),
  linearProjectName: Schema.NullOr(Schema.String),
});
export type LinearProjectMappingInput = typeof LinearProjectMappingInput.Type;

export const LinearProjectMapping = Schema.Struct({
  projectId: ProjectId,
  teamId: Schema.String,
  teamKey: Schema.String,
  teamName: Schema.String,
  linearProjectId: Schema.NullOr(Schema.String),
  linearProjectName: Schema.NullOr(Schema.String),
  updatedAt: Timestamp,
});
export type LinearProjectMapping = typeof LinearProjectMapping.Type;

export const LinearProjectMappingResponse = Schema.Struct({
  connected: Schema.Boolean,
  workspaceName: Schema.NullOr(Schema.String),
  mapping: Schema.NullOr(LinearProjectMapping),
});
export type LinearProjectMappingResponse = typeof LinearProjectMappingResponse.Type;

export const LinearIssue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  url: Schema.String,
  stateName: Schema.NullOr(Schema.String),
  stateType: Schema.NullOr(Schema.String),
  priority: Schema.Number,
  priorityLabel: Schema.String,
  assigneeName: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  updatedAt: Schema.String,
});
export type LinearIssue = typeof LinearIssue.Type;

export const LinearProjectIssuesResponse = Schema.Struct({
  connected: Schema.Boolean,
  workspaceName: Schema.NullOr(Schema.String),
  mapping: Schema.NullOr(LinearProjectMapping),
  issues: Schema.Array(LinearIssue),
});
export type LinearProjectIssuesResponse = typeof LinearProjectIssuesResponse.Type;

/** Basic shape check for a Linear personal API key before calling api.linear.app. */
export const linearTokenIssue = (raw: string): string | null => {
  const token = raw.trim();
  if (token.length < 1 || token.length > 512 || /\s|\p{Cc}/u.test(token)) {
    return "Enter a Linear API key without spaces.";
  }
  if (!token.startsWith("lin_api_")) {
    return "A Linear personal API key starts with lin_api_. Create one in Linear under Settings → Security & access → Personal API keys.";
  }
  return null;
};

/** Basic validation for a project's Linear team and optional project mapping. */
export const linearMappingIssue = (input: LinearProjectMappingInput): string | null => {
  if (input.teamId.trim() === "" || input.teamKey.trim() === "" || input.teamName.trim() === "") {
    return "Select a Linear team.";
  }
  if (
    (input.linearProjectId !== null && input.linearProjectId.trim() === "") ||
    (input.linearProjectId !== null &&
      (input.linearProjectName === null || input.linearProjectName.trim() === ""))
  ) {
    return "Linear project selection is incomplete.";
  }
  return null;
};
