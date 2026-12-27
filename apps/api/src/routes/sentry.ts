import { CurrentUser, MendApi, NotFound, SentryRejected } from "@mend/api-contracts";
import { AuditEventsRepo, type SealedSentryConnection, SentryRepo } from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import {
  type AuditAction,
  isSameSentryOrganization,
  missingSentryScopes,
  normalizeSentryUrl,
  sentryConnectionIssue,
  type SentryConnectionStatus,
  sentryMappingIssue,
  sentryTokenCanWrite,
} from "@mend/domain/workbench";
import { SecretCipher } from "@mend/store";
import { Effect, Layer, Redacted } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { SentryApi, type SentryCredentials } from "../services/sentry.ts";

const SENTRY = "sentry";

const callerOrganization = Effect.gen(function* () {
  const viewer = yield* (yield* ProjectAccess).viewer();
  if (viewer === null) return yield* new NotFound({ id: SENTRY });
  return viewer;
});

const notConnected = () =>
  new SentryRejected({ message: "Connect Sentry in Organization → Integrations first." });

/** What anyone in the organization may see of its connection: everything but the token. */
const statusOf = (connection: SealedSentryConnection): SentryConnectionStatus => ({
  url: connection.url,
  organizationSlug: connection.organizationSlug,
  organizationName: connection.organizationName,
  scopes: connection.scopes,
  tokenCanWrite: sentryTokenCanWrite(connection.scopes),
  allowAgentWrites: connection.allowAgentWrites,
  updatedAt: connection.updatedAt,
});

const orgCredentials = (organizationId: OrganizationId) =>
  Effect.gen(function* () {
    const connection = yield* (yield* SentryRepo).connection(organizationId);
    if (connection === null) return yield* notConnected();
    const token = yield* (yield* SecretCipher).decrypt(connection.sealedToken).pipe(
      Effect.map(Redacted.make),
      Effect.mapError(
        () => new SentryRejected({ message: "Mend couldn't read the saved token. Replace it." }),
      ),
    );
    const credentials: SentryCredentials = {
      url: connection.url,
      organizationSlug: connection.organizationSlug,
      token,
    };
    return credentials;
  });

/** One audit entry about the caller's organization, never with the token. */
const recordForOrganization = (
  organizationId: OrganizationId,
  action: AuditAction,
  data: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    yield* (yield* AuditEventsRepo).record({
      organizationId,
      actorUserId: caller.user.id,
      action,
      subjectType: "organization",
      subjectId: organizationId,
      data,
    });
  });

export const SentryHandlers = HttpApiBuilder.group(MendApi, "sentry", (handlers) =>
  handlers
    .handle("orgStatus", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const connection = yield* (yield* SentryRepo).connection(viewer.organizationId);
        return { connection: connection === null ? null : statusOf(connection) };
      }),
    )
    .handle("connect", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(SENTRY);
        const token = Redacted.value(payload.token).trim();
        const organizationSlug = payload.organizationSlug.trim();
        const issue = sentryConnectionIssue({ url: payload.url, organizationSlug, token });
        if (issue !== null) return yield* new SentryRejected({ message: issue });
        const url = normalizeSentryUrl(payload.url);
        if (!url.ok) return yield* new SentryRejected({ message: url.issue });

        const organization = yield* (yield* SentryApi).organization({
          url: url.url,
          organizationSlug,
          token: Redacted.make(token),
        });
        const missing = missingSentryScopes(organization.scopes);
        if (missing.length > 0) {
          return yield* new SentryRejected({
            message: `This token lacks ${missing.join(", ")}. Give it org:read, project:read and event:read.`,
          });
        }

        const repo = yield* SentryRepo;
        const previous = yield* repo.connection(viewer.organizationId);
        const sameOrganization =
          previous !== null &&
          isSameSentryOrganization(previous, {
            url: url.url,
            organizationSlug: organization.slug,
          });
        const sealedToken = yield* (yield* SecretCipher).encrypt(token).pipe(Effect.orDie);
        const saved = yield* repo.saveConnection(viewer.organizationId, {
          url: url.url,
          organizationSlug: organization.slug,
          organizationName: organization.name,
          sealedToken,
          scopes: organization.scopes,
          // An owner's yes was about this Sentry organization and a token that can write.
          allowAgentWrites:
            sameOrganization &&
            previous.allowAgentWrites &&
            sentryTokenCanWrite(organization.scopes),
        });
        // Another Sentry organization has other projects: the old choices name nothing there.
        if (previous !== null && !sameOrganization) {
          yield* repo.clearProjectMappings(viewer.organizationId);
        }
        yield* recordForOrganization(
          viewer.organizationId,
          previous === null ? "sentry.connected" : "sentry.replaced",
          { url: saved.url, organizationSlug: saved.organizationSlug },
        );
        return statusOf(saved);
      }),
    )
    .handle("setAgentWrites", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(SENTRY);
        const repo = yield* SentryRepo;
        const connection = yield* repo.connection(viewer.organizationId);
        if (connection === null) return yield* notConnected();
        if (payload.allowed && !sentryTokenCanWrite(connection.scopes)) {
          return yield* new SentryRejected({
            message: "The saved token lacks event:write. Replace it with one that has it.",
          });
        }
        if (connection.allowAgentWrites === payload.allowed) return statusOf(connection);
        const saved = yield* repo.setAgentWrites(viewer.organizationId, payload.allowed);
        if (saved === null) return yield* notConnected();
        yield* recordForOrganization(
          viewer.organizationId,
          payload.allowed ? "sentry.agent_writes_allowed" : "sentry.agent_writes_refused",
          { organizationSlug: saved.organizationSlug },
        );
        return statusOf(saved);
      }),
    )
    .handle("disconnect", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner(SENTRY);
        const removed = yield* (yield* SentryRepo).disconnect(viewer.organizationId);
        if (removed) yield* recordForOrganization(viewer.organizationId, "sentry.disconnected", {});
        return { removed };
      }),
    )
    .handle("projects", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const credentials = yield* orgCredentials(viewer.organizationId);
        return yield* (yield* SentryApi).projects(credentials);
      }),
    )
    .handle("environments", () =>
      Effect.gen(function* () {
        const viewer = yield* callerOrganization;
        const credentials = yield* orgCredentials(viewer.organizationId);
        return { environments: yield* (yield* SentryApi).environments(credentials) };
      }),
    )
    .handle("projectMapping", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repo = yield* SentryRepo;
        const connection =
          project.organizationId === null ? null : yield* repo.connection(project.organizationId);
        if (connection === null) return { connection: null, mapping: null };
        return {
          connection: { url: connection.url, organizationSlug: connection.organizationSlug },
          mapping: yield* repo.projectMapping(project.id),
        };
      }),
    )
    .handle("saveProjectMapping", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        const repo = yield* SentryRepo;
        const connection =
          project.organizationId === null ? null : yield* repo.connection(project.organizationId);
        if (project.organizationId === null || connection === null) return yield* notConnected();
        const issue = sentryMappingIssue(payload);
        if (issue !== null) return yield* new SentryRejected({ message: issue });
        const saved = yield* repo.saveProjectMapping(project.id, project.organizationId, payload);
        yield* (yield* AuditEventsRepo).record({
          organizationId: project.organizationId,
          actorUserId: caller.user.id,
          action:
            saved.sentryProjectSlugs.length === 0
              ? "sentry.project_unmapped"
              : "sentry.project_mapped",
          subjectType: "project",
          subjectId: project.id,
          data: {
            sentryProjects: saved.sentryProjectSlugs.join(", "),
            environment: saved.environment,
            runtimeHealth: saved.runtimeHealthEnabled,
          },
        });
        return saved;
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sentry">>(),
  Layer.satisfiesErrorType<never>(),
);
