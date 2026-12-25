import { JiraRejected } from "@mend/api-contracts";
import type { OrganizationId, ProjectId } from "@mend/domain";
import type { JiraProjectMapping } from "@mend/domain/workbench";
import { Effect, Redacted } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

const siteUrl = "https://acme.atlassian.net";
const email = "alice@acme.example";
const token = "ATATT3x_synthetic_org_jira_canary_token_12345";

describe("organization Jira integration API", () => {
  let api: TenancyApi;
  const connections = new Map<
    OrganizationId,
    {
      siteUrl: string;
      siteName: string;
      email: string;
      accountName: string;
      sealedToken: string;
      updatedAt: Date;
    }
  >();
  const mappings = new Map<ProjectId, { orgId: OrganizationId; mapping: JiraProjectMapping }>();
  const audited: Array<string> = [];

  beforeAll(async () => {
    api = await createTenancyApi(undefined, {
      implement: {
        cipher: {
          encrypt: () => Effect.succeed("v1.sealed-jira-canary"),
          decrypt: () => Effect.succeed(token),
        },
        audit: {
          record: (event) =>
            Effect.sync(() => {
              audited.push(event.action);
            }),
        },
        jira: {
          connection: (orgId) => Effect.succeed(connections.get(orgId) ?? null),
          saveConnection: (orgId, input) =>
            Effect.sync(() => {
              connections.set(orgId, { ...input, updatedAt: new Date(0) });
            }),
          disconnect: (orgId) =>
            Effect.sync(() => {
              for (const [pid, entry] of mappings) {
                if (entry.orgId === orgId) mappings.delete(pid);
              }
              return connections.delete(orgId);
            }),
          projectMapping: (projectId) => Effect.succeed(mappings.get(projectId)?.mapping ?? null),
          saveProjectMapping: (projectId, orgId, input) =>
            Effect.sync(() => {
              const mapping: JiraProjectMapping = {
                projectId,
                ...input,
                updatedAt: new Date(0),
              };
              mappings.set(projectId, { orgId, mapping });
              return mapping;
            }),
          removeProjectMapping: (projectId) => Effect.succeed(mappings.delete(projectId)),
        },
        jiraApi: {
          identity: (creds) =>
            creds.siteUrl === siteUrl &&
            creds.email === email &&
            Redacted.value(creds.token) === token
              ? Effect.succeed({
                  siteUrl,
                  siteName: "Acme Jira",
                  email,
                  accountName: "Alice",
                })
              : Effect.fail(new JiraRejected({ message: "Jira refused these credentials." })),
          projects: () =>
            Effect.succeed([
              { id: "10001", key: "PLAT", name: "Platform", projectTypeKey: "software" },
              { id: "10002", key: "OPS", name: "Operations", projectTypeKey: "service_desk" },
            ]),
          epics: (_creds, projectKey) =>
            Effect.succeed(
              projectKey === "PLAT"
                ? [
                    {
                      id: "20001",
                      key: "PLAT-10",
                      summary: "Workspace isolation",
                      statusName: "In Progress",
                    },
                  ]
                : [],
            ),
          issues: (_creds, input) =>
            Effect.succeed(
              input.includeCompleted
                ? [
                    {
                      id: "30001",
                      key: "PLAT-77",
                      title: "Allowlist mcp.atlassian.com in egress guard",
                      description: "Add mcp.atlassian.com when org connects Jira.",
                      url: `${siteUrl}/browse/PLAT-77`,
                      issueType: "Story",
                      statusName: "In Progress",
                      statusCategory: "In Progress",
                      priorityName: "High",
                      assigneeName: "Alice",
                      epicKey: "PLAT-10",
                      epicSummary: "Workspace isolation",
                      labels: ["security"],
                      components: ["network"],
                      updatedAt: "2026-12-25T12:00:00.000Z",
                    },
                    {
                      id: "30002",
                      key: "PLAT-12",
                      title: "Shipped migration",
                      description: null,
                      url: `${siteUrl}/browse/PLAT-12`,
                      issueType: "Task",
                      statusName: "Done",
                      statusCategory: "Done",
                      priorityName: "Medium",
                      assigneeName: null,
                      epicKey: null,
                      epicSummary: null,
                      labels: [],
                      components: [],
                      updatedAt: "2026-12-20T12:00:00.000Z",
                    },
                  ]
                : [
                    {
                      id: "30001",
                      key: "PLAT-77",
                      title: "Allowlist mcp.atlassian.com in egress guard",
                      description: "Add mcp.atlassian.com when org connects Jira.",
                      url: `${siteUrl}/browse/PLAT-77`,
                      issueType: "Story",
                      statusName: "In Progress",
                      statusCategory: "In Progress",
                      priorityName: "High",
                      assigneeName: "Alice",
                      epicKey: "PLAT-10",
                      epicSummary: "Workspace isolation",
                      labels: ["security"],
                      components: ["network"],
                      updatedAt: "2026-12-25T12:00:00.000Z",
                    },
                  ],
            ),
        },
      },
    });
  });

  afterAll(async () => api.dispose());

  it("enforces org ownership, seals tokens, maps projects/epics, and serves live Jira issues", async () => {
    expect((await api.request(null, "GET", "/api/organization/jira")).status).toBe(401);

    // Non-owner member cannot connect Jira.
    const memberConnect = await api.request("carol", "PUT", "/api/organization/jira", {
      siteUrl,
      email,
      token,
    });
    expect(memberConnect.status).toBe(404);

    // Unsafe site URL rejected before calling Jira.
    const badUrl = await api.request("alice", "PUT", "/api/organization/jira", {
      siteUrl: "http://127.0.0.1:8080",
      email,
      token,
    });
    expect(badUrl.status).toBe(422);

    // Invalid token rejected by Jira identity check.
    const badToken = await api.request("alice", "PUT", "/api/organization/jira", {
      siteUrl,
      email,
      token: "ATATT3x_wrong_token",
    });
    expect(badToken.status).toBe(422);

    // Owner connects Jira and token never leaks.
    const connected = await api.request("alice", "PUT", "/api/organization/jira", {
      siteUrl: "acme.atlassian.net/",
      email,
      token,
    });
    expect(connected.status).toBe(200);
    const connectedText = await connected.text();
    expect(connectedText).not.toContain(token);
    expect(JSON.parse(connectedText)).toEqual({
      connected: true,
      siteUrl,
      siteName: "Acme Jira",
      email,
      accountName: "Alice",
    });

    // Org-A member reads status; org-B stays isolated.
    const status = await api.request("carol", "GET", "/api/organization/jira");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      connected: true,
      siteUrl,
      siteName: "Acme Jira",
      email,
      accountName: "Alice",
    });
    const otherOrg = await api.request("bob", "GET", "/api/organization/jira");
    expect(await otherOrg.json()).toEqual({
      connected: false,
      siteUrl: null,
      siteName: null,
      email: null,
      accountName: null,
      updatedAt: null,
    });

    const projects = await api.request("carol", "GET", "/api/organization/jira/projects");
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual({
      projects: [
        { id: "10001", key: "PLAT", name: "Platform", projectTypeKey: "software" },
        { id: "10002", key: "OPS", name: "Operations", projectTypeKey: "service_desk" },
      ],
    });

    const epics = await api.request("carol", "GET", "/api/organization/jira/epics?project=PLAT");
    expect(epics.status).toBe(200);
    expect(await epics.json()).toEqual({
      epics: [
        {
          id: "20001",
          key: "PLAT-10",
          summary: "Workspace isolation",
          statusName: "In Progress",
        },
      ],
    });

    const sharedProject = ids("shared-a").project;
    const savedMap = await api.request("alice", "PUT", `/api/projects/${sharedProject}/jira`, {
      jiraProjectId: "10001",
      jiraProjectKey: "PLAT",
      jiraProjectName: "Platform",
      jiraEpicKey: "PLAT-10",
      jiraEpicSummary: "Workspace isolation",
    });
    expect(savedMap.status).toBe(200);
    expect(await savedMap.json()).toMatchObject({
      projectId: sharedProject,
      jiraProjectKey: "PLAT",
      jiraEpicKey: "PLAT-10",
    });

    const activeIssues = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/jira/issues`,
    );
    expect(activeIssues.status).toBe(200);
    expect(await activeIssues.json()).toMatchObject({
      connected: true,
      issues: [{ key: "PLAT-77", epicKey: "PLAT-10" }],
    });

    const filteredAll = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/jira/issues?includeCompleted=true&query=migration`,
    );
    expect(await filteredAll.json()).toMatchObject({
      connected: true,
      issues: [{ key: "PLAT-12" }],
    });

    const disconnected = await api.request("alice", "DELETE", "/api/organization/jira");
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toEqual({ removed: true });

    const afterDisconnect = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/jira/issues`,
    );
    expect(await afterDisconnect.json()).toEqual({
      connected: false,
      siteName: null,
      siteUrl: null,
      mapping: null,
      issues: [],
    });

    expect(audited).toEqual(["jira.connected", "jira.project_mapped", "jira.disconnected"]);
  });
});
