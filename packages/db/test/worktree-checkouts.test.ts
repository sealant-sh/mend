import { PgClient } from "@effect/sql-pg";
import { ProjectId, ProjectRepositoryId, SessionId, Sha, WorktreeId } from "@mend/domain";
import { HandoffBranch, HandoffCutAt, HandoffMachine, HexSha } from "@mend/domain/workbench";
import { Effect, Layer, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/index.ts";
import { CaptureChainsRepo } from "../src/repos/capture-store/index.ts";
import { ChangeLandingsRepo } from "../src/repos/change-landings.ts";
import { CheckpointsRepo, type NewCheckpoint } from "../src/repos/checkpoints.ts";
import { ProjectRepositories } from "../src/repos/project-repositories.ts";
import { RemovalFencesRepo } from "../src/repos/removal-fences.ts";
import { StoreRefsRepo } from "../src/repos/store-refs.ts";
import { WorktreeChangesRepo } from "../src/repos/worktree-changes.ts";
import { KEPT_ON_FIRST_CHECKOUT, WorktreesRepo } from "../src/repos/worktrees.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const DATABASE = `mend_worktree_checkouts_test_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${DATABASE}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const scratch = PgClient.layer({
  url: Redacted.make(url.toString()),
  transformResultNames: Str.snakeToCamel,
  transformQueryNames: Str.camelToSnake,
});
const repos = Layer.mergeAll(
  ProjectRepositories.layer,
  WorktreesRepo.layer,
  CaptureChainsRepo.layer,
  RemovalFencesRepo.layer,
  SessionsRepo.layer,
  StoreRefsRepo.layer,
  CheckpointsRepo.layer,
  WorktreeChangesRepo.layer,
  ChangeLandingsRepo.layer,
).pipe(Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratch))));
const manage = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(admin), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ProjectRepositories
    | WorktreesRepo
    | CaptureChainsRepo
    | RemovalFencesRepo
    | SessionsRepo
    | StoreRefsRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | ChangeLandingsRepo
    | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(repos), Effect.scoped));

const BASE = Sha.make("a".repeat(40));
const TIP = Sha.make("b".repeat(40));
const OWNER = "dana";
const SHOP = ProjectId.make("shop");
const API = ProjectRepositoryId.make("shop");
const WEB = ProjectRepositoryId.make("shop-web");

const sha = (digit: string) => Schema.decodeUnknownSync(HexSha)(digit.repeat(40));

/** Keyed by a checkout because they are about its repository, or moved by a statement of their own. */
const OF_ONE_REPOSITORY = [
  "agent_sessions",
  "capture_put_authority",
  "capture_seals",
  "capture_summaries",
  "capture_tombstones",
  "capture_upload_windows",
  "captures",
  "checkpoint_restores",
  "checkpoints",
  "executor_capture_evidence",
  "fenced_node_preservations",
  "hot_workspaces",
  "packs",
  "proof_artifacts",
  "resource_instances",
  "resource_loads",
  "resource_own_databases",
  "session_history_recoveries",
  "session_repositories",
  "worktree_chain",
  "worktree_changes",
  "worktree_leases",
];

/** A worktree of the shop with a session in it, as one is made before the second repository. */
const worktree = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const created = yield* (yield* WorktreesRepo).create({
      id: WorktreeId.make(id),
      projectId: SHOP,
      name: id,
      directory: id,
      branch: `mend/${id}`,
      baseSha: BASE,
      baseRef: "main",
      handoff: null,
    });
    yield* sql`INSERT INTO agent_sessions
        (id, project_id, worktree_id, harness, worktree, branch, base_sha, status, owner_user_id)
      VALUES (${`s-${id}`}, ${SHOP}, ${id}, 'codex', ${id}, ${`mend/${id}`}, ${BASE}, 'completed',
        'dana')`;
    return created;
  });
/** Its checkout of the web repository, and the root around both. */
const spread = (id: string) =>
  Effect.gen(function* () {
    const worktrees = yield* WorktreesRepo;
    const first = yield* worktree(id);
    const { setId } = yield* worktrees.checkoutsOf(first.id);
    const web = yield* worktrees.create({
      id: WorktreeId.make(`${id}-web`),
      projectId: SHOP,
      repositoryId: WEB,
      setId,
      name: id,
      directory: `${id}-web`,
      branch: `mend/${id}`,
      baseSha: TIP,
      baseRef: "trunk",
      handoff: null,
    });
    return { first, web, root: yield* worktrees.ensureRoot(first.id) };
  });

describe.skipIf(postgres.skip)("a worktree across a project's repositories", () => {
  beforeAll(async () => {
    await manage(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${DATABASE}`);
      }),
    );
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.forEach(
            Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
            ([, migration]) => migration,
            { discard: true },
          ),
        );
        yield* sql`INSERT INTO projects (id, name, organization_id, origin_url, store_path,
            default_branch)
          VALUES (${SHOP}, 'shop', (SELECT id FROM organizations LIMIT 1),
            'git@github.com:acme/api.git', '/store/shop/repo.git', 'main')`;
        yield* (yield* ProjectRepositories).add({
          id: WEB,
          projectId: SHOP,
          name: "web",
          originUrl: "git@gitlab.com:acme/web.git",
          storePath: "/store/shop/web/repo.git",
          defaultBranch: "trunk",
          adoptedSha: TIP,
          gitAuthMode: "mend-key",
          installCommand: null,
        });
      }),
    );
  }, 60_000);
  afterAll(async () => {
    await manage(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`,
        );
      }),
    );
  });

  it("is one worktree to people, with every checkout and the root for its stored work", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const { first, web, root } = yield* spread("listed");
        // The second launch to find the repository missing takes the first one's checkout.
        const { setId } = yield* worktrees.checkoutsOf(web.id);
        const again = yield* worktrees.create({
          id: WorktreeId.make("listed-web-again"),
          projectId: SHOP,
          repositoryId: WEB,
          setId,
          name: "listed",
          directory: "listed-web-again",
          branch: "mend/listed",
          baseSha: TIP,
          baseRef: null,
          handoff: null,
        });
        return {
          first,
          web,
          root,
          again: again.id,
          rootAgain: yield* worktrees.ensureRoot(web.id),
          people: (yield* worktrees.listForProject(SHOP)).map((row) => row.id),
          every: (yield* worktrees.listEveryForProject(SHOP)).map((row) => row.id),
          named: (yield* worktrees.byName(SHOP, "listed"))?.id,
          checkouts: yield* worktrees.checkoutsOf(root),
          session: yield* (yield* SessionsRepo).byId(SessionId.make("s-listed")),
          repository: (yield* (yield* ProjectRepositories).ofWorktree(web.id)).name,
          use: yield* (yield* ProjectRepositories).useOf(SHOP),
        };
      }),
    );
    expect(seen.again).toBe(seen.web.id);
    expect(seen.rootAgain).toBe(seen.root);
    expect(seen.people).toEqual([seen.first.id]);
    expect(seen.every.toSorted()).toEqual([seen.first.id, seen.web.id, seen.root].toSorted());
    expect(seen.named).toBe(seen.first.id);
    expect(seen.checkouts.rootId).toBe(seen.root);
    expect(
      seen.checkouts.checkouts.map((checkout) => [checkout.worktree.id, checkout.repository.name]),
    ).toEqual([
      [seen.first.id, "api"],
      [seen.web.id, "web"],
    ]);
    expect(seen.session.rootWorktreeId).toBe(seen.root);
    expect(seen.repository).toBe("web");
    // The session goes on in web's checkout when api leaves, so removing api deletes none.
    expect(seen.use.get(API)).toEqual({ worktrees: 1, sessions: 0 });
  });

  it("reads as handed off when the handoff was of a later repository", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const first = yield* worktree("carried");
        const { setId } = yield* worktrees.checkoutsOf(first.id);
        yield* worktrees.create({
          id: WorktreeId.make("carried-web"),
          projectId: SHOP,
          repositoryId: WEB,
          setId,
          name: "carried",
          directory: "carried-web",
          branch: "mend/carried",
          baseSha: TIP,
          baseRef: "trunk",
          handoff: {
            machine: HandoffMachine.make("dana-mbp"),
            localBranch: HandoffBranch.make("fix/login"),
            cutAt: HandoffCutAt.make("2026-12-27T07:42:05.000Z"),
            head: sha("1"),
            index: sha("2"),
            checkpoint: sha("3"),
            mergeBase: sha("4"),
            worktreeTree: sha("5"),
            indexTree: sha("6"),
            ownerUserId: "dana",
            deltaPack: "captures/carried-web/0/packs/1",
            commitsAhead: 1,
            previous: null,
          },
        });
        return {
          listed: (yield* worktrees.listForProject(SHOP)).find(({ id }) => id === first.id),
          found: yield* worktrees.byHandoffCheckpoint(SHOP, Sha.make("3".repeat(40))),
          later: yield* (yield* ProjectRepositories).laterOf([SHOP]),
        };
      }),
    );
    expect(seen.listed?.handoff?.machine).toBe("dana-mbp");
    expect([seen.found?.id, seen.found?.handoff?.localBranch]).toEqual(["carried", "fix/login"]);
    expect(seen.later.map(({ name, defaultBranch }) => [name, defaultBranch])).toEqual([
      ["web", "trunk"],
    ]);
  });
  it("shares its change's owner and a removal's mark between its checkouts", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const fences = yield* RemovalFencesRepo;
        const { first, web, root } = yield* spread("shared");
        const owner = yield* worktrees.changeOwnerOf(web.id);
        const sessions = yield* fences.sessionsIn(web.id);
        yield* fences.take({ kind: "worktree", id: first.id });
        yield* (yield* CaptureChainsRepo).init(root);
        const claimed = yield* (yield* CaptureChainsRepo)
          .claim(root, "s-shared")
          .pipe(Effect.option);
        return { owner, sessions, claimed: claimed._tag };
      }),
    );
    expect(seen).toEqual({ owner: "dana", sessions: ["s-shared"], claimed: "None" });
  });

  it("ends an executor's leases on every checkout with its root's, and no other executor's", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const chains = yield* CaptureChainsRepo;
        const { first, web, root } = yield* spread("leased");
        for (const id of [root, first.id, web.id]) yield* chains.init(id);
        // The web checkout has been claimed before: each lease counts its own epochs.
        const before = yield* chains.claim(web.id, "mend:setup");
        yield* chains.release(web.id, before.epoch);
        const held = yield* chains.claim(root, "s-leased", undefined, "launch-1");
        yield* chains.claim(web.id, "s-leased", undefined, "launch-1");
        yield* chains.claim(first.id, "s-other", undefined, "launch-2");
        yield* chains.release(root, held.epoch);
        const released = [yield* chains.leaseOf(web.id), yield* chains.leaseOf(first.id)];
        const next = yield* chains.claim(root, "s-leased", undefined, "launch-3");
        const web2 = yield* chains.claim(web.id, "s-leased", undefined, "launch-3");
        yield* chains.fence(root, next.epoch);
        const fenced = yield* chains.leaseOf(web.id);
        return { released, web2, fenced, chain: yield* chains.headOf(web.id) };
      }),
    );
    expect(seen.released[0]?.executorId).toBeNull();
    expect(seen.released[1]).toMatchObject({ executorId: "s-other", live: true });
    expect(seen.fenced).toMatchObject({
      executorId: null,
      live: false,
      epoch: seen.web2.epoch + 1,
    });
    expect(seen.chain?.headEpoch).toBe(seen.web2.epoch + 1);
  });

  it("places every table keyed by a worktree on the whole worktree or on one repository", async () => {
    const tables = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly name: string }>`SELECT c.table_name AS name
          FROM information_schema.columns c JOIN information_schema.tables t USING (table_name)
          WHERE c.column_name = 'worktree_id' AND c.table_schema = 'public'
            AND t.table_schema = 'public' AND t.table_type = 'BASE TABLE' ORDER BY 1`;
      }),
    );
    expect(tables.map((table) => table.name)).toEqual(
      [...KEPT_ON_FIRST_CHECKOUT, ...OF_ONE_REPOSITORY].toSorted(),
    );
  });

  it("goes on in its next repository when its first leaves the project", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const { first, web, root } = yield* spread("handed");
        yield* worktrees.handOver(first.id, web.id);
        yield* worktrees.remove(first.id);
        return {
          web,
          root,
          session: yield* (yield* SessionsRepo).byId(SessionId.make("s-handed")),
          listed: (yield* worktrees.byName(SHOP, "handed"))?.id,
          checkouts: yield* worktrees.checkoutsOf(web.id),
        };
      }),
    );
    expect(seen.session).toMatchObject({
      worktreeId: seen.web.id,
      rootWorktreeId: seen.root,
      worktree: "handed-web",
      baseSha: TIP,
    });
    expect(seen.listed).toBe(seen.web.id);
    expect(seen.checkouts.checkouts).toHaveLength(1);
  });

  it("keeps one branch name in each repository", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const refs = yield* StoreRefsRepo;
        yield* refs.set(API, "refs/heads/mend/fix", BASE, null);
        yield* refs.set(WEB, "refs/heads/mend/fix", TIP, null);
        return [yield* refs.refsMap(API), yield* refs.refsMap(WEB)];
      }),
    );
    expect(seen).toEqual([{ "refs/heads/mend/fix": BASE }, { "refs/heads/mend/fix": TIP }]);
  });

  it("stores a moment's checkpoints in every repository or in none", async () => {
    const at = (worktreeId: WorktreeId, ordinal: number, setOrdinal: number): NewCheckpoint => ({
      worktreeId,
      sessionId: null,
      ordinal,
      setOrdinal,
      ref: `refs/mend/checkpoints/${worktreeId}/${ordinal}`,
      sha: BASE,
      sealantRunId: null,
      seq: 0n,
      trigger: "user-mark",
    });
    const seen = await run(
      Effect.gen(function* () {
        const checkpoints = yield* CheckpointsRepo;
        const { first, web } = yield* spread("moments");
        for (const ordinal of [0, 1, 2]) yield* checkpoints.create(at(first.id, ordinal, ordinal));
        // The web repository joined with its base, and is in step from the next moment on.
        yield* checkpoints.create(at(web.id, 0, 0));
        const [own, beside] = yield* checkpoints.createAcross([
          at(first.id, 3, 3),
          at(web.id, 1, 3),
        ]);
        const taken = yield* checkpoints
          .createAcross([at(first.id, 4, 4), at(web.id, 1, 4)])
          .pipe(Effect.flip);
        return {
          own,
          beside,
          taken: taken.existing.id,
          first: (yield* checkpoints.listForWorktree(first.id)).length,
          web: yield* checkpoints.listForWorktree(web.id),
        };
      }),
    );
    // A number is said only where it is not the checkpoint's own.
    expect([seen.own?.ordinal, seen.own?.setOrdinal]).toEqual([3, undefined]);
    expect([seen.beside?.ordinal, seen.beside?.setOrdinal]).toEqual([1, 3]);
    expect(seen.taken).toBe(seen.beside?.id);
    expect(seen.first).toBe(4);
    expect(seen.web).toHaveLength(2);
  });

  it("answers a worktree's changes in the project's order, and counts them as one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const changes = yield* WorktreeChangesRepo;
        const session = SessionId.make("s-counted");
        const { first, web } = yield* spread("counted");
        // Made in the other order: the project's order is the repositories', not the rows'.
        const later = yield* changes.ensureForWorktree(SHOP, web.id, web.branch, TIP);
        const own = yield* changes.ensureForWorktree(SHOP, first.id, first.branch, BASE);
        const countOf = () =>
          changes.annotationsForSessions([session]).pipe(Effect.map(([row]) => row));
        const uncounted = yield* countOf();
        yield* changes.refreshHead(own.id, BASE, session);
        yield* changes.recordFileCount(own.id, BASE, 0);
        yield* changes.refreshHead(later.id, TIP, session);
        yield* changes.recordFileCount(later.id, TIP, 2);
        yield* sql`INSERT INTO review_comments (id, change_id, author_kind, author_name, body, state)
          VALUES ('c-web', ${later.id}, 'reviewer', 'Ada', 'Round per order.', 'open')`;
        const alone = yield* worktree("alone");
        yield* changes.ensureForWorktree(SHOP, alone.id, alone.branch, BASE);
        return {
          own: own.id,
          later: later.id,
          across: yield* changes.acrossWorktree(web.id),
          uncounted,
          counted: yield* countOf(),
          alone: yield* changes.acrossWorktree(alone.id),
        };
      }),
    );
    expect(seen.across.map(({ change, name, baseRef }) => [change.id, name, baseRef])).toEqual([
      [seen.own, "api", "main"],
      [seen.later, "web", "trunk"],
    ]);
    expect(seen.uncounted?.fileCount).toBeNull();
    // Only the second repository changed, and the session still has work to review.
    expect(seen.counted).toMatchObject({ changeId: seen.own, fileCount: 2, openComments: 1 });
    // One repository is the workspace itself, and has no folder to name.
    expect(seen.alone.map(({ name }) => name)).toEqual([null]);
  });

  it("answers every repository's newest pull request, with what its landing said of it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO "user" (id, name, email) VALUES (${OWNER}, 'Dana', 'dana@example.com')`;
        const changes = yield* WorktreeChangesRepo;
        const landings = yield* ChangeLandingsRepo;
        const { first, web } = yield* spread("landed");
        const own = yield* changes.ensureForWorktree(SHOP, first.id, first.branch, BASE);
        const later = yield* changes.ensureForWorktree(SHOP, web.id, web.branch, TIP);
        const land = (changeId: typeof own.id, number: number, conflict: boolean) =>
          landings.record({
            changeId,
            sessionId: SessionId.make("s-landed"),
            projectId: SHOP,
            checkpoint: null,
            commitSha: null,
            remoteBranch: "mend/landed",
            oneOff: false,
            trigger: "manual",
            userId: OWNER,
            togetherId: "together-1",
            issue: { key: "CHK-212", relation: number === 1 ? "fixes" : "part-of" },
            result: {
              outcome: "pull-request",
              pushedSha: TIP,
              pullRequest: {
                number,
                url: `https://github.com/acme/repo/pull/${number}`,
                state: "open",
                title: null,
                observedAt: new Date("2026-12-27T09:00:00Z"),
                ...(conflict ? { conflict } : {}),
              },
            },
          });
        // Landed out of order: the answer is in the project's.
        const second = yield* land(later.id, 2, true);
        yield* land(own.id, 1, false);
        const [row] = yield* changes.annotationsForSessions([SessionId.make("s-landed")]);
        const settled = yield* landings.observePullRequest(second.id, {
          number: 2,
          url: "https://github.com/acme/repo/pull/2",
          state: "merged",
          title: null,
          observedAt: new Date("2026-12-27T10:00:00Z"),
        });
        return { row, second, settled };
      }),
    );
    expect(seen.row?.pullRequest?.number).toBe(1);
    expect(seen.row?.pullRequests).toEqual([
      { repository: "api", number: 1, url: "https://github.com/acme/repo/pull/1", state: "open" },
      {
        repository: "web",
        number: 2,
        url: "https://github.com/acme/repo/pull/2",
        state: "open",
        conflict: true,
      },
    ]);
    expect(seen.second).toMatchObject({
      togetherId: "together-1",
      issue: { key: "CHK-212", relation: "part-of" },
      pullRequest: { conflict: true },
    });
    // What a landing said is kept; only what GitHub last answered moves.
    expect(seen.settled?.issue).toEqual({ key: "CHK-212", relation: "part-of" });
    expect(seen.settled?.pullRequest).toMatchObject({ state: "merged" });
    expect(seen.settled?.pullRequest?.conflict).toBeUndefined();
  });
});
