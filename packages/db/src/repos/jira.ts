import type { OrganizationId, ProjectId } from "@mend/domain";
import { JiraProjectMapping, type JiraProjectMappingInput } from "@mend/domain/workbench";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { organizationJiraConnections, projectJiraMappings } from "../schema/workbench.ts";

const Connection = Schema.Struct({
  siteUrl: Schema.String,
  siteName: Schema.NullOr(Schema.String),
  email: Schema.String,
  accountName: Schema.NullOr(Schema.String),
  sealedToken: Schema.String,
  updatedAt: Schema.Date,
});
export type SealedJiraConnection = typeof Connection.Type;

const makeJiraRepo: Effect.Effect<JiraRepo["Service"], never, MendDB> = Effect.gen(function* () {
  const db = yield* MendDB;
  return {
    connection: Effect.fnUntraced(function* (organizationId: OrganizationId) {
      const [row] = yield* db
        .select()
        .from(organizationJiraConnections)
        .where(eq(organizationJiraConnections.organizationId, organizationId))
        .pipe(Effect.orDie);
      return row === undefined
        ? null
        : yield* Schema.decodeUnknownEffect(Connection)(row).pipe(Effect.orDie);
    }),
    saveConnection: Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      input: {
        readonly siteUrl: string;
        readonly siteName: string;
        readonly email: string;
        readonly accountName: string;
        readonly sealedToken: string;
      },
    ) {
      yield* db
        .insert(organizationJiraConnections)
        .values({
          organizationId,
          siteUrl: input.siteUrl,
          siteName: input.siteName,
          email: input.email,
          accountName: input.accountName,
          sealedToken: input.sealedToken,
        })
        .onConflictDoUpdate({
          target: organizationJiraConnections.organizationId,
          set: {
            siteUrl: input.siteUrl,
            siteName: input.siteName,
            email: input.email,
            accountName: input.accountName,
            sealedToken: input.sealedToken,
            updatedAt: new Date(),
          },
        })
        .pipe(Effect.orDie);
    }),
    disconnect: Effect.fnUntraced(function* (organizationId: OrganizationId) {
      yield* db
        .delete(projectJiraMappings)
        .where(eq(projectJiraMappings.organizationId, organizationId))
        .pipe(Effect.orDie);
      const rows = yield* db
        .delete(organizationJiraConnections)
        .where(eq(organizationJiraConnections.organizationId, organizationId))
        .returning()
        .pipe(Effect.orDie);
      return rows.length > 0;
    }),
    projectMapping: Effect.fnUntraced(function* (projectId: ProjectId) {
      const [row] = yield* db
        .select()
        .from(projectJiraMappings)
        .where(eq(projectJiraMappings.projectId, projectId))
        .pipe(Effect.orDie);
      return row === undefined
        ? null
        : yield* Schema.decodeUnknownEffect(JiraProjectMapping)(row).pipe(Effect.orDie);
    }),
    saveProjectMapping: Effect.fnUntraced(function* (
      projectId: ProjectId,
      organizationId: OrganizationId,
      input: JiraProjectMappingInput,
    ) {
      const now = new Date();
      const [row] = yield* db
        .insert(projectJiraMappings)
        .values({
          projectId,
          organizationId,
          jiraProjectId: input.jiraProjectId,
          jiraProjectKey: input.jiraProjectKey,
          jiraProjectName: input.jiraProjectName,
          jiraEpicKey: input.jiraEpicKey,
          jiraEpicSummary: input.jiraEpicSummary,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: projectJiraMappings.projectId,
          set: {
            organizationId,
            jiraProjectId: input.jiraProjectId,
            jiraProjectKey: input.jiraProjectKey,
            jiraProjectName: input.jiraProjectName,
            jiraEpicKey: input.jiraEpicKey,
            jiraEpicSummary: input.jiraEpicSummary,
            updatedAt: now,
          },
        })
        .returning()
        .pipe(Effect.orDie);
      return yield* Schema.decodeUnknownEffect(JiraProjectMapping)(row).pipe(Effect.orDie);
    }),
    removeProjectMapping: Effect.fnUntraced(function* (projectId: ProjectId) {
      const rows = yield* db
        .delete(projectJiraMappings)
        .where(eq(projectJiraMappings.projectId, projectId))
        .returning()
        .pipe(Effect.orDie);
      return rows.length > 0;
    }),
  };
});

export class JiraRepo extends Context.Service<
  JiraRepo,
  {
    readonly connection: (
      organizationId: OrganizationId,
    ) => Effect.Effect<SealedJiraConnection | null>;
    readonly saveConnection: (
      organizationId: OrganizationId,
      input: {
        readonly siteUrl: string;
        readonly siteName: string;
        readonly email: string;
        readonly accountName: string;
        readonly sealedToken: string;
      },
    ) => Effect.Effect<void>;
    readonly disconnect: (organizationId: OrganizationId) => Effect.Effect<boolean>;
    readonly projectMapping: (projectId: ProjectId) => Effect.Effect<JiraProjectMapping | null>;
    readonly saveProjectMapping: (
      projectId: ProjectId,
      organizationId: OrganizationId,
      input: JiraProjectMappingInput,
    ) => Effect.Effect<JiraProjectMapping>;
    readonly removeProjectMapping: (projectId: ProjectId) => Effect.Effect<boolean>;
  }
>()("@mend/db/repos/JiraRepo") {
  /** Ciphertext only; org-scoped Jira Cloud connections and project-level space/epic mappings. */
  static readonly layer: Layer.Layer<JiraRepo, never, MendDB> = Layer.effect(
    JiraRepo,
    makeJiraRepo,
  );
}
