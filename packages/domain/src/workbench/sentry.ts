import { Schema } from "effect";

import { ProjectId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";

/** Sentry Cloud's own addresses: the shared one, and one per data region. */
export const SENTRY_CLOUD_URLS = [
  "https://sentry.io",
  "https://us.sentry.io",
  "https://de.sentry.io",
] as const;

/** Every scope a session or the Feature map reads with. */
export const SENTRY_READ_SCOPES = ["org:read", "project:read", "event:read"] as const;
/** What resolving, assigning or commenting on an issue takes. */
export const SENTRY_WRITE_SCOPE = "event:write";

/** The most Sentry projects one Mend project maps to. */
export const SENTRY_PROJECTS_MAX = 20;

/** An organization's Sentry connection as an owner enters it; the token is write-only once saved. */
export const SentryConnectionInput = Schema.Struct({
  url: Schema.String,
  organizationSlug: Schema.String,
  token: Schema.RedactedFromValue(Schema.String),
});
export type SentryConnectionInput = typeof SentryConnectionInput.Type;

export const SentryConnectionStatus = Schema.Struct({
  url: Schema.String,
  organizationSlug: Schema.String,
  organizationName: Schema.String,
  /** The scopes Sentry gave the token when Mend last checked it. */
  scopes: Schema.Array(Schema.String),
  /** Whether the token can change issues at all: the switch below needs it. */
  tokenCanWrite: Schema.Boolean,
  allowAgentWrites: Schema.Boolean,
  updatedAt: Timestamp,
});
export type SentryConnectionStatus = typeof SentryConnectionStatus.Type;

export const SentryOrgStatus = Schema.Struct({
  connection: Schema.NullOr(SentryConnectionStatus),
});
export type SentryOrgStatus = typeof SentryOrgStatus.Type;

export const SentryAgentWritesInput = Schema.Struct({ allowed: Schema.Boolean });
export type SentryAgentWritesInput = typeof SentryAgentWritesInput.Type;

export const SentryRemoved = Schema.Struct({ removed: Schema.Boolean });
export type SentryRemoved = typeof SentryRemoved.Type;

export const SentryProject = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  platform: Schema.NullOr(Schema.String),
});
export type SentryProject = typeof SentryProject.Type;

export const SentryProjectsResponse = Schema.Struct({
  projects: Schema.Array(SentryProject),
  /** The organization has more projects than Mend lists. */
  truncated: Schema.Boolean,
});
export type SentryProjectsResponse = typeof SentryProjectsResponse.Type;

export const SentryEnvironmentsResponse = Schema.Struct({
  environments: Schema.Array(Schema.String),
});
export type SentryEnvironmentsResponse = typeof SentryEnvironmentsResponse.Type;

/** Which Sentry projects report on a project's code. No projects: none is chosen. */
export const SentryProjectMappingInput = Schema.Struct({
  sentryProjectSlugs: Schema.Array(Schema.String),
  /** Null reads every environment. */
  environment: Schema.NullOr(Schema.String),
  runtimeHealthEnabled: Schema.Boolean,
});
export type SentryProjectMappingInput = typeof SentryProjectMappingInput.Type;

export const SentryProjectMapping = Schema.Struct({
  projectId: ProjectId,
  ...SentryProjectMappingInput.fields,
  updatedAt: Timestamp,
});
export type SentryProjectMapping = typeof SentryProjectMapping.Type;

export const SentryProjectMappingResponse = Schema.Struct({
  connection: Schema.NullOr(Schema.Struct({ url: Schema.String, organizationSlug: Schema.String })),
  mapping: Schema.NullOr(SentryProjectMapping),
});
export type SentryProjectMappingResponse = typeof SentryProjectMappingResponse.Type;

/** Sentry's slugs: they also reach a command line, so nothing outside this set is taken. */
const SLUG = /^[a-z0-9_][a-z0-9_-]{0,99}$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const isCloudHost = (host: string): boolean => host === "sentry.io" || host.endsWith(".sentry.io");

/** Whether a normalized Sentry address is Sentry Cloud, not a server of the organization's own. */
export const isSentryCloudUrl = (url: string): boolean => {
  try {
    return isCloudHost(new URL(url).hostname);
  } catch {
    return false;
  }
};

/**
 * Whether two connections name one Sentry organization. Sentry Cloud's addresses are one server:
 * an organization keeps its slug and projects whichever region's address it is reached by.
 */
export const isSameSentryOrganization = (
  a: { readonly url: string; readonly organizationSlug: string },
  b: { readonly url: string; readonly organizationSlug: string },
): boolean =>
  a.organizationSlug === b.organizationSlug &&
  (a.url === b.url || (isSentryCloudUrl(a.url) && isSentryCloudUrl(b.url)));

/** This machine, the link-local range (cloud metadata), or no address at all. */
const isServersOwnHost = (host: string): boolean =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host === "metadata.google.internal" ||
  host.startsWith("[") ||
  (IPV4.test(host) && /^(?:127|0|169\.254)\./.test(host));

const refuse = (issue: string) => ({ ok: false, issue }) as const;

/**
 * A Sentry server's address as Mend keeps it: an https origin. A server of the organization's own
 * may sit on a private network, so a private address is taken; Mend's own machine and the
 * link-local range are not.
 */
export const normalizeSentryUrl = (
  raw: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly issue: string } => {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 255 || /\s|\p{Cc}/u.test(trimmed)) {
    return refuse("Enter your Sentry server's address, such as https://sentry.example.com.");
  }
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return refuse("Enter a valid Sentry address, such as https://sentry.example.com.");
  }
  if (parsed.protocol !== "https:") return refuse("The Sentry address must use HTTPS.");
  if (parsed.username !== "" || parsed.password !== "") {
    return refuse("Remove the user name and password from the Sentry address.");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return refuse("Enter the Sentry address without a path, such as https://sentry.example.com.");
  }
  const host = parsed.hostname;
  if (isServersOwnHost(host) || !host.includes(".")) {
    return refuse("Enter an address Mend's server and its workspaces can both reach.");
  }
  if (isCloudHost(host) && !SENTRY_CLOUD_URLS.some((url) => url === parsed.origin)) {
    return refuse("This is Sentry Cloud. Choose Sentry Cloud and enter the organization's slug.");
  }
  return { ok: true, url: parsed.origin };
};

/** What is wrong with a connection's slug or token before Mend asks Sentry, or null. */
export const sentryConnectionIssue = (input: {
  readonly url: string;
  readonly organizationSlug: string;
  readonly token: string;
}): string | null => {
  const url = normalizeSentryUrl(input.url);
  if (!url.ok) return url.issue;
  if (!SLUG.test(input.organizationSlug.trim())) {
    return "Enter the organization's slug as Sentry shows it, such as acme.";
  }
  const token = input.token.trim();
  if (token === "" || token.length > 2048 || !/^[\x21-\x7e]+$/.test(token)) {
    return "Enter a Sentry auth token without spaces.";
  }
  return null;
};

/** Whether `granted` allows `scope`: Sentry's admin covers write and read, and write covers read. */
const grants = (granted: ReadonlyArray<string>, scope: string): boolean => {
  const [area, level] = scope.split(":");
  const enough = level === "read" ? ["read", "write", "admin"] : ["write", "admin"];
  return enough.some((held) => granted.includes(`${area}:${held}`));
};

/** The read scopes a token lacks, in the order Mend asks for them. */
export const missingSentryScopes = (granted: ReadonlyArray<string>): ReadonlyArray<string> =>
  SENTRY_READ_SCOPES.filter((scope) => !grants(granted, scope));

/** Whether a token with these scopes can resolve, assign or comment on issues. */
export const sentryTokenCanWrite = (granted: ReadonlyArray<string>): boolean =>
  grants(granted, SENTRY_WRITE_SCOPE);

/** What is wrong with a project's Sentry mapping, or null. */
export const sentryMappingIssue = (input: SentryProjectMappingInput): string | null => {
  const slugs = input.sentryProjectSlugs;
  if (slugs.length > SENTRY_PROJECTS_MAX) {
    return `Choose at most ${SENTRY_PROJECTS_MAX} Sentry projects.`;
  }
  if (slugs.some((slug) => !SLUG.test(slug))) return "One of these is not a Sentry project slug.";
  if (new Set(slugs).size !== slugs.length) return "Choose each Sentry project once.";
  // Sentry's own rule for an environment's name, less the backtick: the workspace note quotes it.
  if (input.environment !== null && !/^[^\n\r\f/`]{1,64}$/.test(input.environment)) {
    return "This is not a Sentry environment.";
  }
  return null;
};
