import { PgClient } from "@effect/sql-pg";
import {
  BudgetExceeded,
  LaunchRequest,
  NewWorkbenchSession,
  NotFound,
  StartSessionRequest,
} from "@mend/api-contracts";
import { SessionsRepo, SessionReposLayer, migrations, MendDB, SessionStartsRepo } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { OrganizationId, ProjectId, SessionId, Sha, WorktreeId } from "@mend/domain";
import type { Session } from "@mend/domain/workbench";
import { LaunchActions } from "@mend/sessions";
import { layer } from "@mend/test-ci/effect-vitest";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Scope,
  String as Str,
} from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { SessionStart } from "./session-start.ts";
import { SessionStarts } from "./session-starts.ts";

const postgres = postgresTestConfig();
const database = `mend_session_starts_${process.pid}_${Date.now()}`;
const scratchUrl = new URL(postgres.adminUrl);
scratchUrl.pathname = `/${database}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const pg = PgClient.layer({
  url: Redacted.make(scratchUrl.toString()),
  transformResultNames: Str.snakeToCamel,
});
const repos = Layer.mergeAll(SessionStartsRepo.layer, SessionReposLayer).pipe(
  Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(pg))),
);

const ORG = OrganizationId.make("org-northwind");
const PROJECT = ProjectId.make("p-northwind");
const ADA = { userId: "ada", credential: null };
const BOB = { userId: "bob", credential: null };

/** What the fake `SessionStart` was asked to do, in order. */
type Asked =
  | { readonly _tag: "made"; readonly sessionId: SessionId }
  | { readonly _tag: "launched"; readonly sessionId: SessionId; readonly prompt: string }
  | { readonly _tag: "settled"; readonly sessionId: SessionId; readonly message: string };

/**
 * One API process: `SessionStarts` over a `SessionStart` that writes the session row the engine
 * would and records each launch, and an engine whose `detach` forks past the caller.
 */
const makeProcess = Effect.fn(function* (
  options: {
    /** Making waits for this before it writes the session: a slow provision. */
    readonly madeAfter?: Deferred.Deferred<void>;
    readonly refuseMake?: boolean;
    readonly refuseLaunch?: boolean;
  } = {},
) {
  const asked: Asked[] = [];
  /** The span each launch ran in: its name, its trace, and the span it was parented on. */
  const launchSpans: Array<{ name: string; traceId: string; parent: string | null }> = [];
  const sessionStart = Layer.effect(
    SessionStart,
    Effect.gen(function* () {
      const sessions = yield* SessionsRepo;
      const sql = yield* SqlClient.SqlClient;
      return {
        createAs: (actor, projectId, input) =>
          Effect.gen(function* () {
            if (options.madeAfter !== undefined) yield* Deferred.await(options.madeAfter);
            if (options.refuseMake === true) return yield* new NotFound({ id: projectId });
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
            asked.push({ _tag: "made", sessionId: id });
            return session;
          }),
        createInWorktreeAs: () => Effect.die("these starts make new worktrees"),
        launchAs: (_userId, session, launch, answer) =>
          Effect.gen(function* () {
            if (options.refuseLaunch === true)
              return yield* new BudgetExceeded({
                budget: "accountLaunchesInFlight",
                limit: 1,
                retryAfterSeconds: null,
                message: "Too many sessions are starting at once.",
              });
            yield* answer?.onAdmitted ?? Effect.void;
            const span = yield* Effect.currentSpan.pipe(Effect.orDie);
            launchSpans.push({
              name: span.name,
              traceId: span.traceId,
              parent: Option.getOrNull(Option.map(span.parent, (parent) => parent.spanId)),
            });
            asked.push({ _tag: "launched", sessionId: session.id, prompt: launch.prompt ?? "" });
            return session;
          }),
        settleUnlaunched: (session, message) =>
          Effect.sync(() => {
            asked.push({ _tag: "settled", sessionId: session.id, message });
          }),
        startAs: () => Effect.die("not used"),
      };
    }),
  );
  const engine = Layer.mergeAll(
    Layer.mock(LaunchActions, {
      detach: (effect) => Effect.forkDetach(effect),
      launchUnderWay: () => false,
    }),
  );
  const processLayer = SessionStarts.layer.pipe(Layer.provide(sessionStart), Layer.provide(engine));
  // Its own scope and memo map: the process builds its own services and pool, as a second server
  // would, and ends when the test closes it.
  const scope = yield* Scope.make();
  const memoMap = yield* Layer.makeMemoMap;
  const services = processLayer.pipe(Layer.provideMerge(repos));
  const context = yield* Layer.buildWithMemoMap(services, memoMap, scope);
  const api = {
    run: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) =>
      effect.pipe(Effect.provideContext(context)),
    /** A request on its own fiber, as the server runs one: it outlives the caller's. */
    fork: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) =>
      Effect.forkDetach(effect.pipe(Effect.provideContext(context))),
    close: () => Scope.close(scope, Exit.void),
  };
  return { api, asked, launchSpans };
});

const onDatabase = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof repos>>) =>
  effect.pipe(Effect.orDie);

const startRequest = (key: string, prompt = "Fix the flaky test") =>
  new StartSessionRequest({
    key,
    target: {
      _tag: "Project",
      projectId: PROJECT,
      session: new NewWorkbenchSession({
        harness: "codex",
        mode: "protocol",
        label: null,
        name: null,
        base: null,
        autoLand: null,
      }),
    },
    launch: new LaunchRequest({ mode: "protocol", prompt }),
  });

/** Run `use` with the process's `SessionStarts`. */
const withStarts = <A, E>(use: (starts: SessionStarts["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* SessionStarts);
  });

/** Waits until `check` holds, a few seconds at most. */
const eventually = async (check: () => boolean) => {
  for (let tries = 0; tries < 100 && !check(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(check()).toBe(true);
};

describe("SessionStarts (SLNT-1239)", () => {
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
        yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id,
            visibility, created_by_user_id)
          VALUES (${PROJECT}, 'northwind', '/store/northwind', 'main', ${ORG}, 'private', 'ada')`;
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
  // Real PostgreSQL on the live clock; each test starts its own API process over it.
  layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
    it.effect("makes the session and launches it on the first message in one request", () =>
      Effect.gen(function* () {
        const { api, asked } = yield* makeProcess();
        const key = crypto.randomUUID();
        const session = yield* api.run(
          withStarts((starts) => starts.start(ADA, startRequest(key), null)),
        );
        expect(asked).toEqual([
          { _tag: "made", sessionId: session.id },
          { _tag: "launched", sessionId: session.id, prompt: "Fix the flaky test" },
        ]);
        const read = yield* api.run(withStarts((starts) => starts.read(ADA, key)));
        expect(read).toMatchObject({ key, state: "made", sessionId: session.id, failure: null });
        yield* api.close();
      }),
    );

    it.effect(
      "makes and launches the session though the request that asked goes away (a closed tab)",
      () =>
        Effect.gen(function* () {
          const madeAfter = yield* Deferred.make<void>();
          const { api, asked } = yield* makeProcess({ madeAfter });
          const key = crypto.randomUUID();
          const request = yield* api.fork(
            withStarts((starts) => starts.start(ADA, startRequest(key), null)),
          );
          // Mend has the start and is still making the session when the client goes away.
          let state = "unknown";
          for (let tries = 0; tries < 100 && state !== "making"; tries += 1) {
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
            state = (yield* api.run(withStarts((starts) => starts.read(ADA, key)))).state;
          }
          expect(state).toBe("making");
          yield* api.run(Fiber.interrupt(request));
          yield* Deferred.succeed(madeAfter, undefined);
          yield* Effect.promise(() =>
            eventually(() => asked.some((each) => each._tag === "launched")),
          );
          const made = asked.find((each) => each._tag === "made");
          expect(asked).toEqual([
            { _tag: "made", sessionId: made?.sessionId },
            { _tag: "launched", sessionId: made?.sessionId, prompt: "Fix the flaky test" },
          ]);
          // A page reloaded meanwhile finds it by its key.
          const read = yield* api.run(withStarts((starts) => starts.read(ADA, key)));
          expect(read).toMatchObject({ state: "made", sessionId: made?.sessionId });
          yield* api.close();
        }),
    );

    it.effect("launches in one span parented on the request, which joins the request's trace", () =>
      Effect.gen(function* () {
        const { api, launchSpans } = yield* makeProcess();
        const request = yield* api.run(
          Effect.gen(function* () {
            const span = yield* Effect.makeSpan("request");
            yield* withStarts((starts) =>
              starts.start(ADA, startRequest(crypto.randomUUID()), null),
            ).pipe(Effect.withParentSpan(span));
            return span;
          }),
        );
        yield* Effect.promise(() => eventually(() => launchSpans.length === 1));
        expect(launchSpans[0]?.name).toBe("mend.session.start");
        expect(launchSpans[0]?.traceId).toBe(request.traceId);
        yield* api.close();
      }),
    );

    it.effect("starts no second session for the same key", () =>
      Effect.gen(function* () {
        const { api, asked } = yield* makeProcess();
        const key = crypto.randomUUID();
        const start = withStarts((starts) => starts.start(ADA, startRequest(key), null));
        const first = yield* api.run(start);
        const again = yield* api.run(start);
        expect(again.id).toBe(first.id);
        expect(asked.filter((each) => each._tag === "made")).toHaveLength(1);
        yield* api.close();
      }),
    );

    it.effect("keeps why it made no session, for a page that reads the key", () =>
      Effect.gen(function* () {
        const { api, asked } = yield* makeProcess({ refuseMake: true });
        const key = crypto.randomUUID();
        const refused = yield* api.run(
          withStarts((starts) => starts.start(ADA, startRequest(key), null)).pipe(Effect.flip),
        );
        expect(refused._tag).toBe("NotFound");
        expect(asked).toEqual([]);
        const read = yield* api.run(withStarts((starts) => starts.read(ADA, key)));
        expect(read).toMatchObject({
          state: "failed",
          sessionId: null,
          failure: "The project isn't there any more.",
        });
        yield* api.close();
      }),
    );

    it.effect("ends a session whose launch was refused, so it never reads Starting for good", () =>
      Effect.gen(function* () {
        const { api, asked } = yield* makeProcess({ refuseLaunch: true });
        const session = yield* api.run(
          withStarts((starts) => starts.start(ADA, startRequest(crypto.randomUUID()), null)),
        );
        expect(asked).toEqual([
          { _tag: "made", sessionId: session.id },
          {
            _tag: "settled",
            sessionId: session.id,
            message: "Too many sessions are starting at once.",
          },
        ]);
        yield* api.close();
      }),
    );

    it.effect("is one person's: another reads nothing by the same key", () =>
      Effect.gen(function* () {
        const { api } = yield* makeProcess();
        const key = crypto.randomUUID();
        yield* api.run(withStarts((starts) => starts.start(ADA, startRequest(key), null)));
        const read = yield* api.run(withStarts((starts) => starts.read(BOB, key)));
        expect(read).toMatchObject({ state: "unknown", sessionId: null, failure: null });
        yield* api.close();
      }),
    );
  });
});
