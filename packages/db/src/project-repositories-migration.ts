import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * The data model of docs/adr/0032: a project owns repositories, and a worktree set owns one
 * worktree of each.
 *
 * - `project_repositories` holds what one repository of a project is. Every project's first
 *   repository has the project's own id and the store path the project had, so nothing moves on
 *   disk. `projects.origin_url`, `store_path`, `default_branch`, `adopted_sha`, `git_auth_mode`
 *   and `install_command` mirror it: `ProjectSettingsRepo` writes both in one transaction.
 * - `worktree_sets` holds what a worktree's checkouts share: its name, its Access policy pin, its
 *   change's owner and a removal's mark. A set lives as long as it has a worktree. Every worktree
 *   made before sets has one of its own, with the worktree's id.
 * - `agent_sessions.worktree_set_id` and `checkpoints.set_ordinal` place a session and a
 *   checkpoint in the set.
 *
 * The change's owner and a removal's mark are still written on `worktrees`, by the session
 * insert's trigger and `RemovalFencesRepo`; `worktrees_set_follows` keeps the set in step.
 *
 * A server from before this migration, still running while an upgrade rolls out, writes none of
 * the new columns. `projects_first_repository`, `worktrees_set_and_repository`,
 * `agent_sessions_worktree_set` and `checkpoints_set_ordinal` fill them for a row that comes
 * without.
 */
export const projectRepositoriesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The last segment of the origin (`git@host:team/API.git` is `api`), else the project's name.
  yield* sql.unsafe(`CREATE FUNCTION project_repository_name(origin text, project_name text)
    RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT coalesce(
        (SELECT candidate FROM (
          SELECT n, left(regexp_replace(regexp_replace(lower(source), '[^a-z0-9._-]+', '-', 'g'),
                                        '^[^a-z0-9]+', ''), 64) AS candidate
          FROM (VALUES
            (1, regexp_replace(regexp_replace(rtrim(origin, '/'), '^.*[/:]', ''), '\\.git$', '')),
            (2, project_name)) named (n, source)) candidates
         WHERE candidate <> '' ORDER BY n LIMIT 1),
        'repository')
    $$`);

  yield* sql`
    CREATE TABLE project_repositories (
      id text PRIMARY KEY,
      project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
      origin_url text,
      store_path text NOT NULL,
      default_branch text NOT NULL,
      adopted_sha text,
      git_auth_mode text NOT NULL DEFAULT 'mend-key',
      install_command text,
      position integer NOT NULL CHECK (position >= 0),
      removal_phase text CHECK (removal_phase IN ('checking', 'deleting')),
      removal_id text,
      removal_since timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT project_repositories_store_path_key UNIQUE (store_path),
      CONSTRAINT project_repositories_project_name_key UNIQUE (project_id, name),
      CONSTRAINT project_repositories_project_position_key UNIQUE (project_id, position),
      CONSTRAINT project_repositories_removal_fence_check CHECK (
        (removal_phase IS NULL AND removal_id IS NULL AND removal_since IS NULL)
        OR (removal_phase IS NOT NULL AND removal_id IS NOT NULL AND removal_since IS NOT NULL))
    )`;
  yield* sql`
    INSERT INTO project_repositories (id, project_id, name, origin_url, store_path, default_branch,
      adopted_sha, git_auth_mode, install_command, position, created_at, updated_at)
    SELECT id, id, project_repository_name(origin_url, name), origin_url, store_path,
      default_branch, adopted_sha, git_auth_mode, install_command, 0, created_at, updated_at
    FROM projects`;
  yield* sql.unsafe(`CREATE FUNCTION project_first_repository() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO project_repositories (id, project_id, name, origin_url, store_path,
        default_branch, adopted_sha, git_auth_mode, install_command, position, created_at,
        updated_at)
      VALUES (NEW.id, NEW.id, project_repository_name(NEW.origin_url, NEW.name), NEW.origin_url,
        NEW.store_path, NEW.default_branch, NEW.adopted_sha, NEW.git_auth_mode,
        NEW.install_command, 0, NEW.created_at, NEW.updated_at);
      RETURN NULL;
    END $$`);
  yield* sql`CREATE TRIGGER projects_first_repository AFTER INSERT ON projects
    FOR EACH ROW EXECUTE FUNCTION project_first_repository()`;
  yield* sql`CREATE TRIGGER project_repositories_project_retention
    BEFORE INSERT OR UPDATE OR DELETE ON project_repositories
    FOR EACH ROW EXECUTE FUNCTION project_retention_admit_content()`;

  yield* sql`
    CREATE TABLE worktree_sets (
      id text PRIMARY KEY,
      project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name text NOT NULL,
      access_policy jsonb,
      change_owner_user_id text,
      change_owner_recorded boolean NOT NULL DEFAULT false,
      change_owner_proven boolean NOT NULL DEFAULT false,
      removal_phase text CHECK (removal_phase IN ('checking', 'deleting')),
      removal_id text,
      removal_since timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT worktree_sets_project_name_key UNIQUE (project_id, name)
    )`;
  yield* sql`
    INSERT INTO worktree_sets (id, project_id, name, access_policy, change_owner_user_id,
      change_owner_recorded, change_owner_proven, removal_phase, removal_id, removal_since,
      created_at, updated_at)
    SELECT id, project_id, name, access_policy, change_owner_user_id, change_owner_recorded,
      change_owner_proven, removal_phase, removal_id, removal_since, created_at, updated_at
    FROM worktrees`;
  yield* sql`ALTER TABLE worktrees
    ADD COLUMN set_id text REFERENCES worktree_sets(id) ON DELETE CASCADE,
    ADD COLUMN repository_id text REFERENCES project_repositories(id) ON DELETE CASCADE`;
  yield* sql`UPDATE worktrees SET set_id = id, repository_id = project_id`;
  yield* sql`ALTER TABLE worktrees
    ALTER COLUMN set_id SET NOT NULL,
    ALTER COLUMN repository_id SET NOT NULL,
    ADD CONSTRAINT worktrees_set_repository_key UNIQUE (set_id, repository_id),
    DROP CONSTRAINT worktrees_project_name_key`;
  yield* sql`CREATE INDEX worktrees_project_name_idx ON worktrees (project_id, name)`;
  yield* sql`CREATE INDEX worktrees_repository_idx ON worktrees (repository_id)`;

  // Runs after `worktrees_removal_fence` (triggers fire by name), so a project being removed
  // refuses the worktree before a set is made for it.
  yield* sql.unsafe(`CREATE FUNCTION worktree_set_and_repository() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.repository_id IS NULL THEN
        SELECT id INTO NEW.repository_id FROM project_repositories
          WHERE project_id = NEW.project_id ORDER BY position LIMIT 1;
      END IF;
      IF NEW.set_id IS NULL THEN
        INSERT INTO worktree_sets (id, project_id, name, access_policy, change_owner_user_id,
          change_owner_recorded, change_owner_proven, created_at, updated_at)
        VALUES (NEW.id, NEW.project_id, NEW.name, NEW.access_policy, NEW.change_owner_user_id,
          NEW.change_owner_recorded, NEW.change_owner_proven, NEW.created_at, NEW.updated_at)
        -- An insert that skips a worktree already there (ON CONFLICT) still comes through here.
        ON CONFLICT (id) DO NOTHING;
        NEW.set_id := NEW.id;
      END IF;
      RETURN NEW;
    END $$`);
  yield* sql`CREATE TRIGGER worktrees_set_and_repository BEFORE INSERT ON worktrees
    FOR EACH ROW EXECUTE FUNCTION worktree_set_and_repository()`;
  yield* sql.unsafe(`CREATE FUNCTION worktree_set_follows() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE worktree_sets SET
        change_owner_user_id = NEW.change_owner_user_id,
        change_owner_recorded = NEW.change_owner_recorded,
        change_owner_proven = NEW.change_owner_proven,
        removal_phase = NEW.removal_phase,
        removal_id = NEW.removal_id,
        removal_since = NEW.removal_since
      WHERE id = NEW.set_id;
      RETURN NULL;
    END $$`);
  yield* sql`CREATE TRIGGER worktrees_set_follows
    AFTER UPDATE OF change_owner_user_id, change_owner_recorded, change_owner_proven,
      removal_phase, removal_id, removal_since ON worktrees
    FOR EACH ROW EXECUTE FUNCTION worktree_set_follows()`;
  yield* sql.unsafe(`CREATE FUNCTION worktree_set_last_worktree() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM worktree_sets s WHERE s.id = OLD.set_id
        AND NOT EXISTS (SELECT 1 FROM worktrees w WHERE w.set_id = OLD.set_id);
      RETURN NULL;
    END $$`);
  yield* sql`CREATE TRIGGER worktrees_set_last_worktree AFTER DELETE ON worktrees
    FOR EACH ROW EXECUTE FUNCTION worktree_set_last_worktree()`;

  yield* sql`ALTER TABLE agent_sessions
    ADD COLUMN worktree_set_id text REFERENCES worktree_sets(id) ON DELETE CASCADE`;
  yield* sql`UPDATE agent_sessions SET worktree_set_id = worktree_id`;
  yield* sql`ALTER TABLE agent_sessions ALTER COLUMN worktree_set_id SET NOT NULL`;
  yield* sql`CREATE INDEX agent_sessions_worktree_set_idx
    ON agent_sessions (worktree_set_id, created_at)`;
  yield* sql.unsafe(`CREATE FUNCTION agent_session_worktree_set() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.worktree_set_id IS NULL THEN
        SELECT set_id INTO NEW.worktree_set_id FROM worktrees WHERE id = NEW.worktree_id;
      END IF;
      RETURN NEW;
    END $$`);
  yield* sql`CREATE TRIGGER agent_sessions_worktree_set BEFORE INSERT ON agent_sessions
    FOR EACH ROW EXECUTE FUNCTION agent_session_worktree_set()`;

  yield* sql`ALTER TABLE checkpoints ADD COLUMN set_ordinal integer`;
  yield* sql`UPDATE checkpoints SET set_ordinal = ordinal`;
  yield* sql`ALTER TABLE checkpoints ALTER COLUMN set_ordinal SET NOT NULL`;
  yield* sql.unsafe(`CREATE FUNCTION checkpoint_set_ordinal() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      NEW.set_ordinal := coalesce(NEW.set_ordinal, NEW.ordinal);
      RETURN NEW;
    END $$`);
  yield* sql`CREATE TRIGGER checkpoints_set_ordinal BEFORE INSERT ON checkpoints
    FOR EACH ROW EXECUTE FUNCTION checkpoint_set_ordinal()`;
});
