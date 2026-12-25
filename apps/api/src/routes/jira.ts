import { CurrentUser, JiraRejected, MendApi, NotFound } from "@mend/api-contracts";
import { AuditEventsRepo, JiraRepo } from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import {
  jiraConnectionIssue,
  jiraMappingIssue,
  normalizeJiraSiteUrl,
} from "@mend/domain/workbench";
import { SecretCipher } from "@mend/store";
import { Effect, Layer, Redacted } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { JiraApi, type JiraCredentials } from "../services/jira.ts";

const JIRA = "jira";

const callerOrganization = Effect.gen(function* () {
  const viewer = yield* (yield* ProjectAccess).viewer();
  if (viewer === null) return yield* new NotFound({ id: JIRA });
  return viewer;
});

const orgCredentials = (organizationId: OrganizationId) =>
  Effect.gen(function* () {
    const connection = yield* (yield* JiraRepo).connection(organizationId);
    if (connection === null) {
      return yield* new JiraRejected({
        message: "Connect Jira in Organization → Integrations first.",
      });
    }
    const token = yield* (yield* SecretCipher).decrypt(connection.sealedToken).pipe(
      Effect.map(Redacted.make),
      Effect.mapError(
        () =>
          new JiraRejected({
            message: "Reconnect Jira: the saved API token could not be unsealed.",
          }),
      ),
    );
    const credentials: JiraCredentials = {
      siteUrl: connection.siteUrl,
      email: connection.email,
      token,
    };
    return { connection, credentials };
  });

export const JiraHandlers = HttpApiBuilder.group(MendApi, "jira", (handlers) =>
  handlers
    .handle("orgStatus", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const connection = yield* (yield* JiraRepo).connection(viewer.organizationId);
        return {
          connected: connection !== null,
          siteUrl: connection?.siteUrl ?? null,
          siteName: connection?.siteName ?? null,
          email: connection?.email ?? null,
          accountName: connection?.accountName ?? null,
          updatedAt: connection?.updatedAt ?? null,
        };
      }),
    )
    .handle("connect", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(JIRA);
        const caller = yield* CurrentUser;
        const rawToken = Redacted.value(payload.token).trim();
        const email = payload.email.trim();
        const issue = jiraConnectionIssue({
          siteUrl: payload.siteUrl,
          email,
          token: rawToken,
        });
        if (issue !== null) return yield* new JiraRejected({ message: issue });
        const normalizedSite = normalizeJiraSiteUrl(payload.siteUrl);
        if (!normalizedSite.ok) return yield* new JiraRejected({ message: normalizedSite.issue });
        const identity = yield* (yield* JiraApi).identity({
          siteUrl: normalizedSite.url,
          email,
          token: Redacted.make(rawToken),
        });
        const sealedToken = yield* (yield* SecretCipher).encrypt(rawToken).pipe(Effect.orDie);
        const repo = yield* JiraRepo;
        const previous = yield* repo.connection(viewer.organizationId);
        yield* repo.saveConnection(viewer.organizationId, {
          siteUrl: identity.siteUrl,
          siteName: identity.siteName,
          email: identity.email,
          accountName: identity.accountName,
          sealedToken,
        });
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: caller.user.id,
          action: previous === null ? "jira.connected" : "jira.replaced",
          subjectType: "organization",
          subjectId: viewer.organizationId,
          data: { siteName: identity.siteName, siteUrl: identity.siteUrl },
        });
        return {
          connected: true,
          siteUrl: identity.siteUrl,
          siteName: identity.siteName,
          email: identity.email,
          accountName: identity.accountName,
        };
      }),
    )
    .handle("disconnect", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(JIRA);
        const caller = yield* CurrentUser;
        const removed = yield* (yield* JiraRepo).disconnect(viewer.organizationId);
        if (removed) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: viewer.organizationId,
            actorUserId: caller.user.id,
            action: "jira.disconnected",
            subjectType: "organization",
            subjectId: viewer.organizationId,
            data: {},
          });
        }
        return { removed };
      }),
    )
    .handle("projects", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const { credentials } = yield* orgCredentials(viewer.organizationId);
        const projects = yield* (yield* JiraApi).projects(credentials);
        return { projects };
      }),
    )
    .handle("epics", ({ query }) =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const projectKey = query.project.trim();
        if (projectKey === "") {
          return yield* new JiraRejected({ message: "Select a Jira project first." });
        }
        const { credentials } = yield* orgCredentials(viewer.organizationId);
        const epics = yield* (yield* JiraApi).epics(credentials, projectKey);
        return { epics };
      }),
    )
    .handle("projectMapping", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repo = yield* JiraRepo;
        const connection =
          project.organizationId === null ? null : yield* repo.connection(project.organizationId);
        const mapping = connection === null ? null : yield* repo.projectMapping(project.id);
        return {
          connected: connection !== null,
          siteName: connection?.siteName ?? null,
          siteUrl: connection?.siteUrl ?? null,
          mapping,
        };
      }),
    )
    .handle("saveProjectMapping", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        if (project.organizationId === null) {
          return yield* new JiraRejected({
            message: "This project is not in an organization.",
          });
        }
        const issue = jiraMappingIssue(payload);
        if (issue !== null) return yield* new JiraRejected({ message: issue });
        const repo = yield* JiraRepo;
        const connection = yield* repo.connection(project.organizationId);
        if (connection === null) {
          return yield* new JiraRejected({
            message: "Connect Jira in Organization → Integrations first.",
          });
        }
        const normalized = {
          jiraProjectId: payload.jiraProjectId.trim(),
          jiraProjectKey: payload.jiraProjectKey.trim(),
          jiraProjectName: payload.jiraProjectName.trim(),
          jiraEpicKey: payload.jiraEpicKey?.trim() || null,
          jiraEpicSummary: payload.jiraEpicSummary?.trim() || null,
        };
        const saved = yield* repo.saveProjectMapping(
          project.id,
          project.organizationId,
          normalized,
        );
        yield* (yield* AuditEventsRepo).record({
          organizationId: project.organizationId,
          actorUserId: caller.user.id,
          action: "jira.project_mapped",
          subjectType: "project",
          subjectId: project.id,
          data: {
            jiraProjectKey: saved.jiraProjectKey,
            jiraProjectName: saved.jiraProjectName,
            ...(saved.jiraEpicKey ? { jiraEpicKey: saved.jiraEpicKey } : {}),
          },
        });
        return saved;
      }),
    )
    .handle("removeProjectMapping", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        const removed = yield* (yield* JiraRepo).removeProjectMapping(project.id);
        if (removed && project.organizationId !== null) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: "jira.project_unmapped",
            subjectType: "project",
            subjectId: project.id,
            data: {},
          });
        }
        return { removed };
      }),
    )
    .handle("projectIssues", ({ params, query }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        if (project.organizationId === null) {
          return { connected: false, siteName: null, siteUrl: null, mapping: null, issues: [] };
        }
        const repo = yield* JiraRepo;
        const connection = yield* repo.connection(project.organizationId);
        if (connection === null) {
          return { connected: false, siteName: null, siteUrl: null, mapping: null, issues: [] };
        }
        const mapping = yield* repo.projectMapping(project.id);
        if (mapping === null) {
          return {
            connected: true,
            siteName: connection.siteName,
            siteUrl: connection.siteUrl,
            mapping: null,
            issues: [],
          };
        }
        const token = yield* (yield* SecretCipher).decrypt(connection.sealedToken).pipe(
          Effect.map(Redacted.make),
          Effect.mapError(
            () =>
              new JiraRejected({
                message: "Reconnect Jira: the saved API token could not be unsealed.",
              }),
          ),
        );
        const includeCompleted =
          query.includeCompleted === "true" || query.includeCompleted === "1";
        const allIssues = yield* (yield* JiraApi).issues(
          { siteUrl: connection.siteUrl, email: connection.email, token },
          {
            projectKey: mapping.jiraProjectKey,
            epicKey: mapping.jiraEpicKey,
            includeCompleted,
          },
        );
        const needle = query.query?.trim().toLowerCase() ?? "";
        const issues =
          needle === ""
            ? allIssues
            : allIssues.filter(
                (item) =>
                  item.key.toLowerCase().includes(needle) ||
                  item.title.toLowerCase().includes(needle) ||
                  (item.assigneeName?.toLowerCase().includes(needle) ?? false) ||
                  (item.epicKey?.toLowerCase().includes(needle) ?? false) ||
                  (item.epicSummary?.toLowerCase().includes(needle) ?? false) ||
                  item.labels.some((label) => label.toLowerCase().includes(needle)) ||
                  item.components.some((component) => component.toLowerCase().includes(needle)),
              );
        return {
          connected: true,
          siteName: connection.siteName,
          siteUrl: connection.siteUrl,
          mapping,
          issues,
        };
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "jira">>(),
  Layer.satisfiesErrorType<never>(),
);
