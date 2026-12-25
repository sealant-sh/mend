import { Schema } from "effect";

import { ProjectId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";

/** Organization-level Jira Cloud credentials; the API token is write-only once saved. */
export const JiraConnectionInput = Schema.Struct({
  siteUrl: Schema.String,
  email: Schema.String,
  token: Schema.RedactedFromValue(Schema.String),
});
export type JiraConnectionInput = typeof JiraConnectionInput.Type;

export const JiraOrgStatus = Schema.Struct({
  connected: Schema.Boolean,
  siteUrl: Schema.NullOr(Schema.String),
  siteName: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  accountName: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Timestamp),
});
export type JiraOrgStatus = typeof JiraOrgStatus.Type;

export const JiraConnectedResult = Schema.Struct({
  connected: Schema.Boolean,
  siteUrl: Schema.String,
  siteName: Schema.String,
  email: Schema.String,
  accountName: Schema.String,
});
export type JiraConnectedResult = typeof JiraConnectedResult.Type;

export const JiraRemoved = Schema.Struct({
  removed: Schema.Boolean,
});
export type JiraRemoved = typeof JiraRemoved.Type;

export const JiraProject = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  projectTypeKey: Schema.NullOr(Schema.String),
});
export type JiraProject = typeof JiraProject.Type;

export const JiraProjectsResponse = Schema.Struct({
  projects: Schema.Array(JiraProject),
});
export type JiraProjectsResponse = typeof JiraProjectsResponse.Type;

export const JiraEpic = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  summary: Schema.String,
  statusName: Schema.NullOr(Schema.String),
});
export type JiraEpic = typeof JiraEpic.Type;

export const JiraEpicsResponse = Schema.Struct({
  epics: Schema.Array(JiraEpic),
});
export type JiraEpicsResponse = typeof JiraEpicsResponse.Type;

export const JiraProjectMappingInput = Schema.Struct({
  jiraProjectId: Schema.String,
  jiraProjectKey: Schema.String,
  jiraProjectName: Schema.String,
  jiraEpicKey: Schema.NullOr(Schema.String),
  jiraEpicSummary: Schema.NullOr(Schema.String),
});
export type JiraProjectMappingInput = typeof JiraProjectMappingInput.Type;

export const JiraProjectMapping = Schema.Struct({
  projectId: ProjectId,
  jiraProjectId: Schema.String,
  jiraProjectKey: Schema.String,
  jiraProjectName: Schema.String,
  jiraEpicKey: Schema.NullOr(Schema.String),
  jiraEpicSummary: Schema.NullOr(Schema.String),
  updatedAt: Timestamp,
});
export type JiraProjectMapping = typeof JiraProjectMapping.Type;

export const JiraProjectMappingResponse = Schema.Struct({
  connected: Schema.Boolean,
  siteName: Schema.NullOr(Schema.String),
  siteUrl: Schema.NullOr(Schema.String),
  mapping: Schema.NullOr(JiraProjectMapping),
});
export type JiraProjectMappingResponse = typeof JiraProjectMappingResponse.Type;

export const JiraIssue = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  url: Schema.String,
  issueType: Schema.NullOr(Schema.String),
  statusName: Schema.NullOr(Schema.String),
  statusCategory: Schema.NullOr(Schema.String),
  priorityName: Schema.NullOr(Schema.String),
  assigneeName: Schema.NullOr(Schema.String),
  epicKey: Schema.NullOr(Schema.String),
  epicSummary: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  components: Schema.Array(Schema.String),
  updatedAt: Schema.String,
});
export type JiraIssue = typeof JiraIssue.Type;

export const JiraProjectIssuesResponse = Schema.Struct({
  connected: Schema.Boolean,
  siteName: Schema.NullOr(Schema.String),
  siteUrl: Schema.NullOr(Schema.String),
  mapping: Schema.NullOr(JiraProjectMapping),
  issues: Schema.Array(JiraIssue),
});
export type JiraProjectIssuesResponse = typeof JiraProjectIssuesResponse.Type;

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/;
const PRIVATE_HOST_SUFFIX = /\.(?:local|internal|localhost|home\.arpa)$/i;

/**
 * Normalize and validate a Jira Cloud site URL (e.g. `https://acme.atlassian.net`).
 * Rejects non-HTTPS schemes, embedded credentials, paths, IP literals, and local hostnames.
 */
export const normalizeJiraSiteUrl = (
  raw: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly issue: string } => {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 255 || /\s|\p{Cc}/u.test(trimmed)) {
    return {
      ok: false,
      issue: "Enter your Jira site address, such as https://your-team.atlassian.net.",
    };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return {
      ok: false,
      issue: "Enter a valid Jira site address, such as https://your-team.atlassian.net.",
    };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, issue: "Jira site URL must use HTTPS." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, issue: "Remove credentials from the Jira site URL." };
  }
  if (
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return {
      ok: false,
      issue:
        "Enter the base Jira site URL without a path, such as https://your-team.atlassian.net.",
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    !host.includes(".") ||
    IP_LITERAL.test(host) ||
    PRIVATE_HOST_SUFFIX.test(host)
  ) {
    return {
      ok: false,
      issue: "Enter a reachable Jira Cloud site hostname, such as https://your-team.atlassian.net.",
    };
  }
  return { ok: true, url: parsed.origin };
};

/** Basic shape check for Jira site URL, Atlassian account email, and API token before calling Jira. */
export const jiraConnectionIssue = (input: {
  readonly siteUrl: string;
  readonly email: string;
  readonly token: string;
}): string | null => {
  const site = normalizeJiraSiteUrl(input.siteUrl);
  if (!site.ok) return site.issue;
  const email = input.email.trim();
  if (
    email.length < 3 ||
    email.length > 320 ||
    /\s|\p{Cc}/u.test(email) ||
    !email.includes("@") ||
    email.startsWith("@") ||
    email.endsWith("@")
  ) {
    return "Enter the Atlassian account email address associated with the API token.";
  }
  const token = input.token.trim();
  if (token.length < 1 || token.length > 2048 || /\s|\p{Cc}/u.test(token)) {
    return "Enter an Atlassian API token without spaces.";
  }
  return null;
};

/** Basic validation for a project's Jira project/space and optional Epic mapping. */
export const jiraMappingIssue = (input: JiraProjectMappingInput): string | null => {
  if (
    input.jiraProjectId.trim() === "" ||
    input.jiraProjectKey.trim() === "" ||
    input.jiraProjectName.trim() === ""
  ) {
    return "Select a Jira project.";
  }
  if (
    (input.jiraEpicKey !== null && input.jiraEpicKey.trim() === "") ||
    (input.jiraEpicKey !== null &&
      (input.jiraEpicSummary === null || input.jiraEpicSummary.trim() === ""))
  ) {
    return "Jira epic selection is incomplete.";
  }
  return null;
};
