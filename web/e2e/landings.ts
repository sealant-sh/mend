import { signInAs } from "./api.ts";
import { expect } from "./fixtures.ts";
import type { Person, Postgres, Server } from "./rig.ts";

/**
 * Landings and pull requests as the server keeps them (`landings`, `pull_requests`): the rig runs
 * no machine and asks GitHub nothing, so what one came to is written here. A pull request's row is
 * never tried before tomorrow (`not_before`), so no pusher reads GitHub for it.
 */

export const REPO = "https://github.com/acme/checkout.git";

/** A session of a project whose repository is on GitHub, by its URL. */
export const githubSession = async (server: Server, ada: Person, shared = false, repo = REPO) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: [repo], shared });
  expect(project.status).toBe(201);
  const made = await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "Fix the cart total" });
  expect(made.status).toBe(201);
  return { op, sid: made.body.id };
};

/** A landing of session `sid` that pushed to `branch`, as the lander leaves it. */
export const pushed = (pg: Postgres, server: Server, sid: string, branch: string): string =>
  pg.sql(
    server.db,
    // As a query, so psql prints the id alone, without the INSERT's own tag.
    `WITH made AS (INSERT INTO landings (session_id, by_id, branch, state, checkpoint_n, commit_id, when_secs, done_at)
     SELECT id, owner_id, '${branch}', 'pushed', 1, '4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e', 1767175200, now() FROM sessions WHERE id = '${sid}' RETURNING id) SELECT id FROM made`,
  );

/**
 * A pull request from landing `landing`, open on GitHub, as a pusher leaves it: not to be read again
 * before tomorrow. A `head` given was read from the forge now, after the landing pushed.
 */
export const openPull = (pg: Postgres, server: Server, sid: string, landing: string, number: number, more: { readonly methods?: string; readonly head?: string; readonly mergeWhy?: string; readonly forge?: "github" | "gitlab"; readonly why?: string } = {}) =>
  pg.sql(
    server.db,
    `WITH made AS (INSERT INTO pull_requests (session_id, landing_id, repository, head, base, title, body, by_id, number, url, state, read_at, not_before, methods, head_sha, head_read_at, merge_why, forge, why)
     SELECT id, '${landing}', '${REPO}', 'mend/fix-cart', 'main', 'Take the discount off before tax', 'The total took tax on the discount.', owner_id, ${number}, 'https://github.com/acme/checkout/pull/${number}', 'open', now(), now() + interval '1 day',
       '${more.methods ?? ""}', '${more.head ?? ""}', ${(more.head ?? "") === "" ? "NULL" : "now()"}, '${(more.mergeWhy ?? "").replace(/'/g, "''")}', '${more.forge ?? "github"}', '${(more.why ?? "").replace(/'/g, "''")}' FROM sessions WHERE id = '${sid}' RETURNING id) SELECT id FROM made`,
  );
