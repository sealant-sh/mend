---
title: Sentry
description:
  Connect Sentry Cloud or your own Sentry server once, and every session can read your
  organization's issues and traces.
sidebar:
  order: 5
---

An owner connects Sentry once for the organization. Every new Claude, Codex, pi and Antigravity
session then has a `sentry` MCP server, so an agent can look up an issue, its stack trace and its
trace while it works on the code.

## Connect Sentry

You need a token from an internal integration in Sentry:

1. In Sentry, open **Settings → Custom Integrations**, choose **Create New Integration**, then
   **Internal Integration**.
2. Give it read access to Organization, Project, and Issue & Event. Those are the scopes `org:read`,
   `project:read` and `event:read`.
3. Save it and copy its token.

A Sentry organization token, which starts with `sntrys_`, doesn't work: Sentry lets it upload
releases, not read issues.

Then, in Mend:

1. Open **Settings → Organization → Integrations** and choose **Connect Sentry…**. Only owners can.
2. Choose **Sentry Cloud** and its data region, or **Your own server** and its URL. The address must
   use HTTPS, and Mend's server and your workspaces must both be able to reach it.
3. Enter the organization's slug, the part after `/organizations/` in a Sentry URL, and the token.

Mend asks Sentry for the organization and the token's scopes before it saves anything, and names any
scope that is missing. It keeps the token encrypted and never shows it again. **Replace token…**
swaps it. Connecting to another Sentry organization clears every project's choice of Sentry
projects.

## Choose a project's Sentry projects

In a project's **Settings → General → Sentry**, choose the Sentry projects that report on its code
and the environment to start from. Mend names them to the agent in the workspace note. The agent can
still read the organization's other Sentry projects, for example to follow a trace into another
service.

**Runtime health on the Feature map** is saved now and has no effect yet. The Feature map starts
reading Sentry in a later release.

## Let agents change issues

Sessions only read. To let agents resolve, assign and comment on issues, turn on **Agents can change
Sentry issues**. It needs a token with `event:write` (Issue & Event: Read & Write).

With the switch off, Mend leaves out the tools that change issues. The token itself is in a file the
agent's user can read, so to rule out changes altogether, use a token without `event:write`.

## In a session

- A server of your own named `sentry` ([your MCP servers](/guides/mcp-servers/)) replaces the
  organization's in your sessions.
- Mend runs Sentry's own MCP server in the workspace, at a fixed version. It needs Node.js 22.15 or
  later, or bun, which Mend's default packages include. A custom image needs one of the two.
- The first start in a workspace downloads it from npm, or from Mend's npm mirror when your server
  has one. Under Restricted egress, a server without the mirror needs `registry.npmjs.org` in the
  policy's hosts. The Sentry server's own host is allowed without listing it.
- pi needs an MCP extension in its profile, as for any MCP server.
- A session that is already running keeps the servers it started with.

Connecting, replacing, disconnecting, the switch and each project's choice are in the organization's
audit log.
