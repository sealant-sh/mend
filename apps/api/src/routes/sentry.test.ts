import { SentryRejected } from "@mend/api-contracts";
import type { SealedSentryConnection } from "@mend/db";
import type { OrganizationId, ProjectId } from "@mend/domain";
import type { SentryProjectMapping } from "@mend/domain/workbench";
import { Effect, Redacted } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { type HarnessUser, ids } from "../../test/support/tenancy-harness.ts";

const url = "https://sentry.acme.example";
const READ = ["org:read", "project:read", "event:read"];
const READ_TOKEN = "sntryu_read_canary_0123456789";
const WRITE_TOKEN = "sntryu_write_canary_0123456789";
const CI_TOKEN = "sntrys_ci_canary_0123456789";
const SCOPES: Readonly<Record<string, ReadonlyArray<string>>> = {
  [READ_TOKEN]: READ,
  [WRITE_TOKEN]: [...READ, "event:write"],
  [CI_TOKEN]: ["org:ci"],
};

describe("organization Sentry connection API", () => {
  let api: TenancyApi;
  let connections: Map<OrganizationId, SealedSentryConnection>;
  let mappings: Map<ProjectId, SentryProjectMapping>;
  let audited: Array<{ readonly action: string; readonly data: unknown }>;

  beforeEach(async () => {
    connections = new Map();
    mappings = new Map();
    audited = [];
    api = await createTenancyApi(undefined, {
      implement: {
        cipher: {
          encrypt: (value) => Effect.succeed(`v1.${Buffer.from(value).toString("base64")}`),
          decrypt: (sealed) =>
            Effect.succeed(Buffer.from(sealed.slice(3), "base64").toString("utf8")),
        },
        audit: {
          record: (event) =>
            Effect.sync(() => {
              audited.push({ action: event.action, data: event.data });
            }),
        },
        sentry: {
          connection: (orgId) => Effect.succeed(connections.get(orgId) ?? null),
          saveConnection: (orgId, input) =>
            Effect.sync(() => {
              const saved = { ...input, updatedAt: new Date(0) };
              connections.set(orgId, saved);
              return saved;
            }),
          setAgentWrites: (orgId, allowed) =>
            Effect.sync(() => {
              const current = connections.get(orgId);
              if (current === undefined) return null;
              const saved = { ...current, allowAgentWrites: allowed };
              connections.set(orgId, saved);
              return saved;
            }),
          clearProjectMappings: () => Effect.sync(() => mappings.clear()),
          disconnect: (orgId) =>
            Effect.sync(() => {
              mappings.clear();
              return connections.delete(orgId);
            }),
          projectMapping: (projectId) => Effect.succeed(mappings.get(projectId) ?? null),
          saveProjectMapping: (projectId, _orgId, input) =>
            Effect.sync(() => {
              const mapping = { projectId, ...input, updatedAt: new Date(0) };
              mappings.set(projectId, mapping);
              return mapping;
            }),
        },
        sentryApi: {
          organization: (creds) => {
            const scopes = SCOPES[Redacted.value(creds.token)];
            return scopes === undefined
              ? Effect.fail(new SentryRejected({ message: "Sentry refused this token." }))
              : Effect.succeed({ slug: creds.organizationSlug, name: "Acme", scopes });
          },
          projects: () =>
            Effect.succeed({
              projects: [{ id: "1", slug: "checkout-api", name: "Checkout", platform: "node" }],
              truncated: false,
            }),
          environments: () => Effect.succeed(["production", "staging"]),
        },
      },
    });
  });

  afterEach(async () => api.dispose());

  const connect = (who: HarnessUser, body: Record<string, unknown> = {}) =>
    api.request(who, "PUT", "/api/organization/sentry", {
      url,
      organizationSlug: "acme",
      token: READ_TOKEN,
      ...body,
    });

  it("lets only an owner connect, checks before it saves, and never answers with the token", async () => {
    expect((await api.request(null, "GET", "/api/organization/sentry")).status).toBe(401);
    expect((await connect("carol")).status).toBe(404);
    expect((await connect("alice", { url: "https://127.0.0.1" })).status).toBe(422);
    expect((await connect("alice", { token: "sntryu_unknown" })).status).toBe(422);
    const lacking = await connect("alice", { token: CI_TOKEN });
    expect(lacking.status).toBe(422);
    expect(await lacking.text()).toContain("lacks org:read, project:read, event:read");
    expect(connections.size).toBe(0);

    const connected = await connect("alice", { url: "sentry.acme.example/" });
    expect(connected.status).toBe(200);
    expect(await connected.json()).toMatchObject({
      url,
      organizationSlug: "acme",
      organizationName: "Acme",
      scopes: READ,
      tokenCanWrite: false,
      allowAgentWrites: false,
    });

    for (const [who, expected] of [
      ["carol", { connection: { organizationSlug: "acme" } }],
      ["bob", { connection: null }],
    ] as const) {
      const status = await api.request(who, "GET", "/api/organization/sentry");
      const text = await status.text();
      expect(JSON.parse(text)).toMatchObject(expected);
      expect(text).not.toMatch(/token"|v1\.|canary/);
    }
    expect(JSON.stringify(audited)).not.toContain("canary");
    expect(audited).toEqual([
      { action: "sentry.connected", data: { url, organizationSlug: "acme" } },
    ]);
  });

  it("lets agents change issues only with an owner's yes and a token that can", async () => {
    const setWrites = (who: HarnessUser, allowed: boolean) =>
      api.request(who, "PUT", "/api/organization/sentry/agent-writes", { allowed });
    expect((await setWrites("alice", true)).status).toBe(422);
    await connect("alice");
    expect((await setWrites("alice", true)).status).toBe(422);

    await connect("alice", { token: WRITE_TOKEN });
    expect((await setWrites("carol", true)).status).toBe(404);
    expect(await (await setWrites("alice", true)).json()).toMatchObject({ allowAgentWrites: true });

    // The same organization's next token keeps the yes; one that can't write, or another
    // organization, does not.
    expect(await (await connect("alice", { token: WRITE_TOKEN })).json()).toMatchObject({
      allowAgentWrites: true,
    });
    expect(
      await (await connect("alice", { token: WRITE_TOKEN, organizationSlug: "other" })).json(),
    ).toMatchObject({ allowAgentWrites: false });
    await setWrites("alice", true);
    expect(await (await connect("alice", { organizationSlug: "other" })).json()).toMatchObject({
      allowAgentWrites: false,
    });
    expect(audited.map(({ action }) => action)).toEqual([
      "sentry.connected",
      "sentry.replaced",
      "sentry.agent_writes_allowed",
      "sentry.replaced",
      "sentry.replaced",
      "sentry.agent_writes_allowed",
      "sentry.replaced",
    ]);
  });

  it("maps a project, and drops the mapping when the connection moves to another organization", async () => {
    const path = `/api/projects/${ids("shared-a").project}/sentry`;
    const mapping = {
      sentryProjectSlugs: ["checkout-api"],
      environment: "production",
      runtimeHealthEnabled: true,
    };
    expect((await api.request("alice", "PUT", path, mapping)).status).toBe(422);
    await connect("alice");
    expect((await api.request("carol", "GET", "/api/organization/sentry/projects")).status).toBe(
      200,
    );
    expect((await api.request("bob", "GET", "/api/organization/sentry/environments")).status).toBe(
      422,
    );

    expect((await api.request("alice", "PUT", path, mapping)).status).toBe(200);
    expect(
      (await api.request("alice", "PUT", path, { ...mapping, sentryProjectSlugs: ["a b"] })).status,
    ).toBe(422);
    expect(await (await api.request("carol", "GET", path)).json()).toMatchObject({
      connection: { url, organizationSlug: "acme" },
      mapping,
    });

    // The same organization's new token keeps it.
    await connect("alice", { token: WRITE_TOKEN });
    expect(mappings.size).toBe(1);
    await connect("alice", { organizationSlug: "other" });
    expect(await (await api.request("carol", "GET", path)).json()).toMatchObject({
      connection: { organizationSlug: "other" },
      mapping: null,
    });

    expect(await (await api.request("alice", "DELETE", "/api/organization/sentry")).json()).toEqual(
      { removed: true },
    );
    expect(await (await api.request("carol", "GET", path)).json()).toEqual({
      connection: null,
      mapping: null,
    });
  });
});
