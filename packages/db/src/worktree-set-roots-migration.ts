import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * Sessions across the repositories of a project (docs/adr/0032, phase 3).
 *
 * - A worktree of a project with several repositories has a folder around their checkouts, which is
 *   saved on a chain of its own: the set's root, a `worktrees` row with no repository. A set has at
 *   most one. `agent_sessions.root_worktree_id` mirrors it, null while the set is one checkout.
 * - What a set's checkouts share is the set's: `worktree_set_follows` now carries the change's
 *   owner and a removal's mark from the row they are written on to the set and to every other
 *   checkout, so any of them answers for the set.
 * - `store_refs` is keyed by repository: `mend/<name>` is a branch in each of them.
 *
 * A server from before this migration, still running while an upgrade rolls out, writes no
 * `repository_id` on a ref; `store_refs_repository` fills it with the project's first.
 */
export const worktreeSetRootsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE worktrees ALTER COLUMN repository_id DROP NOT NULL`;
  yield* sql`CREATE UNIQUE INDEX worktrees_set_root_key ON worktrees (set_id)
    WHERE repository_id IS NULL`;
  yield* sql`ALTER TABLE agent_sessions
    ADD COLUMN root_worktree_id text REFERENCES worktrees(id) ON DELETE SET NULL`;

  // A row that names its set and no repository is the set's root; one that names neither is an
  // older server's.
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION worktree_set_and_repository() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.set_id IS NULL THEN
        IF NEW.repository_id IS NULL THEN
          SELECT id INTO NEW.repository_id FROM project_repositories
            WHERE project_id = NEW.project_id ORDER BY position LIMIT 1;
        END IF;
        INSERT INTO worktree_sets (id, project_id, name, access_policy, change_owner_user_id,
          change_owner_recorded, change_owner_proven, created_at, updated_at)
        VALUES (NEW.id, NEW.project_id, NEW.name, NEW.access_policy, NEW.change_owner_user_id,
          NEW.change_owner_recorded, NEW.change_owner_proven, NEW.created_at, NEW.updated_at)
        ON CONFLICT (id) DO NOTHING;
        NEW.set_id := NEW.id;
      END IF;
      RETURN NEW;
    END $$`);
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION worktree_set_last_worktree() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM worktree_sets s WHERE s.id = OLD.set_id
        AND NOT EXISTS (SELECT 1 FROM worktrees w
          WHERE w.set_id = OLD.set_id AND w.repository_id IS NOT NULL);
      RETURN NULL;
    END $$`);
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION worktree_set_follows() RETURNS trigger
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
      -- The rows this writes come through here again and find nothing left to write.
      UPDATE worktrees SET
        change_owner_user_id = NEW.change_owner_user_id,
        change_owner_recorded = NEW.change_owner_recorded,
        change_owner_proven = NEW.change_owner_proven,
        removal_phase = NEW.removal_phase,
        removal_id = NEW.removal_id,
        removal_since = NEW.removal_since
      WHERE set_id = NEW.set_id AND id <> NEW.id
        AND (change_owner_user_id, change_owner_recorded, change_owner_proven, removal_phase,
             removal_id, removal_since)
          IS DISTINCT FROM
            (NEW.change_owner_user_id, NEW.change_owner_recorded, NEW.change_owner_proven,
             NEW.removal_phase, NEW.removal_id, NEW.removal_since);
      RETURN NULL;
    END $$`);
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION agent_session_worktree_set() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.worktree_set_id IS NULL THEN
        SELECT set_id INTO NEW.worktree_set_id FROM worktrees WHERE id = NEW.worktree_id;
      END IF;
      SELECT id INTO NEW.root_worktree_id FROM worktrees
        WHERE set_id = NEW.worktree_set_id AND repository_id IS NULL;
      RETURN NEW;
    END $$`);

  // A session works in every checkout of its set.
  yield* sql.unsafe(`CREATE OR REPLACE FUNCTION removal_fence_sessions_in(wid text)
    RETURNS TABLE (session_id text) LANGUAGE sql STABLE AS $$
      SELECT s.id FROM agent_sessions s
       WHERE s.worktree_set_id = (SELECT set_id FROM worktrees WHERE id = wid)
      UNION
      SELECT r.session_id FROM session_repositories r WHERE r.worktree_id = wid
      UNION
      SELECT s.id
        FROM worktrees w
        JOIN project_links l ON l.linked_project_id = w.project_id AND l.worktree_name = w.name
        JOIN agent_sessions s ON s.project_id = l.project_id
       WHERE w.id = wid
    $$`);

  yield* sql`ALTER TABLE store_refs
    ADD COLUMN repository_id text REFERENCES project_repositories(id) ON DELETE CASCADE`;
  yield* sql`UPDATE store_refs r SET repository_id = (
    SELECT id FROM project_repositories p WHERE p.project_id = r.project_id
    ORDER BY position LIMIT 1)`;
  yield* sql`ALTER TABLE store_refs
    ALTER COLUMN repository_id SET NOT NULL,
    DROP CONSTRAINT store_refs_pkey,
    ADD CONSTRAINT store_refs_pkey PRIMARY KEY (repository_id, name)`;
  yield* sql.unsafe(`CREATE FUNCTION store_ref_repository() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.repository_id IS NULL THEN
        SELECT id INTO NEW.repository_id FROM project_repositories
          WHERE project_id = NEW.project_id ORDER BY position LIMIT 1;
      END IF;
      RETURN NEW;
    END $$`);
  yield* sql`CREATE TRIGGER store_refs_repository BEFORE INSERT ON store_refs
    FOR EACH ROW EXECUTE FUNCTION store_ref_repository()`;
});
