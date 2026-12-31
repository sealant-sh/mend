import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { signInAs } from "./api.ts";
import { type Person, type Postgres, reposOf, type Server } from "./rig.ts";

/**
 * A session with a change the server can read (`keepsChanges`): the project's repository in the
 * server's `<repos>/<project>.git`, made here with two commits, the session's base at the first and
 * its first checkpoint at the second, as the server's checkpoint thread would leave them.
 */

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "maintenance.auto=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", HOME: cwd } }).trim();

/** A project, a session of it with a change of three files, and the server's repository holding it. */
export const sessionWithChange = async (server: Server, ada: Person, pg: Postgres, scratch: string) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
  const work = mkdtempSync(join(scratch, "work-"));
  git(work, "init", "-q");
  git(work, "config", "user.name", "Ada Lovelace");
  git(work, "config", "user.email", "ada@example.com");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "cart.ts"), "export const total = (sum: number, tax: number, discount: number) => {\n  return sum * tax - discount;\n};\n");
  writeFileSync(join(work, "old.txt"), "gone soon\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "src", "cart.ts"), "export const total = (sum: number, tax: number, discount: number) => {\n  const net = sum - discount;\n  return net * tax;\n};\n");
  mkdirSync(join(work, "docs"));
  writeFileSync(join(work, "docs", "notes.md"), "# Notes\n\nThe discount comes off before tax.\n");
  git(work, "rm", "-q", "old.txt");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "checkpoint 1");
  const head = git(work, "rev-parse", "HEAD");
  const repo = join(reposOf(scratch, server.port), `${project}.git`);
  mkdirSync(reposOf(scratch, server.port), { recursive: true });
  git(scratch, "init", "-q", "--bare", repo);
  git(work, "push", "-q", repo, "HEAD:refs/heads/main");
  pg.sql(server.db, `UPDATE sessions SET base_commit = '${base}' WHERE id = '${sid}'`);
  pg.sql(server.db, `INSERT INTO worktrees (project_id, session_id) VALUES ('${project}', '${sid}')`);
  pg.sql(server.db, `INSERT INTO checkpoints (worktree_id, n, state, algo, commit_id, files, added, removed, made_at) SELECT id, 1, 'made', 'sha1', '${head}', 3, 5, 2, now() FROM worktrees WHERE session_id = '${sid}'`);
  return { sid, work, repo };
};

/** The session's next checkpoint, as a turn's end makes it: one more line in `src/cart.ts`, committed, pushed and registered. */
export const nextCheckpoint = (pg: Postgres, server: Server, change: { readonly sid: string; readonly work: string; readonly repo: string }) => {
  const { sid, work, repo } = change;
  writeFileSync(join(work, "src", "cart.ts"), "export const total = (sum: number, tax: number, discount: number) => {\n  const net = sum - discount;\n  const rounded = Math.round(net * tax);\n  return rounded;\n};\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "checkpoint 2");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", repo, "HEAD:refs/heads/main");
  pg.sql(server.db, `INSERT INTO checkpoints (worktree_id, n, state, algo, commit_id, files, added, removed, made_at) SELECT id, 2, 'made', 'sha1', '${head}', 3, 6, 2, now() FROM worktrees WHERE session_id = '${sid}'`);
};

