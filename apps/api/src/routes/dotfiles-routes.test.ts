import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { dotfilesGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import {
  type GitAccessMode,
  InstanceRolesRepo,
  ProjectsRepo,
  UserDotfilesRepo,
  UserGitAccessRepo,
} from "@mend/db";
import type { DotfilesRepository } from "@mend/domain";
import {
  DotfilesCloner,
  DotfilesClonerLive,
  type SessionEngineServices,
  LaunchActions,
  SessionCreateActions,
  ConversationActions,
  ChangeActions,
  TerminalActions,
  ServiceActions,
  MaintenanceActions,
} from "@mend/sessions";
import {
  AgentBridge,
  DotfilesStore,
  MendKeys,
  NO_SIGNER_MESSAGE,
  SourcePolicy,
  makeSourcePolicy,
} from "@mend/store";
import {
  type Config,
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { afterAll, describe, expect, it } from "vitest";

import { ProjectAccess } from "../access.ts";
import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { RemovalFenceLive } from "../removal-refusal.ts";
import { AuthMiddlewareLive } from "./api-live.ts";
import { DotfilesGroupLive } from "./workbench.ts";

/**
 * Saving a dotfiles repository tries it first, through the launch's own clone and pack: a
 * repository every launch would leave out is refused with the reason, and nothing is saved.
 */

const AUTHORIZATION = "Bearer dotfiles-routes-test";
const DotfilesApi = HttpApi.make("mend").add(dotfilesGroup).prefix("/api");

const scratch: Array<string> = [];
const daemons: ChildProcess[] = [];
const tmp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(async () => {
  for (const daemon of daemons) {
    if (daemon.exitCode !== null || daemon.signalCode !== null) continue;
    await new Promise<void>((resolve) => {
      daemon.once("close", resolve);
      daemon.kill("SIGKILL");
    });
  }
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

/** A committed repo served by an owned loopback Git daemon, checked by the real operator policy. */
const originWith = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const origin = tmp("mend-dotfiles-route-origin-");
  execFileSync("git", ["init", "--initial-branch", "trunk"], { cwd: origin });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(origin, name)), { recursive: true });
    fs.writeFileSync(path.join(origin, name), content);
  }
  execFileSync("git", ["add", "."], { cwd: origin });
  execFileSync("git", ["commit", "-m", "init"], {
    cwd: origin,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  const reserved = net.createServer();
  await new Promise<void>((resolve) => reserved.listen(0, "127.0.0.1", resolve));
  const address = reserved.address();
  if (address === null || typeof address === "string") throw new Error("No fixture port.");
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    reserved.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  const daemon = spawn(
    "git",
    [
      "daemon",
      "--reuseaddr",
      "--export-all",
      `--base-path=${path.dirname(origin)}`,
      "--listen=127.0.0.1",
      `--port=${port}`,
    ],
    { stdio: "ignore" },
  );
  daemons.push(daemon);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const listening = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (listening) return `git://127.0.0.1:${port}/${path.basename(origin)}`;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Owned Git fixture did not listen.");
};

const authLayer: Layer.Layer<Auth> = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: () => Effect.die("unused"),
  getSession: (headers) =>
    Effect.succeed(
      headers.get("authorization") === AUTHORIZATION
        ? Option.some({
            user: { id: "user-dotfiles", email: "dots@example.invalid", name: "Dots" },
            expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          })
        : Option.none(),
    ),
});

type DotfilesRouteServices =
  | Budgets
  | DotfilesCloner
  | UserDotfilesRepo
  | DotfilesStore
  | SourcePolicy
  | ProjectAccess
  | ProjectsRepo
  | SessionEngineServices;

/** Whose git access the probe's clone uses: an operator of a single-tenant install by default. */
interface ClonerWorld {
  readonly tenancy: "single" | "multi";
  readonly ownerIsOperator: boolean;
  readonly gitAccess: GitAccessMode | null;
  /** Every account whose git access the cloner read. */
  readonly asked?: Array<string>;
}

const HOST_OPERATOR: ClonerWorld = { tenancy: "single", ownerIsOperator: true, gitAccess: null };

const clonerLayer = (world: ClonerWorld): Layer.Layer<DotfilesCloner, Config.ConfigError> =>
  DotfilesClonerLive.pipe(
    // The tenancy is `MEND_TENANCY`, as the server reads it.
    Layer.provide(
      ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ MEND_TENANCY: world.tenancy }), {
        asPrimary: true,
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(MendKeys, {
          ensure: () => Effect.die("no key in these worlds"),
        }),
        Layer.mock(AgentBridge, {
          status: () => Effect.succeed({ connected: false, clientName: null, since: null }),
          socketPath: () => "/unused/agent.sock",
        }),
        Layer.mock(UserGitAccessRepo, {
          mode: (userId) =>
            Effect.sync(() => {
              world.asked?.push(userId);
              return world.gitAccess;
            }),
        }),
        Layer.mock(InstanceRolesRepo, {
          isOperator: () => Effect.succeed(world.ownerIsOperator),
        }),
      ),
    ),
  );

/** PUT /api/dotfiles/repository; `saved` is every repository the handler wrote. */
const putRepository = async (
  repository: Partial<DotfilesRepository> & { readonly url: string },
  budgets: Budgets["Service"] = makeBudgets(DEFAULT_BUDGET_LIMITS),
  cloner: ClonerWorld = HOST_OPERATOR,
): Promise<{
  readonly status: number;
  readonly body: unknown;
  readonly saved: ReadonlyArray<DotfilesRepository | null>;
}> => {
  const saved: Array<DotfilesRepository | null> = [];
  const dependencies = Layer.mergeAll(
    Layer.succeed(Budgets, budgets),
    clonerLayer(cloner),
    Layer.succeed(UserDotfilesRepo, {
      repository: () => Effect.succeed(saved.at(-1) ?? null),
      setRepository: (_userId, value) =>
        Effect.sync(() => {
          saved.push(value);
          return value;
        }),
      startAgentsAfterInstall: () => Effect.succeed(false),
      setStartAgentsAfterInstall: (_userId, value) => Effect.succeed(value),
    }),
    Layer.mock(DotfilesStore, { current: () => Effect.succeed(null) }),
    // Owned daemon remotes use the actual policy; the fixture owner holds the operator role.
    Layer.succeed(
      SourcePolicy,
      makeSourcePolicy({
        profile: "operator",
        allowedHosts: [],
        resolve: async () => ["140.82.112.3"],
      }),
    ),
    Layer.mock(ProjectAccess, { isOperator: () => Effect.succeed(true) }),
    Layer.mock(ProjectsRepo, {
      listAll: () => Effect.succeed([]),
    }),
    Layer.mock(LaunchActions, {
      launchUnderWay: () => false,
    }),
    Layer.mock(SessionCreateActions, {}),
    Layer.mock(ConversationActions, {}),
    Layer.mock(ChangeActions, {}),
    Layer.mock(TerminalActions, {}),
    Layer.mock(ServiceActions, {}),
    Layer.mock(MaintenanceActions, {}),
  );
  const apiLayer = HttpApiBuilder.layer(DotfilesApi).pipe(
    Layer.provide(DotfilesGroupLive),
    Layer.provide(AuthMiddlewareLive.pipe(Layer.provide(authLayer))),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(RemovalFenceLive),
  );
  const runtime = ManagedRuntime.make(dependencies);
  const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
  try {
    const context = await runtime.runPromise(Effect.context<DotfilesRouteServices>());
    const response = await handler(
      new Request("http://api.internal/api/dotfiles/repository", {
        method: "PUT",
        headers: { authorization: AUTHORIZATION, "content-type": "application/json" },
        body: JSON.stringify({ repository }),
      }),
      context,
    );
    const body: unknown = await response.json();
    return { status: response.status, body, saved };
  } finally {
    await dispose();
    await runtime.dispose();
  }
};

describe("PUT /api/dotfiles/repository", () => {
  it("saves a repository the launch's clone and pack can read", async () => {
    const url = await originWith({ "dots/.vimrc": "set nocompatible\n" });
    const result = await putRepository({ url, subdirectory: "dots" });
    expect(result.status).toBe(200);
    expect(result.saved).toEqual([
      { url, ref: null, subdirectory: "dots", manager: "auto", bootstrap: true },
    ]);
  });

  it("refuses a repository that cannot be cloned, with git's reason, and saves nothing", async () => {
    const url = `${await originWith({ ".vimrc": "fixture\n" })}-missing`;
    const result = await putRepository({ url });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      _tag: "SettingsFailure",
      message: expect.stringMatching(/^dotfiles clone of git:\/\/\S+-missing failed: /),
    });
    expect(result.saved).toEqual([]);
  });

  it("refuses a URL carrying a token before it clones anything, and saves nothing", async () => {
    const result = await putRepository({ url: "https://ghp_token@github.com/acme/dots.git" });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      _tag: "SettingsFailure",
      message: expect.stringMatching(/cannot carry a login or token/),
    });
    expect(result.saved).toEqual([]);
  });

  it("refuses a subdirectory the repository does not have, and saves nothing", async () => {
    const url = await originWith({ ".vimrc": "set nocompatible\n" });
    const result = await putRepository({ url, subdirectory: "dots" });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      message: `the dotfiles repo ${url} has no directory dots at its default branch.`,
    });
    expect(result.saved).toEqual([]);
  });

  it("refuses a branch the repository does not have, and saves nothing", async () => {
    const url = await originWith({ ".vimrc": "set nocompatible\n" });
    const result = await putRepository({ url, ref: "no-such-branch" });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      message: expect.stringMatching(/no-such-branch/),
    });
    expect(result.saved).toEqual([]);
  });

  it("holds one of the account's launch slots while it clones, and refuses past the budget", async () => {
    const url = await originWith({ ".vimrc": "set nocompatible\n" });
    const budgets = makeBudgets({ ...DEFAULT_BUDGET_LIMITS, accountLaunchesInFlight: 1 });
    // The account's one slot is taken by a launch still starting.
    const release = await Effect.runPromise(Deferred.make<void>());
    const holding = Effect.runFork(
      budgets.withLaunchSlot("user-dotfiles", Deferred.await(release)),
    );
    await Effect.runPromise(Effect.yieldNow);
    const refused = await putRepository({ url }, budgets);
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      _tag: "BudgetExceeded",
      budget: "accountLaunchesInFlight",
      limit: 1,
    });
    expect(refused.saved).toEqual([]);

    // Once that launch settles, the slot is free again and the save clones and saves.
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holding));
    const saved = await putRepository({ url }, budgets);
    expect(saved.status).toBe(200);
    expect(saved.saved).toHaveLength(1);
  });

  it("tries the repository with the caller's own git access, and refuses without falling back", async () => {
    const asked: Array<string> = [];
    // A multi-tenant caller whose git access is the bridge, with nobody sharing a signer.
    const result = await putRepository(
      { url: "git@github.com:dots/dots.git" },
      makeBudgets(DEFAULT_BUDGET_LIMITS),
      { tenancy: "multi", ownerIsOperator: false, gitAccess: "bridge", asked },
    );
    expect(asked).toEqual(["user-dotfiles"]);
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({
      _tag: "SettingsFailure",
      message: `the dotfiles repository signs with your connected signer: ${NO_SIGNER_MESSAGE}`,
    });
    expect(result.saved).toEqual([]);
  });
});

describe("PUT /api/dotfiles/start-after-install (docs/adr/0016, decision 11)", () => {
  it('turns "Start my agents after install.sh" on and off for the caller, and the view says so', async () => {
    const cell = { on: false, setBy: [] as Array<string> };
    const dependencies = Layer.mergeAll(
      Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
      clonerLayer(HOST_OPERATOR),
      Layer.succeed(UserDotfilesRepo, {
        repository: () => Effect.succeed(null),
        setRepository: (_userId, value) => Effect.succeed(value),
        startAgentsAfterInstall: () => Effect.sync(() => cell.on),
        setStartAgentsAfterInstall: (userId, value) =>
          Effect.sync(() => {
            cell.setBy.push(userId);
            cell.on = value;
            return value;
          }),
      }),
      Layer.mock(DotfilesStore, { current: () => Effect.succeed(null) }),
      Layer.succeed(
        SourcePolicy,
        makeSourcePolicy({
          profile: "operator",
          allowedHosts: [],
          resolve: async () => ["140.82.112.3"],
        }),
      ),
      Layer.mock(ProjectAccess, { isOperator: () => Effect.succeed(true) }),
      Layer.mock(ProjectsRepo, {
        listAll: () => Effect.succeed([]),
      }),
      Layer.mock(LaunchActions, {
        launchUnderWay: () => false,
      }),
      Layer.mock(SessionCreateActions, {}),
      Layer.mock(ConversationActions, {}),
      Layer.mock(ChangeActions, {}),
      Layer.mock(TerminalActions, {}),
      Layer.mock(ServiceActions, {}),
      Layer.mock(MaintenanceActions, {}),
    );
    const apiLayer = HttpApiBuilder.layer(DotfilesApi).pipe(
      Layer.provide(DotfilesGroupLive),
      Layer.provide(AuthMiddlewareLive.pipe(Layer.provide(authLayer))),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(RemovalFenceLive),
    );
    const runtime = ManagedRuntime.make(dependencies);
    const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
    try {
      const context = await runtime.runPromise(Effect.context<DotfilesRouteServices>());
      const ask = async (method: string, route: string, body?: unknown) => {
        const response = await handler(
          new Request(`http://api.internal/api/dotfiles${route}`, {
            method,
            headers: { authorization: AUTHORIZATION, "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          context,
        );
        return { status: response.status, body: await response.json() };
      };
      expect(await ask("GET", "")).toMatchObject({
        status: 200,
        body: { startAgentsAfterInstall: false },
      });
      expect(
        await ask("PUT", "/start-after-install", { startAgentsAfterInstall: true }),
      ).toMatchObject({ status: 200, body: { startAgentsAfterInstall: true } });
      expect(await ask("GET", "")).toMatchObject({ body: { startAgentsAfterInstall: true } });
      expect(
        await ask("PUT", "/start-after-install", { startAgentsAfterInstall: false }),
      ).toMatchObject({ status: 200, body: { startAgentsAfterInstall: false } });
      expect(await ask("GET", "")).toMatchObject({ body: { startAgentsAfterInstall: false } });
      expect(cell.on).toBe(false);
      expect(cell.setBy).toEqual(["user-dotfiles", "user-dotfiles"]);
    } finally {
      await dispose();
      await runtime.dispose();
    }
  });
});
