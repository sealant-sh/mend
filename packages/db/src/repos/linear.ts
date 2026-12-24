import type { OrganizationId, ProjectId } from "@mend/domain";
import { LinearProjectMapping, type LinearProjectMappingInput } from "@mend/domain/workbench";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { organizationLinearConnections, projectLinearMappings } from "../schema/workbench.ts";

const Connection = Schema.Struct({
  sealedToken: Schema.String,
  workspaceName: Schema.NullOr(Schema.String),
  workspaceUrlKey: Schema.NullOr(Schema.String),
  updatedAt: Schema.Date,
});
export type SealedLinearConnection = typeof Connection.Type;

const makeLinearRepo: Effect.Effect<LinearRepo["Service"], never, MendDB> = Effect.gen(
  function* () {
    const db = yield* MendDB;
    return {
      connection: Effect.fnUntraced(function* (organizationId: OrganizationId) {
        const [row] = yield* db
          .select()
          .from(organizationLinearConnections)
          .where(eq(organizationLinearConnections.organizationId, organizationId))
          .pipe(Effect.orDie);
        return row === undefined
          ? null
          : yield* Schema.decodeUnknownEffect(Connection)(row).pipe(Effect.orDie);
      }),
      saveConnection: Effect.fnUntraced(function* (
        organizationId: OrganizationId,
        input: {
          readonly sealedToken: string;
          readonly workspaceName: string;
          readonly workspaceUrlKey: string;
        },
      ) {
        yield* db
          .insert(organizationLinearConnections)
          .values({
            organizationId,
            sealedToken: input.sealedToken,
            workspaceName: input.workspaceName,
            workspaceUrlKey: input.workspaceUrlKey,
          })
          .onConflictDoUpdate({
            target: organizationLinearConnections.organizationId,
            set: {
              sealedToken: input.sealedToken,
              workspaceName: input.workspaceName,
              workspaceUrlKey: input.workspaceUrlKey,
              updatedAt: new Date(),
            },
          })
          .pipe(Effect.orDie);
      }),
      disconnect: Effect.fnUntraced(function* (organizationId: OrganizationId) {
        yield* db
          .delete(projectLinearMappings)
          .where(eq(projectLinearMappings.organizationId, organizationId))
          .pipe(Effect.orDie);
        const rows = yield* db
          .delete(organizationLinearConnections)
          .where(eq(organizationLinearConnections.organizationId, organizationId))
          .returning()
          .pipe(Effect.orDie);
        return rows.length > 0;
      }),
      projectMapping: Effect.fnUntraced(function* (projectId: ProjectId) {
        const [row] = yield* db
          .select()
          .from(projectLinearMappings)
          .where(eq(projectLinearMappings.projectId, projectId))
          .pipe(Effect.orDie);
        return row === undefined
          ? null
          : yield* Schema.decodeUnknownEffect(LinearProjectMapping)(row).pipe(Effect.orDie);
      }),
      saveProjectMapping: Effect.fnUntraced(function* (
        projectId: ProjectId,
        organizationId: OrganizationId,
        input: LinearProjectMappingInput,
      ) {
        const now = new Date();
        const [row] = yield* db
          .insert(projectLinearMappings)
          .values({
            projectId,
            organizationId,
            teamId: input.teamId,
            teamKey: input.teamKey,
            teamName: input.teamName,
            linearProjectId: input.linearProjectId,
            linearProjectName: input.linearProjectName,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: projectLinearMappings.projectId,
            set: {
              organizationId,
              teamId: input.teamId,
              teamKey: input.teamKey,
              teamName: input.teamName,
              linearProjectId: input.linearProjectId,
              linearProjectName: input.linearProjectName,
              updatedAt: now,
            },
          })
          .returning()
          .pipe(Effect.orDie);
        return yield* Schema.decodeUnknownEffect(LinearProjectMapping)(row).pipe(Effect.orDie);
      }),
      removeProjectMapping: Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .delete(projectLinearMappings)
          .where(eq(projectLinearMappings.projectId, projectId))
          .returning()
          .pipe(Effect.orDie);
        return rows.length > 0;
      }),
    };
  },
);

export class LinearRepo extends Context.Service<
  LinearRepo,
  {
    readonly connection: (
      organizationId: OrganizationId,
    ) => Effect.Effect<SealedLinearConnection | null>;
    readonly saveConnection: (
      organizationId: OrganizationId,
      input: {
        readonly sealedToken: string;
        readonly workspaceName: string;
        readonly workspaceUrlKey: string;
      },
    ) => Effect.Effect<void>;
    readonly disconnect: (organizationId: OrganizationId) => Effect.Effect<boolean>;
    readonly projectMapping: (projectId: ProjectId) => Effect.Effect<LinearProjectMapping | null>;
    readonly saveProjectMapping: (
      projectId: ProjectId,
      organizationId: OrganizationId,
      input: LinearProjectMappingInput,
    ) => Effect.Effect<LinearProjectMapping>;
    readonly removeProjectMapping: (projectId: ProjectId) => Effect.Effect<boolean>;
  }
>()("@mend/db/repos/LinearRepo") {
  /** Ciphertext only; org-scoped connections and project-level Linear team/project mappings. */
  static readonly layer: Layer.Layer<LinearRepo, never, MendDB> = Layer.effect(
    LinearRepo,
    makeLinearRepo,
  );
}
