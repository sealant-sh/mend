import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import { postgresTestConfig } from "@mend/db/testing";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Redacted, Scope } from "effect";
import { SqlClient } from "effect/sql";

import { freePort } from "../test/support/free-port.ts";
import { MainLayer, type MendMode, MendModeConfig } from "./app-layer.ts";

/**
 * The composition root builds. Its type already says every dependency is provided
 * (`Layer.Layer<never, AppError>`, no requirements); this builds the very layer `main.ts` launches,
 * in each mode, over a scratch database and a scratch store, with the default capture store, and
 * then closes it, so every finalizer runs too. The modes share one instance, one after another,
 * as one process would: a process keeps one pool per database for its whole life.
 */

const postgres = postgresTestConfig();

const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl), maxConnections: 1 });
const admin = (statement: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
    Effect.provide(adminLayer),
    Effect.asVoid,
  );

/** A scratch database (the root migrates it), a store under a temporary home, the env naming them. */
const scratchInstance = Effect.acquireRelease(
  Effect.gen(function* () {
    const name = `mend_root_${process.pid}_${Date.now()}`;
    yield* admin(`CREATE DATABASE ${name}`);
    const url = new URL(postgres.adminUrl);
    url.pathname = `/${name}`;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-root-"));
    const channel = yield* Effect.promise(freePort);
    const env: Record<string, string> = {
      DATABASE_URL: url.toString(),
      MEND_HOME: home,
      MEND_STORE_ROOT: path.join(home, "store"),
      MEND_RUN_DIR: path.join(home, "run"),
      PORT: "0",
      BETTER_AUTH_SECRET: "the-root-build-test-secret-0123456789abcdef",
      // The capture store's executors reach Mend over the network channel.
      MEND_SESSION_ENDPOINT_LISTEN: `127.0.0.1:${channel}`,
      MEND_SESSION_ENDPOINT_URL: `http://127.0.0.1:${channel}`,
    };
    return { name, home, env };
  }),
  ({ name, home }) =>
    Effect.gen(function* () {
      fs.rmSync(home, { recursive: true, force: true });
      yield* admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).pipe(Effect.orDie);
    }),
);

/** This process's environment with `overrides` on top, as the root's `ConfigProvider` reads it. */
const environmentWith = (overrides: Record<string, string>) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        ...overrides,
      },
    }),
  );

/** Build `MainLayer` as MEND_MODE=`mode` launches it, then close it: why it did not, or null. */
const buildAndClose = (mode: MendMode, env: Record<string, string>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const built = yield* Layer.buildWithScope(
      MainLayer.pipe(Layer.provide(environmentWith({ ...env, MEND_MODE: mode }))),
      scope,
    ).pipe(Effect.exit);
    const closed = yield* Scope.close(scope, Exit.void).pipe(
      Effect.timeout("30 seconds"),
      Effect.exit,
    );
    if (Exit.isFailure(built)) return `${mode} did not build: ${Cause.pretty(built.cause)}`;
    if (Exit.isFailure(closed)) return `${mode} did not close: ${Cause.pretty(closed.cause)}`;
    return null;
  });

describe.skipIf(postgres.skip)("the composition root", () => {
  it.live(
    "builds and closes in every mode",
    () =>
      Effect.gen(function* () {
        const { env } = yield* scratchInstance;
        for (const mode of ["all", "api", "worker"] as const) {
          // The cause, when one does not build, says which layer refused and why.
          expect(yield* buildAndClose(mode, env)).toBeNull();
        }
      }),
    120_000,
  );
});

/** MEND_MODE as the root reads it from `env`, and how that read ended. */
const modeFrom = (env: Record<string, string>) =>
  MendModeConfig.parse(ConfigProvider.fromEnv({ env })).pipe(Effect.exit);

describe("MEND_MODE", () => {
  it.effect("is `all` when unset, and `web` reads as `api`", () =>
    Effect.gen(function* () {
      expect(yield* MendModeConfig.parse(ConfigProvider.fromEnv({ env: {} }))).toBe("all");
      expect(
        yield* MendModeConfig.parse(ConfigProvider.fromEnv({ env: { MEND_MODE: "web" } })),
      ).toBe("api");
    }),
  );

  it.effect("that names no mode stops the server before it builds anything", () =>
    Effect.gen(function* () {
      const read = yield* modeFrom({ MEND_MODE: "workr" });
      expect(Exit.isFailure(read)).toBe(true);
      const scope = yield* Scope.make();
      const built = yield* Layer.buildWithScope(
        MainLayer.pipe(
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { MEND_MODE: "workr" } })),
          ),
        ),
        scope,
      ).pipe(Effect.exit);
      yield* Scope.close(scope, Exit.void);
      expect(Exit.isFailure(built)).toBe(true);
      if (Exit.isFailure(built)) {
        const error = Cause.findErrorOption(built.cause);
        expect(error._tag === "Some" && error.value instanceof Config.ConfigError).toBe(true);
        expect(Cause.pretty(built.cause)).toContain("MEND_MODE");
      }
    }),
  );
});
