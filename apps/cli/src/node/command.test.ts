import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Redacted } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import type { ApiCall } from "../pair.ts";
import { nodeCommand } from "./command.ts";
import { readNodeConfig } from "./config.ts";
import type { DockerNodeRuntime } from "./docker-runtime.ts";
import type { HostVmAvailability } from "./host-vm-runtime.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-cmd-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A computer without KVM: `up` and `status` probe host-vm, and must never run Docker here. */
const noHostVm = async (): Promise<HostVmAvailability> => ({
  available: false,
  observed: "/dev/kvm unavailable",
  remedy: "turn on virtualization",
});

const stubRuntime = (): DockerNodeRuntime => ({
  probeCapabilities: () =>
    Effect.succeed({
      runtimes: ["docker"],
      os: "linux",
      arch: "amd64",
      cpuCount: 8,
      memoryBytes: 16_000_000_000,
      diskFreeBytes: 50_000_000_000,
      cachedImageDigests: [],
      nodeAgentVersion: "0.36.0",
    }),
  handleRpc: () => Effect.succeed({}),
  openControlSocket: () => Effect.die("unused"),
  openForwardSocket: () => Effect.die("unused"),
  watchExits: () => Effect.void,
  reconcileRunningContainers: () => Effect.void,
  closeRelays: () => Effect.void,
  stopAllManagedContainers: () => Effect.succeed([]),
});

describe("mend node CLI command", () => {
  it("pairs with --server and --code, saves 0600 node.json, and never prints secrets", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const secretCode = "pair_code_secret_987654";
    const secretToken = "node_bearer_secret_123456";
    let stdout = "";
    let stderr = "";

    const exitCode = await nodeCommand(
      [
        "pair",
        "--server",
        "https://mend.example.com",
        "--code",
        secretCode,
        "--config",
        configPath,
      ],
      {
        connect: () => {
          throw new Error("should not call logged-in connect for --code flow");
        },
        defaultServerUrl: () => null,
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
        createRuntime: stubRuntime,
        fetchImpl: async (input, init) => {
          const reqUrl =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          expect(reqUrl).toBe("https://mend.example.com/api/nodes/pairings/exchange");
          expect(init?.method).toBe("POST");
          expect(typeof init?.body).toBe("string");
          expect(JSON.parse(typeof init?.body === "string" ? init.body : "")).toEqual({
            code: secretCode,
          });
          return new Response(
            JSON.stringify({
              node: {
                id: "node_abc",
                name: "desktop-1",
                ownerUserId: "user_1",
                organizationId: "org_1",
              },
              tokenId: "tok_1",
              token: secretToken,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("desktop-1");
    expect(stdout).not.toContain(secretCode);
    expect(stdout).not.toContain(secretToken);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);

    const saved = await Effect.runPromise(readNodeConfig(configPath));
    expect(saved.nodeId).toBe("node_abc");
    expect(Redacted.value(saved.nodeToken)).toBe(secretToken);
  });

  it("pairs using logged-in mint + exchange, reports status, and revokes + removes local node.json", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const mintedCode = "minted_once_code_xyz";
    const mintedToken = "minted_node_token_xyz";
    const apiCalls: Array<string> = [];
    const nowIso = "2026-12-07T10:00:00.000Z";

    const api: ApiCall = async (method, route) => {
      apiCalls.push(`${method} ${route}`);
      let reply: unknown;
      if (method === "POST" && route === "/nodes/pairings") {
        reply = {
          pairingId: "pair_1",
          ownerUserId: "user_1",
          scope: "personal",
          organizationId: "org_1",
          name: "my-pc",
          code: mintedCode,
          expiresAt: nowIso,
        };
      } else if (method === "GET" && route === "/nodes") {
        reply = [
          {
            id: "node_live",
            ownerUserId: "user_1",
            scope: "personal",
            organizationId: "org_1",
            name: "my-pc",
            status: "online",
            connected: true,
            capabilities: {
              runtimes: ["docker"],
              os: "linux",
              arch: "amd64",
              cpuCount: 8,
              memoryBytes: 16_000_000_000,
              diskFreeBytes: 50_000_000_000,
              cachedImageDigests: [],
              nodeAgentVersion: "0.36.0",
            },
            lastSeenAt: nowIso,
            revokedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ];
      } else if (method === "DELETE" && route === "/nodes/node_live") {
        reply = {
          node: {
            id: "node_live",
            ownerUserId: "user_1",
            scope: "personal",
            organizationId: "org_1",
            name: "my-pc",
            status: "revoked",
            connected: false,
            capabilities: null,
            lastSeenAt: nowIso,
            revokedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          disconnected: true,
        };
      } else {
        throw new Error(`unexpected ${method} ${route}`);
      }
      return JSON.parse(JSON.stringify(reply));
    };

    const boundary = {
      connect: () => ({
        url: "https://mend.example.com",
        api,
      }),
      defaultServerUrl: () => "https://mend.example.com",
      stdout: () => {},
      stderr: () => {},
      createRuntime: stubRuntime,
      probeHostVm: noHostVm,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            node: {
              id: "node_live",
              name: "my-pc",
              ownerUserId: "user_1",
              organizationId: "org_1",
            },
            tokenId: "tok_live",
            token: mintedToken,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
    };

    let pairOut = "";
    const pairExit = await nodeCommand(
      ["pair", "my-pc", "--scope", "personal", "--config", configPath],
      {
        ...boundary,
        stdout: (t) => {
          pairOut += t;
        },
      },
    );
    expect(pairExit).toBe(0);
    expect(pairOut).toContain("my-pc");
    expect(pairOut).not.toContain(mintedToken);

    let statusOut = "";
    const statusExit = await nodeCommand(["status", "--json", "--config", configPath], {
      ...boundary,
      stdout: (t) => {
        statusOut += t;
      },
    });
    expect(statusExit).toBe(0);
    const parsedStatus: unknown = JSON.parse(statusOut);
    expect(parsedStatus).toMatchObject({
      local: { nodeId: "node_live" },
      remote: { status: "online" },
    });
    expect(statusOut).not.toContain(mintedToken);

    let revokeOut = "";
    const revokeExit = await nodeCommand(["revoke", "--config", configPath], {
      ...boundary,
      stdout: (t) => {
        revokeOut += t;
      },
    });
    expect(revokeExit).toBe(0);
    expect(revokeOut).toContain("revoked my-pc");
    expect(fs.existsSync(configPath)).toBe(false);
    expect(apiCalls).toEqual(["POST /nodes/pairings", "GET /nodes", "DELETE /nodes/node_live"]);
  });

  it("sweeps local containers/state in offline mend node revoke and retains node.json when cleanup fails", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const stateDir = path.join(dir, "state");
    const nowIso = "2026-12-07T10:00:00.000Z";
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        serverUrl: "https://mend.example.com",
        nodeId: "node_offline",
        nodeName: "offline-pc",
        organizationId: "org_1",
        nodeToken: "secret_tok_999",
      }),
      { mode: 0o600 },
    );

    const api: ApiCall = async (method, route) => {
      if (method === "DELETE" && route === "/nodes/node_offline") {
        return JSON.parse(
          JSON.stringify({
            node: {
              id: "node_offline",
              ownerUserId: "user_1",
              scope: "personal",
              organizationId: "org_1",
              name: "offline-pc",
              status: "revoked",
              connected: false,
              capabilities: null,
              lastSeenAt: nowIso,
              revokedAt: nowIso,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            disconnected: false,
          }),
        );
      }
      throw new Error(`unexpected ${method} ${route}`);
    };

    // 1. Failing cleanup keeps node.json on disk and exits non-zero so the user can retry.
    let failStderr = "";
    const failedExit = await nodeCommand(
      ["revoke", "--config", configPath, "--state-dir", stateDir],
      {
        connect: () => ({ url: "https://mend.example.com", api }),
        defaultServerUrl: () => "https://mend.example.com",
        stdout: () => {},
        stderr: (t) => {
          failStderr += t;
        },
        createRuntime: (opts) => {
          expect(opts.nodeId).toBe("node_offline");
          expect(opts.stateDir).toBe(stateDir);
          return {
            ...stubRuntime(),
            stopAllManagedContainers: () =>
              Effect.succeed(["Failed to list managed containers: docker daemon offline"]),
          };
        },
      },
    );
    expect(failedExit).toBe(1);
    expect(failStderr).toContain("docker daemon offline");
    expect(fs.existsSync(configPath)).toBe(true);

    // 2. Successful cleanup sweeps local runtime and removes node.json.
    let swept = false;
    const okExit = await nodeCommand(["revoke", "--config", configPath, "--state-dir", stateDir], {
      connect: () => ({ url: "https://mend.example.com", api }),
      defaultServerUrl: () => "https://mend.example.com",
      stdout: () => {},
      stderr: () => {},
      createRuntime: () => ({
        ...stubRuntime(),
        stopAllManagedContainers: () =>
          Effect.sync(() => {
            swept = true;
            return [];
          }),
      }),
    });
    expect(okExit).toBe(0);
    expect(swept).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it("persists custom --state-dir on mend node up and sweeps it on mend node revoke without --state-dir", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const customStateDir = path.join(dir, "custom-node-state");
    const defaultXdgState = path.join(dir, "default-xdg-state");
    const nowIso = "2026-12-07T10:00:00.000Z";
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        serverUrl: "http://127.0.0.1:1",
        nodeId: "node_custom_state",
        nodeName: "custom-state-pc",
        organizationId: "org_1",
        nodeToken: "secret_tok_custom",
      }),
      { mode: 0o600 },
    );

    // 1. Run `mend node up --state-dir <customStateDir>` and immediately trigger clean shutdown.
    const upExit = await nodeCommand(
      ["up", "--config", configPath, "--state-dir", customStateDir],
      {
        env: { XDG_STATE_HOME: defaultXdgState },
        connect: () => {
          throw new Error("unused");
        },
        defaultServerUrl: () => null,
        stdout: () => {},
        stderr: () => {},
        createRuntime: stubRuntime,
        probeHostVm: noHostVm,
        onShutdownSignal: (onStop) => {
          queueMicrotask(onStop);
          return () => {};
        },
      },
    );
    expect(upExit).toBe(0);

    const savedAfterUp = await Effect.runPromise(readNodeConfig(configPath));
    expect(savedAfterUp.stateDirs).toContain(path.resolve(customStateDir));

    // 2. Run `mend node revoke` WITHOUT repeating `--state-dir`; it must sweep BOTH the default
    //    state dir AND the custom state dir recorded during `up`.
    const sweptDirs: Array<string> = [];
    const api: ApiCall = async (method, route) => {
      if (method === "DELETE" && route === "/nodes/node_custom_state") {
        return JSON.parse(
          JSON.stringify({
            node: {
              id: "node_custom_state",
              ownerUserId: "user_1",
              scope: "personal",
              organizationId: "org_1",
              name: "custom-state-pc",
              status: "revoked",
              connected: false,
              capabilities: null,
              lastSeenAt: nowIso,
              revokedAt: nowIso,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            disconnected: false,
          }),
        );
      }
      throw new Error(`unexpected ${method} ${route}`);
    };

    const revokeExit = await nodeCommand(["revoke", "--config", configPath], {
      env: { XDG_STATE_HOME: defaultXdgState },
      connect: () => ({ url: "http://127.0.0.1:1", api }),
      defaultServerUrl: () => "http://127.0.0.1:1",
      stdout: () => {},
      stderr: () => {},
      createRuntime: (opts) => {
        sweptDirs.push(path.resolve(opts.stateDir));
        return stubRuntime();
      },
    });
    expect(revokeExit).toBe(0);
    expect(sweptDirs).toContain(path.resolve(customStateDir));
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it("refuses mend node pair without --scope in non-interactive mode (no default) and prompts interactively", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const stateDir = path.join(dir, "state");
    let stderr = "";

    // 1. No --scope and non-interactive prompt returns null -> refuses with no default.
    const refusedExit = await nodeCommand(["pair", "studio-mac", "--config", configPath], {
      connect: () => {
        throw new Error("should not call API before scope is chosen");
      },
      defaultServerUrl: () => null,
      stdout: () => {},
      stderr: (t) => {
        stderr += t;
      },
      promptScope: async () => null,
    });
    expect(refusedExit).toBe(1);
    expect(stderr).toContain("--scope personal or --scope team");

    // 2. Interactive prompt chooses team ("organization") -> sends explicit scope: "organization".
    let postedBody: unknown = null;
    const nowIso = "2026-12-07T10:00:00.000Z";
    const okExit = await nodeCommand(["pair", "studio-mac", "--config", configPath], {
      connect: () => ({
        url: "https://mend.example.com",
        api: async (method, route, body) => {
          expect(method).toBe("POST");
          expect(route).toBe("/nodes/pairings");
          postedBody = body;
          return JSON.parse(
            JSON.stringify({
              pairingId: "pair_team",
              ownerUserId: "user_1",
              scope: "organization",
              organizationId: "org_1",
              name: "studio-mac",
              code: "team_code_123456",
              expiresAt: nowIso,
            }),
          );
        },
      }),
      defaultServerUrl: () => "https://mend.example.com",
      stdout: () => {},
      stderr: () => {},
      promptScope: async () => "organization",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            node: {
              id: "node_team_1",
              name: "studio-mac",
              ownerUserId: "user_1",
              scope: "organization",
              organizationId: "org_1",
            },
            tokenId: "tok_team",
            token: "secret_team_token",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
    });
    expect(okExit).toBe(0);
    expect(postedBody).toEqual({ name: "studio-mac", scope: "organization" });
    const saved = await Effect.runPromise(readNodeConfig(configPath));
    expect(saved.scope).toBe("organization");

    // 3. `mend node drain` and `mend node undrain` toggle draining state cleanly.
    let drainOut = "";
    expect(
      await nodeCommand(["drain", "--config", configPath, "--state-dir", stateDir], {
        connect: () => {
          throw new Error("unused");
        },
        defaultServerUrl: () => null,
        stdout: (t) => {
          drainOut += t;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(drainOut).toContain("is draining");

    let undrainOut = "";
    expect(
      await nodeCommand(["undrain", "--config", configPath, "--state-dir", stateDir], {
        connect: () => {
          throw new Error("unused");
        },
        defaultServerUrl: () => null,
        stdout: (t) => {
          undrainOut += t;
        },
        stderr: () => {},
      }),
    ).toBe(0);
    expect(undrainOut).toContain("accepting new sessions again");
  });
});
