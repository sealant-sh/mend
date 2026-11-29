import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { SessionId } from "@mend/domain";
import { DeploymentConfigColocated, StoreConfig } from "@mend/store";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Context, Deferred, Effect, Exit, Layer, Logger, Scope } from "effect";

import { SessionChannelRegistryLive } from "../src/session-channel.ts";
import {
  SessionSocketHost,
  SessionSocketHostLive,
  type SessionSocketApi,
} from "../src/session-socket.ts";

/**
 * A request on a workspace's socket runs in the runtime its listener's layer was built with: the
 * services, logger and tracer the app installed, in fibers the layer's scope owns. Before, each
 * route ran in an empty runtime of its own (`Effect.runPromise`), so its logs and spans never
 * reached the app's, and nothing stopped it when Mend shut down.
 */

/** A value only the listener's own context carries; a bare runtime reads the default. */
const Installed = Context.Reference<string>(
  "@mend/sessions/test/session-channel-runtime/Installed",
  {
    defaultValue: () => "an empty runtime",
  },
);

const SESSION = SessionId.make("sess-runtime-1");

const unused = () => Effect.die("not in this test");

const apiWith = (overrides: Partial<SessionSocketApi>): SessionSocketApi => ({
  recipes: unused,
  listServices: unused,
  runServiceRecipe: unused,
  runService: unused,
  addService: unused,
  stopService: unused,
  restartService: unused,
  stopSession: unused,
  land: unused,
  agentHook: unused,
  mcpCaller: unused,
  keepMcpSignIns: unused,
  resourceSession: unused,
  listRepositories: unused,
  addableProjects: unused,
  addRepository: unused,
  gitTransport: unused,
  gitTransportDone: () => Effect.void,
  ...overrides,
});

const get = (socketPath: string, route: string): Promise<{ status: number; json: unknown }> =>
  new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath, method: "GET", path: route, agent: false },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += String(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
      },
    );
    request.on("error", reject);
    request.end();
  });

/** The socket host over a temporary store, built with `Installed` and a logger that keeps lines. */
const hostLayer = (root: string, lines: Array<string>) =>
  SessionSocketHostLive.pipe(
    Layer.provide(StoreConfig.layerFor(path.join(root, "store"))),
    Layer.provide(DeploymentConfigColocated),
    Layer.provide(SessionChannelRegistryLive),
    Layer.provide(Layer.succeed(Installed, "the listener's layer")),
    Layer.provide(Logger.layer([Logger.make((entry) => lines.push(Logger.formatJson.log(entry)))])),
  );

const withRunDir = <A, E, R>(use: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const root = mkdtempSync(path.join(os.tmpdir(), "mend-channel-runtime-"));
      const previous = process.env["MEND_RUN_DIR"];
      process.env["MEND_RUN_DIR"] = path.join(root, "run");
      return { root, previous };
    }),
    ({ root }) => use(root),
    ({ root, previous }) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env["MEND_RUN_DIR"];
        else process.env["MEND_RUN_DIR"] = previous;
        rmSync(root, { recursive: true, force: true });
      }),
  );

describe("the session channel's runtime", () => {
  it.live("serves a request with the listener's services, logger and span", () =>
    withRunDir((root) => {
      const lines: Array<string> = [];
      return Effect.gen(function* () {
        const host = yield* SessionSocketHost;
        const api = apiWith({
          recipes: () =>
            Effect.gen(function* () {
              yield* Effect.logInfo("recipes asked");
              const span = yield* Effect.orDie(Effect.currentSpan);
              return { installed: yield* Installed, span: span.name };
            }),
        });
        const dir = yield* host.start(SESSION, api);
        const answer = yield* Effect.promise(() => get(path.join(dir, "mend.sock"), "/recipes"));
        expect(answer).toEqual({
          status: 200,
          json: { installed: "the listener's layer", span: "SessionChannel.request" },
        });
        expect(lines.some((line) => line.includes("recipes asked"))).toBe(true);
      }).pipe(Effect.provide(hostLayer(root, lines)));
    }),
  );

  it.live("interrupts a request still running when the listener shuts down", () =>
    withRunDir((root) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const api = apiWith({
          listServices: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        });
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(hostLayer(root, []), scope);
        const host = Context.get(context, SessionSocketHost);
        const dir = yield* host.start(SESSION, api);
        // The request never answers; only the shutdown ends what it started.
        void get(path.join(dir, "mend.sock"), "/services").catch(() => undefined);
        yield* Deferred.await(started);
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.await(interrupted).pipe(Effect.timeout("5 seconds"));
      }),
    ),
  );
});
