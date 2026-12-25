import { LinearRejected } from "@mend/api-contracts";
import type { OrganizationId, ProjectId } from "@mend/domain";
import type { LinearProjectMapping } from "@mend/domain/workbench";
import { Effect, Redacted } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

const token = "lin_api_synthetic_org_canary_token_12345";

describe("organization Linear integration API", () => {
  let api: TenancyApi;
  const connections = new Map<
    OrganizationId,
    {
      sealedToken: string;
      workspaceName: string;
      workspaceUrlKey: string;
      updatedAt: Date;
    }
  >();
  const mappings = new Map<ProjectId, { orgId: OrganizationId; mapping: LinearProjectMapping }>();
  const audited: Array<string> = [];

  beforeAll(async () => {
    api = await createTenancyApi(undefined, {
      implement: {
        cipher: {
          encrypt: () => Effect.succeed("v1.sealed-linear-canary"),
          decrypt: () => Effect.succeed(token),
        },
        audit: {
          record: (event) =>
            Effect.sync(() => {
              audited.push(event.action);
            }),
        },
        linear: {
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
              const mapping: LinearProjectMapping = {
                projectId,
                ...input,
                updatedAt: new Date(0),
              };
              mappings.set(projectId, { orgId, mapping });
              return mapping;
            }),
          removeProjectMapping: (projectId) => Effect.succeed(mappings.delete(projectId)),
        },
        linearApi: {
          identity: (credential) =>
            Redacted.value(credential) === token
              ? Effect.succeed({ id: "lin-org-1", name: "UP Workspace", urlKey: "up" })
              : Effect.fail(new LinearRejected({ message: "Linear refused this API key." })),
          teams: () =>
            Effect.succeed([
              { id: "team-up", key: "UP", name: "UP Engineering" },
              { id: "team-ops", key: "OPS", name: "Operations" },
            ]),
          teamProjects: (_credential, teamId) =>
            Effect.succeed(
              teamId === "team-up"
                ? [{ id: "proj-core", name: "Core Platform", state: "started", description: null }]
                : [],
            ),
          initiatives: () =>
            Effect.succeed([
              {
                id: "init-1",
                name: "Self-serve onboarding",
                status: "Active",
                description: "Faster first setup.",
              },
            ]),
          issues: (_credential, input) =>
            Effect.succeed(
              input.includeCompleted
                ? [
                    {
                      id: "iss-1",
                      identifier: "UP-42",
                      title: "Sync campaign budgets",
                      description: "Keep campaign budgets in sync with daily spend.",
                      url: "https://linear.app/up/issue/UP-42",
                      stateName: "In Progress",
                      stateType: "started",
                      priority: 2,
                      priorityLabel: "High",
                      assigneeName: "Yiannis",
                      labels: ["backend"],
                      updatedAt: "2026-12-24T12:00:00.000Z",
                    },
                    {
                      id: "iss-2",
                      identifier: "UP-10",
                      title: "Shipped fix",
                      description: null,
                      url: "https://linear.app/up/issue/UP-10",
                      stateName: "Done",
                      stateType: "completed",
                      priority: 3,
                      priorityLabel: "Medium",
                      assigneeName: null,
                      labels: [],
                      updatedAt: "2026-12-20T12:00:00.000Z",
                    },
                  ]
                : [
                    {
                      id: "iss-1",
                      identifier: "UP-42",
                      title: "Sync campaign budgets",
                      description: "Keep campaign budgets in sync with daily spend.",
                      url: "https://linear.app/up/issue/UP-42",
                      stateName: "In Progress",
                      stateType: "started",
                      priority: 2,
                      priorityLabel: "High",
                      assigneeName: "Yiannis",
                      labels: ["backend"],
                      updatedAt: "2026-12-24T12:00:00.000Z",
                    },
                  ],
            ),
        },
      },
    });
  });

  afterAll(async () => api.dispose());

  it("enforces org ownership on key writes, seals keys, maps projects, and serves live issues", async () => {
    expect((await api.request(null, "GET", "/api/organization/linear")).status).toBe(401);

    // Non-owner member in org-A cannot connect Linear (alice is org-A owner; carol is member).
    const memberConnect = await api.request("carol", "PUT", "/api/organization/linear", { token });
    expect(memberConnect.status).toBe(404);

    // Invalid key prefix is rejected before calling Linear.
    const badPrefix = await api.request("alice", "PUT", "/api/organization/linear", {
      token: "not-a-linear-key",
    });
    expect(badPrefix.status).toBe(422);

    // Unrecognized key fails live validation.
    const badKey = await api.request("alice", "PUT", "/api/organization/linear", {
      token: "lin_api_wrong_key",
    });
    expect(badKey.status).toBe(422);

    // Owner connects Linear and token never leaks in responses.
    const connected = await api.request("alice", "PUT", "/api/organization/linear", { token });
    expect(connected.status).toBe(200);
    const connectedText = await connected.text();
    expect(connectedText).not.toContain(token);
    expect(JSON.parse(connectedText)).toEqual({
      connected: true,
      workspaceName: "UP Workspace",
      workspaceUrlKey: "up",
    });

    // Any org-A member can read org status and teams; org-B stays isolated.
    const status = await api.request("carol", "GET", "/api/organization/linear");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      connected: true,
      workspaceName: "UP Workspace",
      workspaceUrlKey: "up",
    });
    const otherOrgStatus = await api.request("bob", "GET", "/api/organization/linear");
    expect(otherOrgStatus.status).toBe(200);
    expect(await otherOrgStatus.json()).toEqual({
      connected: false,
      workspaceName: null,
      workspaceUrlKey: null,
      updatedAt: null,
    });

    const teams = await api.request("carol", "GET", "/api/organization/linear/teams");
    expect(teams.status).toBe(200);
    expect(await teams.json()).toEqual({
      teams: [
        { id: "team-up", key: "UP", name: "UP Engineering" },
        { id: "team-ops", key: "OPS", name: "Operations" },
      ],
    });

    const teamProjects = await api.request(
      "carol",
      "GET",
      "/api/organization/linear/projects?teamId=team-up",
    );
    expect(teamProjects.status).toBe(200);
    expect(await teamProjects.json()).toEqual({
      projects: [{ id: "proj-core", name: "Core Platform", state: "started", description: null }],
      initiatives: [
        {
          id: "init-1",
          name: "Self-serve onboarding",
          status: "Active",
          description: "Faster first setup.",
        },
      ],
    });

    // Before mapping, projectIssues returns connected=true, mapping=null, issues=[].
    const sharedProject = ids("shared-a").project;
    const unmapped = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/linear/issues`,
    );
    expect(unmapped.status).toBe(200);
    expect(await unmapped.json()).toEqual({
      connected: true,
      workspaceName: "UP Workspace",
      mapping: null,
      issues: [],
    });

    // Owner maps the project to team UP.
    const savedMap = await api.request("alice", "PUT", `/api/projects/${sharedProject}/linear`, {
      teamId: "team-up",
      teamKey: "UP",
      teamName: "UP Engineering",
      linearProjectId: "proj-core",
      linearProjectName: "Core Platform",
    });
    expect(savedMap.status).toBe(200);
    expect(await savedMap.json()).toMatchObject({
      projectId: sharedProject,
      teamId: "team-up",
      teamKey: "UP",
      teamName: "UP Engineering",
      linearProjectId: "proj-core",
      linearProjectName: "Core Platform",
    });

    // Project member fetches live issues, supports query filtering and includeCompleted.
    const activeIssues = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/linear/issues`,
    );
    expect(activeIssues.status).toBe(200);
    expect(await activeIssues.json()).toMatchObject({
      connected: true,
      issues: [{ identifier: "UP-42" }],
    });

    const allIssues = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/linear/issues?includeCompleted=true&query=shipped`,
    );
    expect(allIssues.status).toBe(200);
    expect(await allIssues.json()).toMatchObject({
      connected: true,
      issues: [{ identifier: "UP-10" }],
    });

    // Disconnecting clears both org connection and project mappings.
    const disconnected = await api.request("alice", "DELETE", "/api/organization/linear");
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toEqual({ removed: true });

    const afterDisconnect = await api.request(
      "carol",
      "GET",
      `/api/projects/${sharedProject}/linear/issues`,
    );
    expect(await afterDisconnect.json()).toEqual({
      connected: false,
      workspaceName: null,
      mapping: null,
      issues: [],
    });

    expect(audited).toEqual(["linear.connected", "linear.project_mapped", "linear.disconnected"]);
  });
});
