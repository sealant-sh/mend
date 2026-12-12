import type { DatabaseSync } from "node:sqlite";

/**
 * An agy conversation is one SQLite database. Its public session id is the cascade id,
 * not the trajectory id. Check the same facts during discovery and on the server, before
 * trusting a file named by the sender. Never interpret the steps' signed protobufs.
 */
export const isAntigravityConversation = (db: DatabaseSync, nativeId: string): boolean => {
  db.exec("PRAGMA trusted_schema = OFF");
  const tables = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name IN ('trajectory_meta', 'steps')",
    )
    .all();
  if (tables.length !== 2) return false;
  const ids = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
  return (
    ids.length === 1 &&
    ids[0]?.["cascade_id"] === nativeId &&
    db.prepare("SELECT 1 FROM steps WHERE step_payload IS NOT NULL LIMIT 1").get() !== undefined
  );
};
