import { CurrentUser, LinearRejected, MendApi, NotFound } from "@mend/api-contracts";
import { AuditEventsRepo, LinearRepo } from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import { linearMappingIssue, linearTokenIssue } from "@mend/domain/workbench";
import { SecretCipher } from "@mend/store";
import { Effect, Layer, Redacted } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { LinearApi } from "../services/linear.ts";

const LINEAR = "linear";

const callerOrganization = Effect.gen(function* () {
  const viewer = yield* (yield* ProjectAccess).viewer();
  if (viewer === null) return yield* new NotFound({ id: LINEAR });
  return viewer;
});

const orgToken = (organizationId: OrganizationId) =>
  Effect.gen(function* () {
    const connection = yield* (yield* LinearRepo).connection(organizationId);
    if (connection === null) {
      return yield* new LinearRejected({
        message: "Connect Linear in Organization → Integrations first.",
      });
    }
    const token = yield* (yield* SecretCipher).decrypt(connection.sealedToken).pipe(
      Effect.map(Redacted.make),
      Effect.mapError(
        () =>
          new LinearRejected({
            message: "Reconnect Linear: the saved API key could not be unsealed.",
          }),
      ),
    );
    return { connection, token };
  });

export const LinearHandlers = HttpApiBuilder.group(MendApi, "linear", (handlers) =>
  handlers
    .handle("orgStatus", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const connection = yield* (yield* LinearRepo).connection(viewer.organizationId);
        return {
          connected: connection !== null,
          workspaceName: connection?.workspaceName ?? null,
          workspaceUrlKey: connection?.workspaceUrlKey ?? null,
          updatedAt: connection?.updatedAt ?? null,
        };
      }),
    )
    .handle("connect", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(LINEAR);
        const caller = yield* CurrentUser;
        const raw = Redacted.value(payload.token).trim();
        const issue = linearTokenIssue(raw);
        if (issue !== null) return yield* new LinearRejected({ message: issue });
        const identity = yield* (yield* LinearApi).identity(Redacted.make(raw));
        const sealedToken = yield* (yield* SecretCipher).encrypt(raw).pipe(Effect.orDie);
        const repo = yield* LinearRepo;
        const previous = yield* repo.connection(viewer.organizationId);
        yield* repo.saveConnection(viewer.organizationId, {
          sealedToken,
          workspaceName: identity.name,
          workspaceUrlKey: identity.urlKey,
        });
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: caller.user.id,
          action: previous === null ? "linear.connected" : "linear.replaced",
          subjectType: "organization",
          subjectId: viewer.organizationId,
          data: { workspaceName: identity.name, workspaceUrlKey: identity.urlKey },
        });
        return {
          connected: true,
          workspaceName: identity.name,
          workspaceUrlKey: identity.urlKey,
        };
      }),
    )
    .handle("disconnect", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(LINEAR);
        const caller = yield* CurrentUser;
        const removed = yield* (yield* LinearRepo).disconnect(viewer.organizationId);
        if (removed) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: viewer.organizationId,
            actorUserId: caller.user.id,
            action: "linear.disconnected",
            subjectType: "organization",
            subjectId: viewer.organizationId,
            data: {},
          });
        }
        return { removed };
      }),
    )
    .handle("teams", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const { token } = yield* orgToken(viewer.organizationId);
        const teams = yield* (yield* LinearApi).teams(token);
        return { teams };
      }),
    )
    .handle("teamProjects", ({ query }) =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const teamId = query.teamId.trim();
        if (teamId === "") {
          return yield* new LinearRejected({ message: "Select a Linear team first." });
        }
        const { token } = yield* orgToken(viewer.organizationId);
        const linearApi = yield* LinearApi;
        const [projects, initiatives] = yield* Effect.all([
          linearApi.teamProjects(token, teamId),
          linearApi.initiatives(token).pipe(Effect.orElseSucceed(() => [])),
        ]);
        return { projects, initiatives };
      }),
    )
    .handle("projectMapping", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repo = yield* LinearRepo;
        const connection =
          project.organizationId === null ? null : yield* repo.connection(project.organizationId);
        const mapping = connection === null ? null : yield* repo.projectMapping(project.id);
        return {
          connected: connection !== null,
          workspaceName: connection?.workspaceName ?? null,
          mapping,
        };
      }),
    )
    .handle("saveProjectMapping", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        if (project.organizationId === null) {
          return yield* new LinearRejected({
            message: "This project is not in an organization.",
          });
        }
        const issue = linearMappingIssue(payload);
        if (issue !== null) return yield* new LinearRejected({ message: issue });
        const repo = yield* LinearRepo;
        const connection = yield* repo.connection(project.organizationId);
        if (connection === null) {
          return yield* new LinearRejected({
            message: "Connect Linear in Organization → Integrations first.",
          });
        }
        const normalized = {
          teamId: payload.teamId.trim(),
          teamKey: payload.teamKey.trim(),
          teamName: payload.teamName.trim(),
          linearProjectId: payload.linearProjectId?.trim() || null,
          linearProjectName: payload.linearProjectName?.trim() || null,
        };
        const saved = yield* repo.saveProjectMapping(
          project.id,
          project.organizationId,
          normalized,
        );
        yield* (yield* AuditEventsRepo).record({
          organizationId: project.organizationId,
          actorUserId: caller.user.id,
          action: "linear.project_mapped",
          subjectType: "project",
          subjectId: project.id,
          data: {
            teamKey: saved.teamKey,
            teamName: saved.teamName,
            ...(saved.linearProjectName ? { linearProjectName: saved.linearProjectName } : {}),
          },
        });
        return saved;
      }),
    )
    .handle("removeProjectMapping", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        const removed = yield* (yield* LinearRepo).removeProjectMapping(project.id);
        if (removed && project.organizationId !== null) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: "linear.project_unmapped",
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
          return { connected: false, workspaceName: null, mapping: null, issues: [] };
        }
        const repo = yield* LinearRepo;
        const connection = yield* repo.connection(project.organizationId);
        if (connection === null) {
          return { connected: false, workspaceName: null, mapping: null, issues: [] };
        }
        const mapping = yield* repo.projectMapping(project.id);
        if (mapping === null) {
          return {
            connected: true,
            workspaceName: connection.workspaceName,
            mapping: null,
            issues: [],
          };
        }
        const token = yield* (yield* SecretCipher).decrypt(connection.sealedToken).pipe(
          Effect.map(Redacted.make),
          Effect.mapError(
            () =>
              new LinearRejected({
                message: "Reconnect Linear: the saved API key could not be unsealed.",
              }),
          ),
        );
        const includeCompleted =
          query.includeCompleted === "true" || query.includeCompleted === "1";
        const allIssues = yield* (yield* LinearApi).issues(token, {
          teamId: mapping.teamId,
          linearProjectId: mapping.linearProjectId,
          includeCompleted,
        });
        const needle = query.query?.trim().toLowerCase() ?? "";
        const issues =
          needle === ""
            ? allIssues
            : allIssues.filter(
                (item) =>
                  item.identifier.toLowerCase().includes(needle) ||
                  item.title.toLowerCase().includes(needle) ||
                  (item.assigneeName?.toLowerCase().includes(needle) ?? false) ||
                  item.labels.some((label) => label.toLowerCase().includes(needle)),
              );
        return {
          connected: true,
          workspaceName: connection.workspaceName,
          mapping,
          issues,
        };
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "linear">>(),
  Layer.satisfiesErrorType<never>(),
);
