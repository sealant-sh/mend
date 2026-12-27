import type { OrganizationId, ProjectId } from "@mend/domain";
import { SentryProjectMapping, type SentryProjectMappingInput } from "@mend/domain/workbench";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { organizationSentryConnections, projectSentryMappings } from "../schema/workbench.ts";

const Connection = Schema.Struct({
  url: Schema.String,
  organizationSlug: Schema.String,
  organizationName: Schema.String,
  sealedToken: Schema.String,
  scopes: Schema.Array(Schema.String),
  allowAgentWrites: Schema.Boolean,
  updatedAt: Schema.Date,
});
export type SealedSentryConnection = typeof Connection.Type;

export type SentryConnectionSave = Omit<SealedSentryConnection, "updatedAt">;

const decodeConnection = (row: unknown) =>
  Schema.decodeUnknownEffect(Connection)(row).pipe(Effect.orDie);

const makeSentryRepo: Effect.Effect<SentryRepo["Service"], never, MendDB> = Effect.gen(
  function* () {
    const db = yield* MendDB;
    return {
      connection: Effect.fnUntraced(function* (organizationId: OrganizationId) {
        const [row] = yield* db
          .select()
          .from(organizationSentryConnections)
          .where(eq(organizationSentryConnections.organizationId, organizationId))
          .pipe(Effect.orDie);
        return row === undefined ? null : yield* decodeConnection(row);
      }),
      saveConnection: Effect.fnUntraced(function* (
        organizationId: OrganizationId,
        input: SentryConnectionSave,
      ) {
        const [row] = yield* db
          .insert(organizationSentryConnections)
          .values({ organizationId, ...input })
          .onConflictDoUpdate({
            target: organizationSentryConnections.organizationId,
            set: { ...input, updatedAt: new Date() },
          })
          .returning()
          .pipe(Effect.orDie);
        return yield* decodeConnection(row);
      }),
      setAgentWrites: Effect.fnUntraced(function* (
        organizationId: OrganizationId,
        allowed: boolean,
      ) {
        const [row] = yield* db
          .update(organizationSentryConnections)
          .set({ allowAgentWrites: allowed, updatedAt: new Date() })
          .where(eq(organizationSentryConnections.organizationId, organizationId))
          .returning()
          .pipe(Effect.orDie);
        return row === undefined ? null : yield* decodeConnection(row);
      }),
      clearProjectMappings: Effect.fnUntraced(function* (organizationId: OrganizationId) {
        yield* db
          .delete(projectSentryMappings)
          .where(eq(projectSentryMappings.organizationId, organizationId))
          .pipe(Effect.orDie);
      }),
      disconnect: Effect.fnUntraced(function* (organizationId: OrganizationId) {
        yield* db
          .delete(projectSentryMappings)
          .where(eq(projectSentryMappings.organizationId, organizationId))
          .pipe(Effect.orDie);
        const rows = yield* db
          .delete(organizationSentryConnections)
          .where(eq(organizationSentryConnections.organizationId, organizationId))
          .returning()
          .pipe(Effect.orDie);
        return rows.length > 0;
      }),
      projectMapping: Effect.fnUntraced(function* (projectId: ProjectId) {
        const [row] = yield* db
          .select()
          .from(projectSentryMappings)
          .where(eq(projectSentryMappings.projectId, projectId))
          .pipe(Effect.orDie);
        return row === undefined
          ? null
          : yield* Schema.decodeUnknownEffect(SentryProjectMapping)(row).pipe(Effect.orDie);
      }),
      saveProjectMapping: Effect.fnUntraced(function* (
        projectId: ProjectId,
        organizationId: OrganizationId,
        input: SentryProjectMappingInput,
      ) {
        const [row] = yield* db
          .insert(projectSentryMappings)
          .values({ projectId, organizationId, ...input })
          .onConflictDoUpdate({
            target: projectSentryMappings.projectId,
            set: { organizationId, ...input, updatedAt: new Date() },
          })
          .returning()
          .pipe(Effect.orDie);
        return yield* Schema.decodeUnknownEffect(SentryProjectMapping)(row).pipe(Effect.orDie);
      }),
    };
  },
);

export class SentryRepo extends Context.Service<
  SentryRepo,
  {
    readonly connection: (
      organizationId: OrganizationId,
    ) => Effect.Effect<SealedSentryConnection | null>;
    readonly saveConnection: (
      organizationId: OrganizationId,
      input: SentryConnectionSave,
    ) => Effect.Effect<SealedSentryConnection>;
    /** Null when the organization has no connection. */
    readonly setAgentWrites: (
      organizationId: OrganizationId,
      allowed: boolean,
    ) => Effect.Effect<SealedSentryConnection | null>;
    /** For a connection moved to another Sentry organization, whose projects are not these. */
    readonly clearProjectMappings: (organizationId: OrganizationId) => Effect.Effect<void>;
    readonly disconnect: (organizationId: OrganizationId) => Effect.Effect<boolean>;
    readonly projectMapping: (projectId: ProjectId) => Effect.Effect<SentryProjectMapping | null>;
    readonly saveProjectMapping: (
      projectId: ProjectId,
      organizationId: OrganizationId,
      input: SentryProjectMappingInput,
    ) => Effect.Effect<SentryProjectMapping>;
  }
>()("@mend/db/repos/SentryRepo") {
  /** Ciphertext only: organizations' Sentry connections and projects' Sentry mappings. */
  static readonly layer: Layer.Layer<SentryRepo, never, MendDB> = Layer.effect(
    SentryRepo,
    makeSentryRepo,
  );
}
