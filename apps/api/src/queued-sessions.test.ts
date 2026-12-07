import { PgClient } from "@effect/sql-pg";
import {
  LaunchRequest,
  NewWorkbenchSession,
  NotFound,
  QueueSessionRequest,
} from "@mend/api-contracts";
import {
  OrganizationReposLayer,
  ProjectsRepo,
  ProjectReposLayer,
  QueuedSessionsRepo,
  SessionProcessReposLayer,
  SessionsRepo,
  SessionReposLayer,
  MEND_EVENTS_CHANNEL,
  MendPointer,
  migrations,
  InstanceRolesRepo,
  MendDB,
  ServicesRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  EventPublisher,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import {
  OrganizationId,
  ProjectId,
  QueuedSessionId,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import type { Session } from "@mend/domain/workbench";
import { layer } from "@mend/test-ci/effect-vitest";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Redacted,
  Schedule,
  Schema,
  Scope,
  String as Str,
} from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ProjectAccess } from "./access.ts";
import { Adoptions } from "./adoptions.ts";
import {
  CLONE_STOPPED_BY_RESTART,
  QueuedSessions,
  START_STOPPED_BY_RESTART,
} from "./queued-sessions.ts";
import { type CreateSessionInput, SessionStart } from "./session-start.ts";

const postgres = postgresTestConfig();
const database = `mend_queued_sessions_${process.pid}_${Date.now()}`;
const scratchUrl = new URL(postgres.adminUrl);
scratchUrl.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const pg = PgClient.layer({
  url: Redacted.make(scratchUrl.toString()),
  transformResultNames: Str.snakeToCamel,
});
const repos = Layer.mergeAll(
  InstanceRolesRepo.layer,
  OrganizationReposLayer,
  ProjectReposLayer,
  QueuedSessionsRepo.layer,
  ServicesRepo.layer,
  SessionProcessReposLayer,
  SessionReposLayer,
  WorktreeChangesRepo.layer,
  WorktreesRepo.layer,
).pipe(Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(pg))));

const ORG = OrganizationId.make("org-northwind");
const ADA = { userId: "ada", credential: null };
const BOB = { userId: "bob", credential: null };

/** One start as `SessionStart` was asked for it: what reaches the engine. */
interface Started {
  readonly actorUserId: string;
  readonly projectId: ProjectId;
  readonly input: CreateSessionInput;
  readonly sessionId: SessionId;
  readonly launch: LaunchRequest | null;
}

/**
 * One API process: its adoptions, its queued sessions (swept as it builds), and a `SessionStart`
 * that records each start and writes the session row the engine would. Every launch it is handed
 * completes `launched`.
 */
const makeProcess = Effect.fn(function* (options: { readonly refuseCreate?: boolean } = {}) {
  const started: Started[] = [];
  /** How each launch waits for one of the account's launch slots (`LaunchAnswer.slot`). */
  const slots: Array<string> = [];
  const deviceIds: Array<string | null> = [];
  const launched = yield* Deferred.make<SessionId>();
  const sessionStart = Layer.effect(
    SessionStart,
    Effect.gen(function* () {
      const sessions = yield* SessionsRepo;
      const sql = yield* SqlClient.SqlClient;
      return {
        createInWorktreeAs: () => Effect.die("queued sessions never start in a worktree"),
        settleUnlaunched: () => Effect.void,
        createAs: (actor, projectId, input) =>
          Effect.gen(function* () {
            if (options.refuseCreate === true)
              return yield* Effect.fail(new NotFound({ id: projectId }));
            const id = SessionId.make(crypto.randomUUID());
            const worktreeId = WorktreeId.make(`wt-${id}`);
            yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
              VALUES (${worktreeId}, ${projectId}, ${id}, ${id}, ${`mend/${id}`}, 'abc')`.pipe(
              Effect.orDie,
            );
            const session: Session = yield* sessions.create({
              id,
              projectId,
              worktreeId,
              harness: input.harness,
              label: input.label,
              worktree: id,
              branch: `mend/${id}`,
              baseSha: Sha.make("abc"),
              baseRef: "main",
              contextSnapshotId: null,
              ownerUserId: actor.userId,
              origin: input.origin,
              autoLand: input.autoLand ?? null,
            });
            started.push({
              actorUserId: actor.userId,
              projectId,
              input,
              sessionId: id,
              launch: null,
            });
            return session;
          }),
        launchAs: (_userId, session, launch, answer) =>
          Effect.gen(function* () {
            slots.push(answer?.slot ?? "now");
            deviceIds.push(answer?.deviceId ?? null);
            const at = started.findIndex((entry) => entry.sessionId === session.id);
            const entry = started[at];
            if (entry !== undefined) started[at] = { ...entry, launch };
            yield* Deferred.succeed(launched, session.id);
            return session;
          }),
        startAs: () => Effect.die("not used"),
      };
    }),
  );
  const processLayer = QueuedSessions.layer.pipe(
    Layer.provideMerge(Adoptions.layer.pipe(Layer.provide(EventPublisher.layer))),
    Layer.provide(sessionStart),
    Layer.provide(ProjectAccess.layer),
  );
  // Its own scope and memo map: the process builds its own services and pool, as a second server
  // would, and ends when the test closes it.
  const scope = yield* Scope.make();
  const memoMap = yield* Layer.makeMemoMap;
  const services = processLayer.pipe(Layer.provideMerge(repos));
  const context = yield* Layer.buildWithMemoMap(services, memoMap, scope);
  const api: ProcessApi = {
    run: (effect) => effect.pipe(Effect.provideContext(context)),
    close: () => Scope.close(scope, Exit.void),
  };
  return { api, started, slots, deviceIds, launched };
});
/** One API process's services, and the end of the process. */
interface ProcessApi {
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, QueuedSessions | Adoptions | Layer.Success<typeof repos>>,
  ) => Effect.Effect<A, E>;
  readonly close: () => Effect.Effect<void>;
}
interface Process {
  readonly api: ProcessApi;
  readonly started: ReadonlyArray<Started>;
  readonly slots: ReadonlyArray<string>;
  readonly deviceIds: ReadonlyArray<string | null>;
  readonly launched: Deferred.Deferred<SessionId>;
}

const onDatabase = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof repos>>) =>
  effect.pipe(Effect.orDie);

/** The project row an adoption writes once its clone is done. */
const recordProject = (id: ProjectId, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id,
        visibility, created_by_user_id)
      VALUES (${id}, ${name}, ${`/store/${id}`}, 'main', ${ORG}, 'private', 'ada')`.pipe(
      Effect.orDie,
    );
    return yield* (yield* ProjectsRepo).byId(id).pipe(Effect.orDie);
  });

/**
 * Ada's adoption of `name`, cloning until `finish` completes: true writes the project, false
 * fails the clone with Mend's sentence.
 */
const startAdoption = (process: Process, name: string) =>
  process.api.run(
    Effect.gen(function* () {
      const finish = yield* Deferred.make<boolean>();
      const id = crypto.randomUUID();
      const projectId = ProjectId.make(`p-${id}`);
      yield* (yield* Adoptions)
        .run(
          {
            id,
            ownerUserId: "ada",
            name,
            source: `https://github.com/northwind/${name}`,
            projectId,
          },
          () =>
            Effect.gen(function* () {
              if (!(yield* Deferred.await(finish)))
                return yield* Effect.fail("Mend could not reach github.com.");
              return yield* recordProject(projectId, name);
            }),
          (failure) => ({ failure, gitSaid: null }),
        )
        .pipe(Effect.ignore, Effect.forkDetach);
      // Running once the server reads it, as the client that started it would.
      yield* (yield* Adoptions)
        .read("ada", id)
        .pipe(Effect.repeat({ until: (progress) => progress !== null }));
      return {
        id,
        projectId,
        end: (cloned: boolean) => process.api.run(Deferred.succeed(finish, cloned)),
      };
    }),
  );

const request = (adoptionId: string, id = QueuedSessionId.make(crypto.randomUUID())) =>
  new QueueSessionRequest({
    id,
    adoptionId,
    session: new NewWorkbenchSession({
      harness: "claude",
      label: null,
      name: "lazy-order-history",
      base: null,
      autoLand: true,
    }),
    launch: new LaunchRequest({
      mode: "protocol",
      prompt: "Load the first 20 orders and fetch more as the list scrolls.",
      model: "opus",
      effort: "high",
    }),
  });

const call = <A, E>(
  process: Process,
  effect: (service: QueuedSessions["Service"]) => Effect.Effect<A, E>,
) => process.api.run(Effect.flatMap(QueuedSessions, effect));

const failureOf = <A, E>(
  process: Process,
  effect: (service: QueuedSessions["Service"]) => Effect.Effect<A, E>,
) => process.api.run(Effect.flip(Effect.flatMap(QueuedSessions, effect)));

/** Read until the session reaches `state`; the clone's end is handled on a fiber of its own. */
const readUntil = (process: Process, id: QueuedSessionId, state: string) =>
  call(process, (queued) =>
    queued.read(ADA, id).pipe(
      Effect.repeat({
        until: (view) => view.state === state,
        schedule: Schedule.spaced(Duration.millis(10)),
        times: 500,
      }),
    ),
  );

describe.skipIf(postgres.skip)("sessions started while their project clones, in Postgres", () => {
  beforeAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
      }).pipe(Effect.provide(adminLayer), Effect.scoped),
    );
  });
  const seedWorld = Effect.fn(function* () {
    yield* onDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
          a.localeCompare(b),
        ))
          yield* migration;
        for (const user of ["ada", "bob"])
          yield* sql`INSERT INTO "user" (id, name, email, "createdAt")
            VALUES (${user}, ${user}, ${`${user}@example.invalid`}, now())`;
        yield* sql`INSERT INTO organizations (id, name) VALUES (${ORG}, 'Northwind')`;
        yield* sql`INSERT INTO organization_members (organization_id, user_id, role)
          VALUES (${ORG}, 'ada', 'member'), (${ORG}, 'bob', 'member')`;
      }),
    );
  });

  afterAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
        );
      }).pipe(Effect.provide(adminLayer), Effect.scoped),
    );
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(repos));
  // Real PostgreSQL on the live clock; each test starts its own API processes over it.
  layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
    it.effect("starts the session once, as the person asked for it, when the clone finishes", () =>
      Effect.gen(function* () {
        const process = yield* makeProcess();
        const adoption = yield* startAdoption(process, "mobile-app");
        const asked = request(adoption.id);

        const waiting = yield* call(process, (queued) => queued.queue(ADA, asked, "dev-laptop-1"));
        expect(waiting).toMatchObject({
          state: "waiting",
          projectName: "mobile-app",
          clone: { state: "running" },
          sessionId: null,
        });
        // Sent twice (a retry after a dropped answer), it is still one session.
        yield* call(process, (queued) => queued.queue(ADA, asked));
        // Only Ada reads it.
        expect(yield* failureOf(process, (queued) => queued.read(BOB, asked.id))).toBeInstanceOf(
          NotFound,
        );
        expect(process.started).toEqual([]);

        yield* adoption.end(true);
        const sessionId = yield* process.api.run(Deferred.await(process.launched));
        expect(yield* readUntil(process, asked.id, "started")).toMatchObject({
          state: "started",
          sessionId,
          clone: null,
        });
        expect(process.started).toEqual([
          {
            actorUserId: "ada",
            projectId: adoption.projectId,
            input: {
              harness: "claude",
              label: null,
              name: "lazy-order-history",
              base: null,
              origin: "mend",
              autoLand: true,
            },
            sessionId,
            launch: asked.launch,
          },
        ]);
        // Started with the sessions queued on the same clone: past the account's launches in flight,
        // its launch waits for a slot rather than fail, and preserves the originating deviceId.
        expect(process.slots).toEqual(["when-free"]);
        expect(process.deviceIds).toEqual(["dev-laptop-1"]);
        // Started, it is a session: not in the list of ones still to start, and not to cancel.
        expect(yield* call(process, (queued) => queued.list(ADA))).toEqual([]);
        expect(yield* failureOf(process, (queued) => queued.cancel(ADA, asked.id))).toMatchObject({
          _tag: "QueuedSessionMovedOn",
          state: "started",
        });
        yield* process.api.close();
      }),
    );

    it.effect("says why when the clone fails, and starts once the project is cloned", () =>
      Effect.gen(function* () {
        const process = yield* makeProcess();
        const adoption = yield* startAdoption(process, "checkout-api");
        const asked = request(adoption.id);
        yield* call(process, (queued) => queued.queue(ADA, asked));

        yield* adoption.end(false);
        expect(yield* readUntil(process, asked.id, "failed")).toMatchObject({
          failure: { step: "clone", message: "Mend could not reach github.com." },
        });
        expect(yield* call(process, (queued) => queued.list(ADA))).toMatchObject([
          { id: asked.id, state: "failed" },
        ]);
        expect(process.started).toEqual([]);

        // The clone again, which works: the session waits on it, and starts when it finishes.
        const retry = yield* startAdoption(process, "checkout-api");
        expect(
          yield* call(process, (queued) => queued.start(ADA, asked.id, { adoptionId: retry.id })),
        ).toMatchObject({ state: "waiting", clone: { state: "running" }, failure: null });
        yield* retry.end(true);
        const sessionId = yield* process.api.run(Deferred.await(process.launched));
        expect(yield* readUntil(process, asked.id, "started")).toMatchObject({ sessionId });
        expect(process.started).toMatchObject([
          { projectId: retry.projectId, launch: { prompt: asked.launch.prompt } },
        ]);
        yield* process.api.close();
      }),
    );

    it.effect(
      "starts a failed one in a project that is cloned now, and says why a start failed",
      () =>
        Effect.gen(function* () {
          const refusing = yield* makeProcess({ refuseCreate: true });
          const adoption = yield* startAdoption(refusing, "infra");
          const asked = request(adoption.id);
          yield* call(refusing, (queued) => queued.queue(ADA, asked));
          yield* adoption.end(true);
          expect(yield* readUntil(refusing, asked.id, "failed")).toMatchObject({
            failure: { step: "start", message: "The project infra is not there any more." },
          });
          yield* refusing.api.close();

          const process = yield* makeProcess();
          // Bob may not start Ada's, nor Ada in a project she cannot see.
          expect(
            yield* failureOf(process, (queued) =>
              queued.start(BOB, asked.id, { projectId: adoption.projectId }),
            ),
          ).toBeInstanceOf(NotFound);
          expect(
            yield* failureOf(process, (queued) =>
              queued.start(ADA, asked.id, { projectId: ProjectId.make("p-elsewhere") }),
            ),
          ).toBeInstanceOf(NotFound);
          yield* call(process, (queued) =>
            queued.start(ADA, asked.id, { projectId: adoption.projectId }),
          );
          const sessionId = yield* process.api.run(Deferred.await(process.launched));
          expect(yield* readUntil(process, asked.id, "started")).toMatchObject({ sessionId });
          expect(process.started).toHaveLength(1);
          yield* process.api.close();
        }),
    );

    it.effect("leaves nothing behind when the person cancels while it waits", () =>
      Effect.gen(function* () {
        const process = yield* makeProcess();
        const adoption = yield* startAdoption(process, "web");
        const asked = request(adoption.id);
        yield* call(process, (queued) => queued.queue(ADA, asked));
        expect(yield* failureOf(process, (queued) => queued.cancel(BOB, asked.id))).toBeInstanceOf(
          NotFound,
        );
        yield* call(process, (queued) => queued.cancel(ADA, asked.id));
        expect(yield* failureOf(process, (queued) => queued.read(ADA, asked.id))).toBeInstanceOf(
          NotFound,
        );

        // The clone finishing afterwards starts nothing.
        yield* adoption.end(true);
        yield* process.api.run(
          Effect.flatMap(Adoptions, (adoptions) => adoptions.watch("ada", adoption.id)).pipe(
            Effect.flatMap((watched) => watched?.ended ?? Effect.void),
          ),
        );
        yield* process.api.run(Effect.sleep(Duration.millis(50)));
        expect(process.started).toEqual([]);
        expect(
          yield* onDatabase(Effect.flatMap(QueuedSessionsRepo, (repo) => repo.byId(asked.id))),
        ).toBeNull();
        yield* process.api.close();
      }),
    );

    it.effect(
      "tells only its owner each time a queued start is queued or cancelled, and nothing for a refusal",
      () =>
        Effect.gen(function* () {
          const process = yield* makeProcess();
          const adoption = yield* startAdoption(process, "billing");
          const asked = request(adoption.id);
          const heard = yield* Effect.gen(function* () {
            const notices = yield* (yield* PgClient.PgClient).listen(MEND_EVENTS_CHANNEL);
            // The next queued-session pointer; the clone's own `adoption` pointers pass by.
            const next = Queue.take(notices).pipe(
              Effect.map((notice) =>
                Schema.decodeUnknownSync(Schema.fromJsonString(MendPointer))(notice.payload),
              ),
              Effect.repeat({ until: (pointer) => pointer.type === "queued-session" }),
              Effect.timeoutOption("1 second"),
              Effect.map(Option.getOrNull),
            );
            yield* call(process, (queued) => queued.queue(ADA, asked));
            const onQueued = yield* next;
            yield* failureOf(process, (queued) => queued.cancel(BOB, asked.id));
            const onRefused = yield* next;
            yield* call(process, (queued) => queued.cancel(ADA, asked.id));
            return { onQueued, onRefused, onCancelled: yield* next };
          }).pipe(Effect.scoped);
          const moved = { type: "queued-session", queuedSessionId: asked.id, userId: "ada" };
          expect(heard).toEqual({ onQueued: moved, onRefused: null, onCancelled: moved });
          yield* adoption.end(false);
          yield* process.api.close();
        }),
    );

    it.effect("refuses an adoption that is not the caller's", () =>
      Effect.gen(function* () {
        const process = yield* makeProcess();
        const adoption = yield* startAdoption(process, "billing");
        expect(
          yield* failureOf(process, (queued) => queued.queue(BOB, request(adoption.id))),
        ).toBeInstanceOf(NotFound);
        expect(
          yield* failureOf(process, (queued) => queued.queue(ADA, request(crypto.randomUUID()))),
        ).toBeInstanceOf(NotFound);
        yield* adoption.end(false);
        yield* process.api.close();
      }),
    );

    it.effect(
      "after a restart, starts once what was cloned and says what the restart stopped",
      () =>
        Effect.gen(function* () {
          // What a server left behind when it stopped: its clones went with it.
          const before = yield* makeProcess();
          const finished = yield* startAdoption(before, "finished-before-restart");
          const cut = yield* startAdoption(before, "cut-by-restart");
          const cloned = request(finished.id);
          const lost = request(cut.id);
          yield* call(before, (queued) => queued.queue(ADA, cloned));
          yield* call(before, (queued) => queued.queue(ADA, lost));
          yield* before.api.close();
          const starting = QueuedSessionId.make(crypto.randomUUID());
          const old = QueuedSessionId.make(crypto.randomUUID());
          yield* onDatabase(
            Effect.gen(function* () {
              // The clone that finished wrote its project just before the restart.
              yield* recordProject(finished.projectId, "finished-before-restart");
              const repo = yield* QueuedSessionsRepo;
              for (const id of [starting, old])
                yield* repo.insert({
                  id,
                  ownerUserId: "ada",
                  organizationId: ORG,
                  adoptionId: crypto.randomUUID(),
                  projectName: "finished-before-restart",
                  projectId: finished.projectId,
                  request: (yield* repo.byId(cloned.id))?.request ?? null,
                });
              yield* repo.change(starting, ["waiting"], {
                _tag: "Starting",
                projectId: finished.projectId,
              });
              const sql = yield* SqlClient.SqlClient;
              const sessionId = SessionId.make(crypto.randomUUID());
              yield* sql`INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${`wt-${sessionId}`}, ${finished.projectId}, 'old', 'old', 'mend/old', 'abc')`;
              yield* sql`INSERT INTO agent_sessions (id, project_id, worktree_id, owner_user_id, harness,
            worktree, branch, base_sha, status)
          VALUES (${sessionId}, ${finished.projectId}, ${`wt-${sessionId}`}, 'ada', 'claude', 'old',
            'mend/old', 'abc', 'completed')`;
              yield* repo.change(old, ["waiting"], { _tag: "Started", sessionId });
              yield* sql`UPDATE queued_sessions SET updated_at = now() - interval '8 days'
          WHERE id = ${old}`;
              yield* sql`UPDATE queued_sessions SET updated_at = updated_at - interval '1 minute'
          WHERE id <> ${old}`;
            }),
          );

          const after = yield* makeProcess();
          const sessionId = yield* after.api.run(Deferred.await(after.launched));
          expect(yield* readUntil(after, cloned.id, "started")).toMatchObject({ sessionId });
          expect(after.started).toMatchObject([{ projectId: finished.projectId }]);
          expect(yield* call(after, (queued) => queued.read(ADA, lost.id))).toMatchObject({
            state: "failed",
            failure: { step: "clone", message: CLONE_STOPPED_BY_RESTART },
          });
          expect(yield* call(after, (queued) => queued.read(ADA, starting))).toMatchObject({
            state: "failed",
            failure: { step: "start", message: START_STOPPED_BY_RESTART },
          });
          expect(yield* failureOf(after, (queued) => queued.read(ADA, old))).toBeInstanceOf(
            NotFound,
          );
          yield* after.api.close();

          // Another restart starts nothing again.
          const again = yield* makeProcess();
          yield* again.api.run(Effect.sleep(Duration.millis(50)));
          expect(again.started).toEqual([]);
          yield* again.api.close();
        }),
    );
  });
});
