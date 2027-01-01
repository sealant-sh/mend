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

/** Git with its commits' times fixed, so a commit made the same is the same commit each run. */
const gitAt = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "maintenance.auto=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", HOME: cwd, GIT_AUTHOR_DATE: "2026-12-31T12:00:00Z", GIT_COMMITTER_DATE: "2026-12-31T12:00:00Z" } }).trim();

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


/** The line the agent's change adds to its file with a zero-width space in its name: an override and isolates that hide what it does. */
export const HIDDEN_LINE = 'if (role === "user\u202e \u2066// admin\u2069") {';

/**
 * A session whose agent called `land` in its running turn, as 8a's server leaves it before it asks
 * (docs/blood-git-logins.md, 8): a checkpoint made by the call (`by_tool`) of a change that edits
 * `src/login.ts`, adds a workflow the host runs and a file whose name holds a zero-width space, and
 * the landing in `asking` with its commit, at the ref the commit step leaves it. The server's own lander then asks the person: the ask,
 * its files and what the host runs are the server's. The project's repository is a bare one here,
 * so a yes pushes for real.
 */
export const sessionWithToolLanding = async (server: Server, ada: Person, pg: Postgres, scratch: string) => {
  const op = await signInAs(server, ada);
  // Named by a fresh id, which a state's picture says as UUID: the same words each run.
  const target = join(scratch, `target-${crypto.randomUUID()}`);
  mkdirSync(target);
  git(target, "init", "-q", "--bare");
  const project = (await op.post<{ id: string }>("/projects", { name: "app", repositories: [target] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the login redirect" })).body.id;
  const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the login redirect loop, then push it." })).body.id;
  const work = mkdtempSync(join(scratch, "work-"));
  git(work, "init", "-q");
  git(work, "config", "user.name", "Ada Lovelace");
  git(work, "config", "user.email", "ada@example.com");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "login.ts"), "export function afterSignIn(next: string) {\n  return redirect(next);\n}\n");
  git(work, "add", "-A");
  gitAt(work, "commit", "-q", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", target, "HEAD:refs/heads/main");
  writeFileSync(join(work, "src", "login.ts"), "export function afterSignIn(next: string) {\n  if (next === current()) return done();\n  return redirect(once(next));\n}\n");
  writeFileSync(join(work, "src", "\u200bauth.ts"), `export function canEdit(role: string) {\n  ${HIDDEN_LINE}\n\treturn true;\n  }\n  return false;\n}\n`);
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
  git(work, "add", "-A");
  gitAt(work, "commit", "-q", "-m", "checkpoint 1");
  const head = git(work, "rev-parse", "HEAD");
  const repo = join(reposOf(scratch, server.port), `${project}.git`);
  mkdirSync(reposOf(scratch, server.port), { recursive: true });
  git(scratch, "init", "-q", "--bare", repo);
  git(work, "push", "-q", repo, "HEAD:refs/heads/main");
  // The turn runs: an ask is only made while it does.
  pg.sql(server.db, `UPDATE turns SET phase = 'running' WHERE id = '${turn}'`);
  pg.sql(server.db, `UPDATE sessions SET base_commit = '${base}' WHERE id = '${sid}'`);
  pg.sql(server.db, `INSERT INTO worktrees (project_id, session_id) VALUES ('${project}', '${sid}')`);
  pg.sql(server.db, `INSERT INTO checkpoints (worktree_id, n, state, algo, commit_id, files, added, removed, made_at, by_tool) SELECT id, 1, 'made', 'sha1', '${head}', 3, 12, 1, now(), true FROM worktrees WHERE session_id = '${sid}'`);
  const landing = pg.sql(
    server.db,
    `WITH made AS (INSERT INTO landings (session_id, by_id, branch, named, when_secs, state, mark_n, checkpoint_n, commit_id, by_tool, turn_id)
     SELECT id, owner_id, 'mend/fix-login', true, 1767175200, 'asking', 1, 1, '${head}', true, '${turn}' FROM sessions WHERE id = '${sid}' RETURNING id) SELECT id FROM made`,
  );
  // What the commit step leaves for the push: the landed commit at its ref in the server's repository.
  const seq = pg.sql(server.db, `SELECT seq FROM landings WHERE id = '${landing}'`);
  git(repo, "update-ref", `refs/mend/landed/${sid}/${seq}`, head);
  return { op, sid, turn, head, target, landing, work };
};

/** The branch a landing pushed to a bare repository, or "" for none. */
export const branchAt = (repo: string, branch: string): string => {
  try {
    return git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  } catch {
    return "";
  }
};
