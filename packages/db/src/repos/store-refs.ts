import { PgClient } from "@effect/sql-pg";
import type { ProjectRepositoryId, Sha, WorktreeId } from "@mend/domain";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

/**
 * A repository's refs in capture mode (docs/adr/0002-session-capture-store.md): `refs/heads/*`,
 * `refs/remotes/origin/*`, `refs/mend/base/*`, written only by Mend. Every move is a versioned
 * compare-and-swap in one statement; executors hold no statement and no URL that can move one.
 */

export interface StoreRef {
  readonly repositoryId: ProjectRepositoryId;
  readonly name: string;
  readonly sha: Sha;
  readonly version: number;
  readonly updatedAt: Date;
}

/** The ref moved (or appeared) since `seenVersion`; re-read and decide again. */
export class StoreRefConflictError extends Schema.TaggedError<StoreRefConflictError>()(
  "StoreRefConflictError",
  { repositoryId: Schema.String, name: Schema.String, seenVersion: Schema.NullOr(Schema.Int) },
) {}

export class StoreRefsRepo extends Context.Service<
  StoreRefsRepo,
  {
    readonly list: (repositoryId: ProjectRepositoryId) => Effect.Effect<ReadonlyArray<StoreRef>>;
    readonly get: (
      repositoryId: ProjectRepositoryId,
      name: string,
    ) => Effect.Effect<StoreRef | null>;
    /**
     * Move `name` to `sha` if it still stands at `seenVersion` (null = must not exist yet).
     * Returns the new row; fails `StoreRefConflictError` when the version does not match.
     */
    readonly set: (
      repositoryId: ProjectRepositoryId,
      name: string,
      sha: Sha,
      seenVersion: number | null,
    ) => Effect.Effect<StoreRef, StoreRefConflictError>;
    /** Delete `name` if it still stands at `seenVersion`. */
    readonly remove: (
      repositoryId: ProjectRepositoryId,
      name: string,
      seenVersion: number,
    ) => Effect.Effect<void, StoreRefConflictError>;
    /** The refs as a `{ name: sha }` map — what the runner writes into `packed-refs`. */
    readonly refsMap: (
      repositoryId: ProjectRepositoryId,
    ) => Effect.Effect<Readonly<Record<string, string>>>;
    /**
     * The repository a worktree is a checkout of (a set's root answers its first), with its refs:
     * what reading the worktree's captured git takes. Null once the worktree is gone.
     */
    readonly ofWorktree: (worktreeId: WorktreeId) => Effect.Effect<{
      readonly repositoryId: ProjectRepositoryId;
      readonly refs: Readonly<Record<string, string>>;
    } | null>;
  }
>()("@mend/db/repos/StoreRefsRepo") {
  static readonly layer: Layer.Layer<StoreRefsRepo, never, PgClient.PgClient> = Layer.effect(
    StoreRefsRepo,
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;

      const list = Effect.fnUntraced(function* (repositoryId: ProjectRepositoryId) {
        const rows = yield* sql<StoreRefRecord>`
          SELECT repository_id, name, sha, version, updated_at
            FROM store_refs WHERE repository_id = ${repositoryId}
           ORDER BY name`.pipe(Effect.orDie);
        return rows.map(toStoreRef);
      });

      const get = Effect.fnUntraced(function* (repositoryId: ProjectRepositoryId, name: string) {
        const [row] = yield* sql<StoreRefRecord>`
          SELECT repository_id, name, sha, version, updated_at
            FROM store_refs WHERE repository_id = ${repositoryId} AND name = ${name}`.pipe(
          Effect.orDie,
        );
        return row === undefined ? null : toStoreRef(row);
      });

      const set = Effect.fnUntraced(function* (
        repositoryId: ProjectRepositoryId,
        name: string,
        sha: Sha,
        seenVersion: number | null,
      ) {
        const rows =
          seenVersion === null
            ? yield* sql<StoreRefRecord>`
                INSERT INTO store_refs (project_id, repository_id, name, sha)
                SELECT project_id, id, ${name}, ${sha}
                  FROM project_repositories WHERE id = ${repositoryId}
                ON CONFLICT (repository_id, name) DO NOTHING
                RETURNING repository_id, name, sha, version, updated_at`.pipe(Effect.orDie)
            : yield* sql<StoreRefRecord>`
                UPDATE store_refs
                   SET sha = ${sha}, version = version + 1, updated_at = now()
                 WHERE repository_id = ${repositoryId} AND name = ${name} AND version = ${seenVersion}
                 RETURNING repository_id, name, sha, version, updated_at`.pipe(Effect.orDie);
        const row = rows[0];
        if (row === undefined) {
          return yield* new StoreRefConflictError({ repositoryId, name, seenVersion });
        }
        return toStoreRef(row);
      });

      const remove = Effect.fnUntraced(function* (
        repositoryId: ProjectRepositoryId,
        name: string,
        seenVersion: number,
      ) {
        const rows = yield* sql<{ readonly name: string }>`
          DELETE FROM store_refs
           WHERE repository_id = ${repositoryId} AND name = ${name} AND version = ${seenVersion}
           RETURNING name`.pipe(Effect.orDie);
        if (rows.length === 0) {
          return yield* new StoreRefConflictError({ repositoryId, name, seenVersion });
        }
      });

      const refsMap = Effect.fnUntraced(function* (repositoryId: ProjectRepositoryId) {
        const refs = yield* list(repositoryId);
        return Object.fromEntries(refs.map((ref) => [ref.name, ref.sha]));
      });

      const ofWorktree = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const [row] = yield* sql<{ readonly repositoryId: ProjectRepositoryId }>`
          SELECT p.id AS repository_id
            FROM worktrees asked
            JOIN worktrees w ON w.id = asked.id
              OR (asked.repository_id IS NULL AND w.set_id = asked.set_id)
            JOIN project_repositories p ON p.id = w.repository_id
           WHERE asked.id = ${worktreeId}
           ORDER BY p.position LIMIT 1`.pipe(Effect.orDie);
        return row === undefined
          ? null
          : { repositoryId: row.repositoryId, refs: yield* refsMap(row.repositoryId) };
      });

      return { list, get, set, remove, refsMap, ofWorktree };
    }),
  );
}

interface StoreRefRecord {
  readonly repositoryId: ProjectRepositoryId;
  readonly name: string;
  readonly sha: Sha;
  readonly version: number;
  readonly updatedAt: Date;
}

const toStoreRef = (row: StoreRefRecord): StoreRef => ({
  repositoryId: row.repositoryId,
  name: row.name,
  sha: row.sha,
  version: row.version,
  updatedAt: row.updatedAt,
});
