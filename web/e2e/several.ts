import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { signInAs } from "./api.ts";
import { type Person, type Postgres, reposOf, type Server } from "./rig.ts";

/**
 * Fixtures for sessions of several repositories (`MEND_SERVER_TEST_SEVERAL_REPOSITORIES=1`):
 * creates a 3-repository project (`api`, `web`, `docs`), seeds per-repository git commits and
 * checkpoints (`made`, `gone`, `refused`, `beside`), partial landings with `landing_parts`, and
 * per-repository pull requests.
 */

export const SEVERAL_REPOS = [
  "https://github.com/acme/api.git",
  "https://github.com/acme/web.git",
  "https://github.com/acme/docs.git",
] as const;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "maintenance.auto=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
      GIT_AUTHOR_DATE: "2026-12-31T12:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-31T12:00:00Z",
    },
  }).trim();

const seedRepo = (scratch: string, reposDir: string, bareName: string, baseFiles: Readonly<Record<string, string>>, headFiles?: Readonly<Record<string, string>>) => {
  const work = mkdtempSync(join(scratch, `several-${bareName}-`));
  git(work, "init", "-q");
  git(work, "config", "user.name", "Ada Lovelace");
  git(work, "config", "user.email", "ada@example.com");
  for (const [rel, body] of Object.entries(baseFiles)) {
    const full = join(work, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  let head = base;
  if (headFiles !== undefined) {
    for (const [rel, body] of Object.entries(headFiles)) {
      const full = join(work, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    }
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "checkpoint 1");
    head = git(work, "rev-parse", "HEAD");
  }
  mkdirSync(reposDir, { recursive: true });
  const bare = join(reposDir, bareName);
  git(scratch, "init", "-q", "--bare", bare);
  git(work, "push", "-q", bare, "HEAD:refs/heads/main");
  return { base, head };
};

export interface SeveralOptions {
  /** State of `web` at checkpoint 1: `"unchanged"`, `"changed"`, or `"refused"`. */
  readonly web?: "unchanged" | "changed" | "refused";
  /** State of `docs` at checkpoint 1: `"gone"` or `"unchanged"`. */
  readonly docs?: "gone" | "unchanged";
  /** Files at the top of `/workspace/repo` outside every repository. */
  readonly beside?: { readonly names: ReadonlyArray<string>; readonly more?: number; readonly cut?: boolean };
}

/** Creates a 3-repository project (`api`, `web`, `docs`) and a session with checkpoint 1 seeded. */
export const severalSession = async (server: Server, ada: Person, pg: Postgres, scratch: string, opts: SeveralOptions = {}) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "storefront", repositories: [...SEVERAL_REPOS] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Update checkout across repos" })).body.id;
  const reposDir = reposOf(scratch, server.port);

  const apiRepoName = `${project}-api.git`;
  const api = seedRepo(
    scratch,
    reposDir,
    apiRepoName,
    { "src/total.ts": "export const total = (sum: number, discount: number) => sum - discount;\n" },
    {
      "src/total.ts": "export const total = (sum: number, discount: number) => Math.max(0, sum - discount);\n",
      "src/total.test.ts": "import { total } from './total';\nexport const ok = total(10, 12) === 0;\n",
    },
  );

  const webRepoName = `${project}-web.git`;
  const webMode = opts.web ?? "unchanged";
  const web = seedRepo(
    scratch,
    reposDir,
    webRepoName,
    { "src/cart.tsx": "export const Cart = () => <div>Cart</div>;\n" },
    webMode === "changed" ? { "src/cart.tsx": "export const Cart = () => <div>Updated cart</div>;\n" } : undefined,
  );

  const docsRepoName = `${project}-docs.git`;
  const docsMode = opts.docs ?? "gone";
  const docs = seedRepo(scratch, reposDir, docsRepoName, { "README.md": "# Docs\n" });

  pg.sql(server.db, `UPDATE session_repositories SET base_commit = '${api.base}' WHERE session_id = '${sid}' AND position = 1`);
  pg.sql(server.db, `UPDATE session_repositories SET base_commit = '${web.base}' WHERE session_id = '${sid}' AND position = 2`);
  pg.sql(server.db, `UPDATE session_repositories SET base_commit = '${docs.base}' WHERE session_id = '${sid}' AND position = 3`);
  pg.sql(server.db, `INSERT INTO worktrees (project_id, session_id) VALUES ('${project}', '${sid}')`);

  const besideNamed = (opts.beside?.names ?? []).join("\n").replace(/'/g, "''");
  const besideMore = opts.beside?.more ?? 0;
  const besideCut = opts.beside?.cut === true ? "true" : "false";

  // Repository 1: api (made, 2 files changed)
  pg.sql(
    server.db,
    `INSERT INTO checkpoints (worktree_id, n, repository, state, algo, repo, commit_id, files, added, removed, beside, beside_more, beside_cut, made_at)
     SELECT id, 1, 1, 'made', 'sha1', '${apiRepoName}', '${api.head}', 2, 3, 1, '${besideNamed}', ${besideMore}, ${besideCut}, now()
     FROM worktrees WHERE session_id = '${sid}'`,
  );

  // Repository 2: web (made or refused)
  if (webMode === "refused") {
    pg.sql(
      server.db,
      `INSERT INTO checkpoints (worktree_id, n, repository, state, algo, repo, why, made_at)
       SELECT id, 1, 2, 'refused', 'sha1', '${webRepoName}', 'web has a symlink pointing outside the repository', now()
       FROM worktrees WHERE session_id = '${sid}'`,
    );
  } else {
    const webFiles = webMode === "changed" ? 1 : 0;
    pg.sql(
      server.db,
      `INSERT INTO checkpoints (worktree_id, n, repository, state, algo, repo, commit_id, files, added, removed, made_at)
       SELECT id, 1, 2, 'made', 'sha1', '${webRepoName}', '${web.head}', ${webFiles}, ${webFiles}, ${webFiles}, now()
       FROM worktrees WHERE session_id = '${sid}'`,
    );
  }

  // Repository 3: docs (gone or unchanged)
  if (docsMode === "gone") {
    pg.sql(
      server.db,
      `INSERT INTO checkpoints (worktree_id, n, repository, state, algo, repo, why, made_at)
       SELECT id, 1, 3, 'gone', 'sha1', '${docsRepoName}', 'docs was not in the workspace when it was saved', now()
       FROM worktrees WHERE session_id = '${sid}'`,
    );
  } else {
    pg.sql(
      server.db,
      `INSERT INTO checkpoints (worktree_id, n, repository, state, algo, repo, commit_id, files, added, removed, made_at)
       SELECT id, 1, 3, 'made', 'sha1', '${docsRepoName}', '${docs.head}', 0, 0, 0, now()
       FROM worktrees WHERE session_id = '${sid}'`,
    );
  }

  return { op, project, sid, apiHead: api.head, webHead: web.head };
};

/** Seeds a partial multi-repository landing (`api` pushed, `web` failed, `docs` nothing) and optional open PR in `api`. */
export const seedPartialLanding = (pg: Postgres, server: Server, sid: string, apiCommit: string, opts: { readonly withApiPull?: boolean } = {}) => {
  const landing = pg.sql(
    server.db,
    `WITH made AS (
       INSERT INTO landings (session_id, by_id, branch, named, state, why, checkpoint_n, when_secs, done_at)
       SELECT id, owner_id, 'mend/checkout-fix', true, 'partial', 'pushed api; web failed: branch diverged on origin', 1, 1767175200, now()
       FROM sessions WHERE id = '${sid}'
       RETURNING id
     ) SELECT id FROM made`,
  );
  pg.sql(
    server.db,
    `INSERT INTO landing_parts (landing_id, repository, name, repo_url, state, why, commit_id, mend_commit, done_at) VALUES
     ('${landing}', 1, 'api', '${SEVERAL_REPOS[0]}', 'pushed', '', '${apiCommit}', true, now()),
     ('${landing}', 2, 'web', '${SEVERAL_REPOS[1]}', 'failed', 'branch mend/checkout-fix diverged on origin', '', false, now()),
     ('${landing}', 3, 'docs', '${SEVERAL_REPOS[2]}', 'nothing', 'the session has no change', '', false, now())`,
  );
  let pullId = "";
  if (opts.withApiPull === true) {
    pullId = pg.sql(
      server.db,
      `WITH made AS (
         INSERT INTO pull_requests (session_id, landing_id, repository, repository_name, head, base, title, body, by_id, number, url, state, read_at, not_before, methods, head_sha, head_read_at, forge)
         SELECT id, '${landing}', '${SEVERAL_REPOS[0]}', 'api', 'mend/checkout-fix', 'main', 'Update checkout across repos', 'Clamp checkout total at zero.', owner_id, 14, 'https://github.com/acme/api/pull/14', 'open', now(), now() + interval '1 day', 'merge,squash', '${apiCommit}', now(), 'github'
         FROM sessions WHERE id = '${sid}'
         RETURNING id
       ) SELECT id FROM made`,
    );
  }
  return { landing, pullId };
};
