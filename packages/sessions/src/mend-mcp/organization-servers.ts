/**
 * The MCP servers an organization's integrations give every session (`linear`, `jira`, `sentry`):
 * what each one is, and the hosts it needs. Pure but for the hosts, which are read from the
 * organization's connections. The engine unseals and writes them (`PersonalMcpDelivery`).
 */
import type { McpServersRepo, OrganizationSentryForProject } from "@mend/db";
import type { ProjectId } from "@mend/domain";
import {
  isSentryCloudUrl,
  McpServerName,
  McpServerUrl,
  SENTRY_CLOUD_URLS,
  sentryTokenCanWrite,
} from "@mend/domain/workbench";
import { Effect } from "effect";

import type { UnsealedMcpServer } from "./personal.ts";

/** Linear's official Streamable HTTP MCP server, delivered when the organization connects Linear. */
export const LINEAR_MCP_SERVER_NAME = McpServerName.make("linear");
export const LINEAR_MCP_URL = McpServerUrl.make("https://mcp.linear.app/mcp");
const LINEAR_MCP_HOST = "mcp.linear.app";

/** Atlassian's official remote Streamable HTTP MCP server, delivered when the organization connects Jira. */
export const JIRA_MCP_SERVER_NAME = McpServerName.make("jira");
export const JIRA_MCP_URL = McpServerUrl.make("https://mcp.atlassian.com/v2/mcp");
const JIRA_MCP_HOST = "mcp.atlassian.com";

const SENTRY_MCP_SERVER_NAME = McpServerName.make("sentry");

/**
 * Sentry's own stdio MCP server, at a version Mend has read and run. Its hosted server signs in
 * with OAuth on sentry.io only, so it cannot use an organization's token or its own server. The
 * version decides the names below: 4.9.0 takes `SENTRY_AUTH_TOKEN` (`SENTRY_ACCESS_TOKEN` is
 * deprecated) and ignores `SENTRY_ORG` and `SENTRY_PROJECT`.
 */
const SENTRY_MCP_PACKAGE = "@sentry/mcp-server@4.9.0";

/**
 * Starts the server on whichever runtime can: it needs Node 22.15, and Ubuntu's images carry Node
 * 18 beside bun, which runs it too. `$1` is Mend's npm mirror, empty for none, used when it answers
 * and no other registry is set; the rest are the server's arguments. It runs in a directory of its
 * own, so the repository's `.npmrc` cannot choose where the package comes from, and nothing it
 * keeps lands in the person's home. The token comes in its environment and is never named here.
 */
const SENTRY_MCP_LAUNCH = `
mirror=$1; shift
dir=$(mktemp -d) && cd "$dir" || exit 1
export SENTRY_CONFIG_DIR="$dir" SENTRY_CLI_NO_TELEMETRY=1 SENTRY_CLI_NO_UPDATE_CHECK=1
if [ -n "$mirror" ] && [ "$(npm config get registry 2>/dev/null)" = "https://registry.npmjs.org/" ] &&
  node -e 'fetch(process.argv[1]+"-/ping",{signal:AbortSignal.timeout(2000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))' "$mirror" 2>/dev/null
then export npm_config_registry="$mirror"; fi
if command -v npx >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=15)?0:1)' 2>/dev/null
then exec npx -y ${SENTRY_MCP_PACKAGE} "$@"
elif command -v bun >/dev/null 2>&1
then exec bun x --bun ${SENTRY_MCP_PACKAGE} "$@"
fi
echo "mend: the sentry MCP server needs Node.js 22.15 or later, or bun, in this workspace image" >&2
exit 1
`;

/** Reading issues, events, traces and releases; and, only with `triage`, changing issues. */
const skillsOf = (connection: OrganizationSentryForProject): string =>
  connection.allowAgentWrites && sentryTokenCanWrite(connection.scopes)
    ? "inspect,triage"
    : "inspect";

/**
 * The organization's `sentry` server for a project's sessions, limited to the connected Sentry
 * organization. It is not limited to the project's own Sentry projects, which the server would
 * enforce by hiding every other one: a trace that starts in another service stays readable. The
 * agent is told which are the project's own (`sentryProjectsNote`).
 */
export const sentryMcpServer = (
  connection: OrganizationSentryForProject,
  token: string,
  npmMirror: string | null,
): UnsealedMcpServer => ({
  name: SENTRY_MCP_SERVER_NAME,
  transport: {
    _tag: "stdio",
    command: "/bin/sh",
    args: [
      "-c",
      SENTRY_MCP_LAUNCH,
      "mend-sentry-mcp",
      npmMirror ?? "",
      "mcp",
      "--skills",
      skillsOf(connection),
      `${connection.organizationSlug}/`,
    ],
  },
  secrets: { SENTRY_AUTH_TOKEN: token, SENTRY_HOST: connection.url },
});

/** Hosts as `networkPolicyFor` takes them, with a port when it is not HTTPS's own. */
const sentryHosts = (url: string): ReadonlyArray<string> =>
  // Sentry Cloud answers for an organization from its region, whichever address was entered.
  (isSentryCloudUrl(url) ? SENTRY_CLOUD_URLS : [url]).map((each) => new URL(each).host);

/**
 * The hosts a Restricted workspace needs for its organization's servers. A connection that cannot
 * be read adds none, and the launch goes on without that server's host.
 */
export const organizationMcpHosts = (
  mcpServers: McpServersRepo["Service"],
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.all(
    [
      mcpServers
        .organizationLinearForProject(projectId)
        .pipe(Effect.map((linear) => (linear === null ? [] : [LINEAR_MCP_HOST]))),
      mcpServers
        .organizationJiraForProject(projectId)
        .pipe(Effect.map((jira) => (jira === null ? [] : [JIRA_MCP_HOST]))),
      mcpServers
        .organizationSentryForProject(projectId)
        .pipe(Effect.map((sentry) => (sentry === null ? [] : sentryHosts(sentry.url)))),
    ].map((hosts) => hosts.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))),
  ).pipe(Effect.map((hosts) => hosts.flat()));

/** The workspace note's lines on a project's own Sentry projects; empty when it has none. */
export const sentryProjectsNote = (connection: OrganizationSentryForProject | null): string =>
  connection === null || connection.projectSlugs.length === 0
    ? ""
    : `## Sentry\n\n` +
      `This repository reports to ${connection.projectSlugs.map((slug) => `\`${slug}\``).join(", ")} ` +
      `in Sentry` +
      (connection.environment === null
        ? ""
        : `, and its environment to read is \`${connection.environment}\``) +
      `. Start there when you use the \`sentry\` MCP server; it can read the organization's other ` +
      `projects too.\n\n`;
