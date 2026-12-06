import { NodeCrypto } from "@effect/platform-node";
import { PgClient } from "@effect/sql-pg";
import {
  AgentConversationReposLayer,
  ExecutorReposLayer,
  migrations,
  notifyEvent,
  openEvents,
  type PreviewPreparationClaim,
  PreviewPreparationsRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  PreviewReposLayer,
  ProjectsRepo,
  ProjectReposLayer,
  ServiceObservationsRepo,
  SessionProcessReposLayer,
  SessionReposLayer,
  SlackInstallsRepo,
  SlackThreadsRepo,
  EventBus,
  makeEventBus,
  ChangeLandingsRepo,
  ChangePassesRepo,
  ChangeToursRepo,
  MendDB,
  ReviewCommentsRepo,
  ServicesRepo,
  SlackProofDeliveriesRepo,
  WorktreeChangesRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import {
  AgentTurnId,
  OrganizationId,
  PreviewId,
  ProjectId,
  ServiceForwardId,
  ServiceId,
  SessionId,
  WorktreeId,
} from "@mend/domain";
import { SlackReports } from "@mend/jobs";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import { ResourceStatusReads } from "@mend/sessions";
import { WorktreeReads } from "@mend/sessions";
import { makeFakeSlack, type FakeSlackCall } from "@mend/slack/client";
import { SecretCipher } from "@mend/store";
import { it, layer } from "@mend/test-ci/effect-vitest";
import {
  Deferred,
  Effect,
  Exit,
  Layer,
  Redacted,
  Schema,
  Scope,
  Stream,
  String as Str,
} from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";

import { PreviewSetupConfig } from "./preview-config.ts";
import { PREVIEW_GATEWAY_DEFAULTS } from "./preview-gateway-settings.ts";
import { SlackPreviewReadsLayer } from "./preview-reads.ts";
import { SlackReportEventsLayer } from "./slack-report-events.ts";

const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_slack_previews_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(postgres.adminUrl);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const admin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PgClient.layer({ url: Redacted.make(postgres.adminUrl) })),
      Effect.scoped,
    ),
  );

const APP_URL = "https://app.mend.test";
const ORG = OrganizationId.make("org-slack");
const PROJECT = ProjectId.make("p-billing");
const WORKTREE = WorktreeId.make("wt-billing");
const OTHER_WORKTREE = WorktreeId.make("wt-other");
const SERVICE_SESSION = SessionId.make("s-service");
const SERVICE = ServiceId.make("svc-web");
/** Two sessions in one worktree, each started from its own Slack thread. */
const THREADS = [
  {
    sessionId: SessionId.make("s-thread-a"),
    threadTs: "1700000100.000100",
    statusTs: "1700000100.000200",
  },
  {
    sessionId: SessionId.make("s-thread-b"),
    threadTs: "1700000200.000100",
    statusTs: "1700000200.000200",
  },
] as const;
const ELSEWHERE = {
  sessionId: SessionId.make("s-elsewhere"),
  threadTs: "1700000300.000100",
  statusTs: "1700000300.000200",
} as const;

const slack = makeFakeSlack([
  {
    teamId: "T-acme",
    teamName: "Acme",
    appId: "A-acme",
    botId: "B-acme",
    botUserId: "U-bot",
    botToken: "xoxb-acme",
    appToken: "xapp-acme",
  },
]);

const pg = PgClient.layer({
  url: Redacted.make(scratchUrl),
  transformResultNames: Str.snakeToCamel,
  maxConnections: 6,
});
const database = MendDB.layer.pipe(Layer.provideMerge(pg));
const repos = Layer.mergeAll(
  ExecutorReposLayer,
  AgentConversationReposLayer,
  ChangeLandingsRepo.layer,
  ChangePassesRepo.layer,
  ChangeToursRepo.layer,
  ExecutorReposLayer,
  PreviewPreparationsRepo.layer,
  PreviewReposLayer.pipe(Layer.provide(NodeCrypto.layer)),
  ProjectReposLayer,
  ReviewCommentsRepo.layer,
  ServiceObservationsRepo.layer,
  ServicesRepo.layer,
  SessionProcessReposLayer,
  SessionReposLayer,
  SlackInstallsRepo.layer,
  SlackThreadsRepo.layer,
  SlackProofDeliveriesRepo.layer,
  WorktreeChangesRepo.layer,
).pipe(Layer.provideMerge(database));
const outside = Layer.mergeAll(
  slack.layer,
  Layer.succeed(SecretCipher, {
    encrypt: (plaintext) => Effect.succeed(`sealed:${plaintext}`),
    decrypt: (sealed) => Effect.succeed(sealed.replace(/^sealed:/u, "")),
  }),
  Layer.mock(WorktreeReads, {}),
  Layer.succeed(PreviewSetupConfig, {
    setup: {
      _tag: "On",
      routing: { mode: "domain-https", domain: "preview.test", port: 443 },
      gateway: { bind: "127.0.0.1", port: 443, ...PREVIEW_GATEWAY_DEFAULTS },
    },
  }),
  Layer.succeed(
    NetworkConfig,
    makePublicNetwork(Schema.decodeUnknownSync(PublicOrigin)(APP_URL), []),
  ),
);
/** The worker's half as main.ts composes it: the bus, the reporter, Slack's preview read. */
const worker = SlackReportEventsLayer.pipe(
  Layer.provide(EventBus.layer),
  Layer.provide(
    SlackReports.layer.pipe(
      Layer.provide(ResourceStatusReads.layerNone),
      Layer.provide(SlackPreviewReadsLayer),
    ),
  ),
);
const services = repos.pipe(Layer.provideMerge(outside));
/** Runs `check` until its assertions hold, as vi.waitFor does; fails after 30 seconds. */
const eventually = <A, E, R>(check: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const exit = yield* Effect.exit(check);
      if (Exit.isSuccess(exit) || Date.now() >= deadline) return yield* exit;
      yield* Effect.sleep("50 millis");
    }
  });

const editsOf = (statusTs: string) =>
  slack.calls.flatMap((call: FakeSlackCall) =>
    call.kind === "update" && call.input.ts === statusTs ? [call.input] : [],
  );
const linesOf = (statusTs: string) =>
  editsOf(statusTs).map((edit) => edit.text.split("\n").slice(1));
const opensOf = (statusTs: string) =>
  editsOf(statusTs).map((edit) =>
    [...JSON.stringify(edit.blocks).matchAll(/"url":"([^"]*preview-auth[^"]*)"/gu)].map(
      ([, url]) => url,
    ),
  );

const gapLine = (state: string) =>
  `billing-api · named in the request · claude · ${state} · mend/wt-gap`;

let turns = 0;
/** A turn of a thread session ended, and preparation claimed it, as the preparation job does. */
const claimTurn = (sessionId: SessionId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    turns += 1;
    const id = AgentTurnId.make(`turn-${turns}`);
    yield* sql`INSERT INTO agent_turns (id, session_id, process_id, ordinal, input, status, ended_at)
      VALUES (${id}, ${sessionId}, ${`agent-${sessionId}`}, ${turns}, 'fix it', 'completed', now())`;
    const claim = yield* (yield* PreviewPreparationsRepo).claim(id, 60_000);
    if (claim === null) return yield* Effect.die("the turn was not claimed");
    return claim;
  });

describe.skipIf(postgres.skip)("Slack previews, from Postgres to the thread", () => {
  let previewId = PreviewId.make("unallocated");
  let preparation: PreviewPreparationClaim;

  beforeAll(() =>
    admin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    ),
  );
  const seedWorld = Effect.fn(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.forEach(
        Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
        ([, migration]) => migration,
        { discard: true },
      );
      yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
          VALUES ('maria', 'Maria', 'maria@example.com', now())`;
      yield* sql`INSERT INTO organizations (id, name) VALUES (${ORG}, 'Acme')`;
      yield* sql`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES (${ORG}, 'maria', 'owner')`;
      yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id,
            visibility, created_by_user_id)
          VALUES (${PROJECT}, 'billing-api', '/store/p-billing', 'main', ${ORG}, 'shared', 'maria')`;
      for (const worktree of [WORKTREE, OTHER_WORKTREE]) {
        yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
            VALUES (${worktree}, ${PROJECT}, ${worktree}, ${worktree}, ${`mend/${worktree}`}, 'abc')`;
      }
      const session = (id: SessionId, worktree: WorktreeId, status: string) =>
        sql`INSERT INTO agent_sessions (id, project_id, worktree_id, owner_user_id, harness,
              worktree, branch, base_sha, status, origin)
            VALUES (${id}, ${PROJECT}, ${worktree}, 'maria', 'claude', ${worktree},
              ${`mend/${worktree}`}, 'abc', ${status}, 'slack')`;
      for (const { sessionId } of THREADS) yield* session(sessionId, WORKTREE, "completed");
      yield* session(ELSEWHERE.sessionId, OTHER_WORKTREE, "completed");
      // The Service runs in a sibling session of the worktree that has no thread.
      yield* session(SERVICE_SESSION, WORKTREE, "running");
      for (const id of [...THREADS.map((t) => t.sessionId), ELSEWHERE.sessionId]) {
        yield* sql`INSERT INTO session_processes (id, session_id, sealant_workspace_id, kind, status)
            VALUES (${`agent-${id}`}, ${id}, 'ws-1', 'agent-protocol', 'exited')`;
      }
      yield* sql`INSERT INTO services (id, session_id, name, declaration_source, workspace_port,
            browser_scheme)
          VALUES (${SERVICE}, ${SERVICE_SESSION}, 'web', 'explicit-run', 5173, 'http')`;

      const installs = yield* SlackInstallsRepo;
      yield* installs.save({
        organizationId: ORG,
        teamId: "T-acme",
        teamName: "Acme",
        botUserId: "U-bot",
        appId: "A-acme",
        sealedAppToken: "sealed:xapp-acme",
        sealedBotToken: "sealed:xoxb-acme",
        webOrigin: "https://web.mend.test",
        installedByUserId: "maria",
      });
      const threads = yield* SlackThreadsRepo;
      for (const thread of [...THREADS, ELSEWHERE]) {
        yield* threads.record({
          sessionId: thread.sessionId,
          teamId: "T-acme",
          channelId: "C-general",
          threadTs: thread.threadTs,
          requestTs: thread.threadTs,
          slackUserId: "U-maria",
          projectSource: "message",
          external: false,
        });
        // A line an earlier release wrote: the first look compares it by its text.
        yield* sql`UPDATE slack_threads SET status_ts = ${thread.statusTs},
              reported_state = 'completed', reported_status = 'billing-api · named in the request'
            WHERE session_id = ${thread.sessionId}`;
      }
      // The worktree's preview, allocated as the web's first read allocates it.
      const [view] = yield* (yield* PreviewsRepo).ensureForWorktree(WORKTREE);
      if (view === undefined) return yield* Effect.die("no preview was allocated");
      previewId = view.preview.id;
    });
    yield* Layer.build(worker);
    // The bus's LISTEN connects after the layer is built; a write before it would never be heard.
    yield* eventually(
      Effect.map(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ readonly listening: boolean }>`SELECT EXISTS (
                  SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND query ILIKE 'LISTEN %'
                ) AS listening`,
        ),
        (rows) => expect(rows).toEqual([{ listening: true }]),
      ),
    );
  });

  afterAll(async () => {
    await admin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`,
        );
      }),
    );
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
  // Real PostgreSQL, its LISTEN bus and the worker, on the live clock.
  layer(world, { excludeTestServices: true, timeout: 120_000 })("with the worker running", (it) => {
    it.effect(
      "keeps preview facts out of both status messages and releases the current Open with the turn",
      () =>
        Effect.gen(function* () {
          const both = (lines: ReadonlyArray<string>) => {
            for (const { statusTs } of THREADS) expect(linesOf(statusTs).at(-1)).toEqual(lines);
          };
          const open = `${APP_URL}/preview-auth?preview=${previewId}&path=%2F`;
          const pendingOpen = () =>
            Effect.flatMap(
              SqlClient.SqlClient,
              (sql) =>
                sql<{
                  readonly context: { readonly previewUrl: string | null };
                }>`SELECT context FROM slack_proof_turns WHERE turn_id = ${preparation.turnId}`,
            );

          preparation = yield* claimTurn(THREADS[0].sessionId);
          yield* Effect.flatMap(PreviewPreparationsRepo, (repo) =>
            repo.progress(preparation, {
              service: "web",
              previewId: null,
              startId: `preview-turn:${preparation.turnId}`,
              phase: "setup",
              note: null,
            }),
          );
          yield* Effect.promise(() => vi.waitFor(() => both([]), { timeout: 20_000 }));

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO session_processes (id, session_id, sealant_workspace_id,
              sealant_session_id, kind, status, service_id, attempt_ordinal, argv)
            VALUES ('att-web', ${SERVICE_SESSION}, 'ws-1', 'pty-web', 'service', 'running',
              ${SERVICE}, 1, '["npm", "run", "dev"]'::jsonb)`;
            yield* sql`UPDATE services SET current_attempt_id = 'att-web' WHERE id = ${SERVICE}`;
            yield* sql`INSERT INTO service_forwards (id, service_id, sealant_workspace_id, state)
            VALUES ('fwd-web', ${SERVICE}, 'ws-1', 'active')`;
            yield* (yield* PreviewPreparationsRepo).decide(preparation, {
              _tag: "Started",
              service: "web",
              previewId: null,
              note: null,
            });
            yield* (yield* ServiceObservationsRepo).record({
              serviceId: SERVICE,
              forwardId: ServiceForwardId.make("fwd-web"),
              state: "reachable",
              source: "probe",
              httpStatus: 200,
            });
          });
          yield* eventually(
            Effect.map(pendingOpen(), (rows) => expect(rows[0]?.context.previewUrl).toBe(open)),
          );
          const answeredEdits = THREADS.map(({ statusTs }) => editsOf(statusTs).length);

          for (let check = 0; check < 6; check++) {
            yield* Effect.flatMap(ServiceObservationsRepo, (observations) =>
              observations.record({
                serviceId: SERVICE,
                forwardId: ServiceForwardId.make("fwd-web"),
                state: "reachable",
                source: "probe",
                httpStatus: 200,
              }),
            );
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2_000)));
          }
          expect(THREADS.map(({ statusTs }) => editsOf(statusTs).length)).toEqual(answeredEdits);

          yield* Effect.gen(function* () {
            const previews = yield* PreviewControlsRepo;
            const sql = yield* SqlClient.SqlClient;
            yield* previews.changeControl(previewId, {
              _tag: "Stop",
              by: "maria",
              at: new Date(),
            });
            yield* sql`UPDATE session_processes SET status = 'exited', exited_at = now()
            WHERE id = 'att-web'`;
            yield* notifyEvent(yield* PgClient.PgClient, {
              type: "session-process",
              sessionId: SERVICE_SESSION,
              projectId: PROJECT,
            });
          });
          yield* eventually(
            Effect.map(pendingOpen(), (rows) => expect(rows[0]?.context.previewUrl).toBeNull()),
          );

          for (const { statusTs } of THREADS) {
            expect(linesOf(statusTs)).toEqual([[]]);
            expect(opensOf(statusTs)).toEqual([[]]);
          }
          expect(JSON.stringify(slack.calls)).not.toMatch(/ticket|preview\.test|__mend/u);
          expect(editsOf(ELSEWHERE.statusTs)).toEqual([]);
        }),
      120_000,
    );

    it.effect(
      "brings a thread up to date with what changed while the events connection was down",
      () =>
        Effect.gen(function* () {
          const GAP = {
            sessionId: SessionId.make("s-gap"),
            statusTs: "1700000400.000200",
          } as const;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-gap', ${PROJECT}, 'wt-gap', 'wt-gap', 'mend/wt-gap', 'abc')`;
            yield* sql`INSERT INTO agent_sessions (id, project_id, worktree_id, owner_user_id, harness,
            worktree, branch, base_sha, status, origin)
          VALUES (${GAP.sessionId}, ${PROJECT}, 'wt-gap', 'maria', 'claude', 'wt-gap',
            'mend/wt-gap', 'abc', 'idle', 'slack')`;
            yield* sql`INSERT INTO session_processes (id, session_id, sealant_workspace_id, kind, status)
          VALUES ('agent-s-gap', ${GAP.sessionId}, 'ws-1', 'agent-protocol', 'running')`;
            yield* sql`INSERT INTO agent_turns (id, session_id, process_id, ordinal, input, status, ended_at)
          VALUES ('turn-gap-1', ${GAP.sessionId}, 'agent-s-gap', 1, 'fix it', 'completed', now())`;
            yield* (yield* SlackThreadsRepo).record({
              sessionId: GAP.sessionId,
              teamId: "T-acme",
              channelId: "C-general",
              threadTs: "1700000400.000100",
              requestTs: "1700000400.000100",
              slackUserId: "U-maria",
              projectSource: "message",
              external: false,
            });
            yield* sql`UPDATE slack_threads SET status_ts = ${GAP.statusTs},
            reported_state = 'completed', reported_status = 'billing-api · named in the request'
          WHERE session_id = ${GAP.sessionId}`;
          });
          const lose = Deferred.makeUnsafe<void>();
          const reconnect = Deferred.makeUnsafe<void>();
          let opens = 0;
          const gappedBus = Layer.effect(
            EventBus,
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient;
              return yield* makeEventBus<SqlError | string, never>(
                Effect.gen(function* () {
                  opens += 1;
                  if (opens === 1) {
                    const payloads = yield* openEvents(sql);
                    return Stream.merge(
                      payloads,
                      Stream.fromEffect(Deferred.await(lose)).pipe(
                        Stream.flatMap(() => Stream.fail("connection lost")),
                      ),
                    );
                  }
                  yield* Deferred.await(reconnect);
                  return yield* openEvents(sql);
                }),
              );
            }),
          );
          const gapped = yield* Scope.make();
          yield* Layer.buildWithScope(
            SlackReportEventsLayer.pipe(
              Layer.provide(gappedBus),
              Layer.provide(
                SlackReports.layer.pipe(
                  Layer.provide(ResourceStatusReads.layerNone),
                  Layer.provide(SlackPreviewReadsLayer),
                ),
              ),
            ),
            gapped,
          );
          try {
            yield* Deferred.succeed(lose, undefined);
            yield* Effect.promise(() =>
              vi.waitFor(
                () =>
                  expect(editsOf(GAP.statusTs).map((edit) => edit.text)).toEqual([
                    gapLine("completed"),
                  ]),
                { timeout: 20_000 },
              ),
            );
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO agent_turns (id, session_id, process_id, ordinal, input, status,
              ended_at)
            VALUES ('turn-gap-2', ${GAP.sessionId}, 'agent-s-gap', 2, 'and the docs', 'failed',
              now())`;
            });
            yield* Deferred.succeed(reconnect, undefined);
            yield* Effect.promise(() =>
              vi.waitFor(() => expect(editsOf(GAP.statusTs).at(-1)?.text).toBe(gapLine("failed")), {
                timeout: 20_000,
              }),
            );
            expect(opens).toBe(2);
          } finally {
            yield* Scope.close(gapped, Exit.void);
          }
        }),
      120_000,
    );

    it.effect(
      "keeps preparation failures quiet and hides status when the project turns private",
      () =>
        Effect.gen(function* () {
          const failed = yield* claimTurn(ELSEWHERE.sessionId);
          yield* Effect.flatMap(PreviewPreparationsRepo, (repo) =>
            repo.decide(failed, {
              _tag: "Refused",
              service: "web",
              previewId: null,
              reason: "mend.toml refuses web: setup · exited 1\nnpm ERR! missing script",
            }),
          );
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(linesOf(ELSEWHERE.statusTs).at(-1)).toEqual([]), {
              timeout: 20_000,
            }),
          );

          yield* Effect.flatMap(ProjectsRepo, (projects) =>
            projects.setVisibility(PROJECT, "private"),
          );
          yield* Effect.promise(() =>
            vi.waitFor(
              () => {
                for (const { statusTs } of [...THREADS, ELSEWHERE]) {
                  expect(editsOf(statusTs).at(-1)?.text).toBe("not shown · the project is private");
                  expect(opensOf(statusTs).at(-1)).toEqual([]);
                }
              },
              { timeout: 30_000 },
            ),
          );
        }),
      120_000,
    );
  });
});
