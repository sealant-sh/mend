import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  type CommandRunner,
  createDockerNodeRuntime,
  type DockerNodeRuntimeOptions,
  hostVmBootEnv,
} from "./docker-runtime.ts";
import {
  firstFreeSubnet,
  type HostVmAvailability,
  type HostVmLaunch,
  type HostVmNodeExecutor,
  parseIpv4Block,
  probeNodeHostVm,
} from "./host-vm-runtime.ts";

const tempDirs: Array<string> = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-vm-"));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ok = (stdout = ""): ReturnType<CommandRunner> =>
  Promise.resolve({ stdout, stderr: "", exitCode: 0 });

const SELF_TEST_PASSED = JSON.stringify({
  version: 1,
  ok: true,
  checks: [{ name: "kvm", ok: true, observed: "/dev/kvm opened read-write" }],
});

/** A runner whose self-test finds no Cloud Hypervisor. */
const failingSelfTest: CommandRunner = async (_cmd, args) => {
  if (args.includes("--self-test")) {
    return {
      stdout: `${JSON.stringify({
        version: 1,
        ok: false,
        checks: [
          { name: "kvm", ok: true, observed: "ok" },
          { name: "cloudHypervisor", ok: false, observed: "cloud-hypervisor not found" },
        ],
      })}\n`,
      stderr: "",
      exitCode: 1,
    };
  }
  throw new Error(`unexpected docker ${args.join(" ")}`);
};

describe("whether a paired computer can run host-vm", () => {
  it("says a Mac or a computer without /dev/kvm cannot, with what to do, and runs nothing", async () => {
    let ran = false;
    const runner: CommandRunner = () => {
      ran = true;
      return ok();
    };
    expect(await probeNodeHostVm({ platform: "darwin", runner })).toMatchObject({
      available: false,
      observed: "host-vm on a paired Mac is not supported yet",
    });
    const noKvm = await probeNodeHostVm({ platform: "linux", runner, kvmDevice: () => false });
    expect(noKvm).toMatchObject({ available: false, observed: "/dev/kvm unavailable" });
    expect(noKvm.available ? "" : noKvm.remedy).toContain("virtualization");
    expect(ran).toBe(false);
  });

  it("names the failed self-test checks, so the doctor line says what is missing", async () => {
    expect(
      await probeNodeHostVm({ platform: "linux", runner: failingSelfTest, kvmDevice: () => true }),
    ).toEqual({
      available: false,
      observed: "cloudHypervisor: cloud-hypervisor not found",
      remedy: "fix what the runner's self-test names, then run mend node up again",
    });
  });

  it("refuses a Docker Engine that cannot isolate a network's gateway", async () => {
    const runner: CommandRunner = async (_cmd, args) => {
      if (args.includes("--self-test")) return ok(SELF_TEST_PASSED);
      if (args[0] === "version") return ok("27.5.1\n");
      throw new Error(`unexpected docker ${args.join(" ")}`);
    };
    const probed = await probeNodeHostVm({ platform: "linux", runner, kvmDevice: () => true });
    expect(probed.available).toBe(false);
    expect(probed.available ? "" : probed.observed).toContain("Docker cannot isolate");
    expect(probed.available ? "" : probed.remedy).toContain("Docker Engine to 28");
  });

  it("passes on KVM, the runner's self-test and an isolated gateway, removing its probe network", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      if (args.includes("--self-test")) return ok(SELF_TEST_PASSED);
      if (args[0] === "version") return ok("29.1.0\n");
      if (args[0] === "network" && args[1] === "create") return ok("0123456789abcdef\n");
      if (args[0] === "run") return ok("");
      if (args[0] === "network" && args[1] === "rm") return ok("");
      throw new Error(`unexpected docker ${args.join(" ")}`);
    };
    expect(await probeNodeHostVm({ platform: "linux", runner, kvmDevice: () => true })).toEqual({
      available: true,
      backend: "cloud-hypervisor",
    });
    const selfTest = calls.find((args) => args.includes("--self-test")) ?? [];
    expect(selfTest).toContain("/dev/kvm");
    expect(selfTest).not.toContain("--privileged");
    expect(calls.some((args) => args[0] === "network" && args[1] === "rm")).toBe(true);
  });
});

describe("the node's VM subnet pool", () => {
  it("gives the first /28 no other network overlaps, and nothing when the pool is full", () => {
    const pool = parseIpv4Block("10.234.0.0/26");
    expect(pool).toBeDefined();
    if (pool === undefined) return;
    const bridge = parseIpv4Block("10.234.0.0/28");
    const wider = parseIpv4Block("10.234.0.16/29");
    expect(
      firstFreeSubnet(
        pool,
        [bridge, wider].flatMap((b) => (b === undefined ? [] : [b])),
      ),
    ).toBe("10.234.0.32/28");
    const all = ["10.234.0.0/28", "10.234.0.16/28", "10.234.0.32/28", "10.234.0.48/28"]
      .map(parseIpv4Block)
      .flatMap((b) => (b === undefined ? [] : [b]));
    expect(firstFreeSubnet(pool, all)).toBeUndefined();
    expect(parseIpv4Block("fd00::/64")).toBeUndefined();
  });
});

describe("a host-vm workspace's boot environment", () => {
  const blueprint = {
    harness: { id: "codex" },
    sources: {
      workspace: {
        kind: "capture",
        endpoint: "http://127.0.0.1:23107",
        worktreeId: "wt_1",
        harnessHome: "/workspace/.mend",
        ownerMap: [{ owner: "u_1", uid: 1000 }],
      },
      mounts: [],
    },
    runtime: {
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace/repo",
      ociRuntime: "runc",
      userEnv: { FOO: "bar", MEND_NODE_IMAGE_PROJECT: "proj_1" },
      env: { MEND_SESSION_ENDPOINT: "http://127.0.0.1:23107", SEALANT_CAPTURE_OWNER_MAP: "x" },
    },
    tooling: { services: { docker: { enabled: true } } },
  };
  const params = {
    launchId: "launch_1",
    platformEnv: { MEND_PLATFORM_TOKEN: "platform_secret" },
    credentialEnv: { ANTHROPIC_API_KEY: "credential_secret" },
  };

  it("keeps every secret-bearing lane out of the recovery boot, and the capture dial to the guest", () => {
    const { bootEnv, recoveryBootEnv } = hostVmBootEnv({ params, blueprint });
    expect(bootEnv).toMatchObject({
      FOO: "bar",
      SEALANT_WORKSPACE_SOURCE: "capture",
      // The guest reaches the relay over vsock: the endpoint is never rewritten for Docker.
      SEALANT_CAPTURE_ENDPOINT: "http://127.0.0.1:23107",
      SEALANT_CAPTURE_LAUNCH_ID: "launch_1",
      SEALANT_CAPTURE_HARNESS_HOME: "/workspace/.mend",
      SEALANT_WORKSPACE_ROOT: "/workspace",
      SEALANT_WORKING_DIRECTORY: "/workspace/repo",
      SEALANT_HARNESS_LAUNCH_COMMAND: "codex",
      MEND_PLATFORM_TOKEN: "platform_secret",
      ANTHROPIC_API_KEY: "credential_secret",
      DOCKER_CONTEXT: "",
    });
    expect(bootEnv).not.toHaveProperty("SEALANT_CAPTURE_DIAL");
    expect(bootEnv).not.toHaveProperty("MEND_SESSION_SOCKET");
    expect(bootEnv).not.toHaveProperty("MEND_NODE_IMAGE_PROJECT");
    // The blueprint cannot replace the owner map: it is the node's, from the capture source.
    expect(bootEnv["SEALANT_CAPTURE_OWNER_MAP"]).not.toBe("x");

    expect(recoveryBootEnv).not.toHaveProperty("MEND_PLATFORM_TOKEN");
    expect(recoveryBootEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(recoveryBootEnv["SEALANT_CAPTURE_ENDPOINT"]).toBe("http://127.0.0.1:23107");
  });

  it("puts a git source's clone auth in the normal boot only", () => {
    const { bootEnv, recoveryBootEnv } = hostVmBootEnv({
      params: {
        workspaceCloneAuth: { type: "http-token", username: "x-access-token", token: "ghs_1" },
      },
      blueprint: {
        sources: { workspace: { kind: "git", url: "https://github.com/o/r.git" }, mounts: [] },
        runtime: { env: {}, userEnv: {} },
      },
    });
    expect(bootEnv["SEALANT_WORKSPACE_HTTP_TOKEN"]).toBe("ghs_1");
    expect(recoveryBootEnv).not.toHaveProperty("SEALANT_WORKSPACE_HTTP_TOKEN");
    expect(recoveryBootEnv["SEALANT_WORKSPACE_REPO_URL"]).toBe("https://github.com/o/r.git");
  });
});

// ─── the node's launch handler, with a recording executor ────────────────────

const AVAILABLE: HostVmAvailability = { available: true, backend: "cloud-hypervisor" };
const NO_KVM: HostVmAvailability = {
  available: false,
  observed: "/dev/kvm unavailable",
  remedy: "turn on virtualization",
};
const DIGEST = `sha256:${"b".repeat(64)}`;

interface Recorded {
  readonly launches: Array<HostVmLaunch>;
  readonly execs: Array<{ readonly script: string; readonly stdin: string }>;
  readonly stops: Array<{ readonly name: string; readonly phase: string | undefined }>;
}

const recordingExecutor = (recorded: Recorded): HostVmNodeExecutor => ({
  launch: async (launch) => {
    recorded.launches.push(launch);
  },
  stop: async ({ name, phase }) => {
    recorded.stops.push({ name, phase });
    return "stopped";
  },
  inspect: async () => ({ state: "exited", detail: "the runner is gone; its data disk is kept" }),
  recover: async () => ({ outcome: "restarted" }),
  exec: async (_scope, script, stdin) => {
    recorded.execs.push({ script, stdin });
    return { exitCode: 0, output: "" };
  },
  removeAll: async () => [],
});

/** Docker as a launch sees it: the image loaded, no container of the run yet. */
const dockerRunner: CommandRunner = async (_cmd, args) => {
  if (args[0] === "info") return ok("linux\tx86_64\t8\t17179869184\n");
  if (args[0] === "images") return ok("");
  if (args[0] === "ps") return ok("");
  if (args[0] === "image" && args[1] === "inspect") return ok(`${DIGEST}\n`);
  if (args[0] === "inspect") throw new Error("Error: No such container: x");
  throw new Error(`unexpected docker ${args.join(" ")}`);
};

const makeRuntime = (
  availability: HostVmAvailability,
  recorded: Recorded,
  extra: Partial<DockerNodeRuntimeOptions> = {},
) =>
  createDockerNodeRuntime({
    nodeId: "node_1",
    stateDir: makeTempDir(),
    agentVersion: "0.36.0",
    commandRunner: dockerRunner,
    hostVm: { availability: () => availability, createExecutor: () => recordingExecutor(recorded) },
    ...extra,
  });

const vmLaunch = (overrides: Record<string, unknown> = {}, blueprintExtra = {}) => ({
  runId: "run_7",
  workspaceId: "ws_7",
  runtime: "host-vm",
  secretEnv: { SEALANT_CAPTURE_TOKEN: "capture_secret" },
  blueprint: {
    sources: { workspace: { kind: "git", url: "https://github.com/o/r.git" }, mounts: [] },
    runtime: { workingDirectory: "/workspace/repo", env: {}, userEnv: {} },
    ...blueprintExtra,
  },
  publication: { image: { digestReference: `mend/workspace@${DIGEST}`, digest: DIGEST } },
  ...overrides,
});

const failureOf = async (
  effect: Effect.Effect<unknown, { readonly code: string; readonly message: string }>,
) => {
  const result = await Effect.runPromise(Effect.result(effect));
  return Result.isFailure(result) ? result.failure : undefined;
};

const fresh = (): Recorded => ({ launches: [], execs: [], stops: [] });

/** The runner `run_7` gets: short, so its proxy's admin socket fits a Unix socket path. */
const RUNNER = `mend-vm-${crypto.createHash("sha256").update("run_7").digest("hex").slice(0, 12)}`;

describe("host-vm on a paired computer", () => {
  it("advertises host-vm beside docker only while the probe passed and the node offers it", async () => {
    const caps = (
      availability: HostVmAvailability,
      extra: Partial<DockerNodeRuntimeOptions> = {},
    ) =>
      Effect.runPromise(makeRuntime(availability, fresh(), extra).probeCapabilities()).then(
        (c) => c.runtimes,
      );
    expect(await caps(AVAILABLE)).toEqual(["docker", "host-vm"]);
    expect(await caps(NO_KVM)).toEqual(["docker"]);
    expect(await caps(AVAILABLE, { runtimes: ["host-vm"] })).toEqual(["host-vm"]);
    expect(await caps(AVAILABLE, { runtimes: ["docker"] })).toEqual(["docker"]);
  });

  it("refuses a host-vm launch the computer cannot run, saying why, and never runs it on Docker", async () => {
    const recorded = fresh();
    const failure = await failureOf(makeRuntime(NO_KVM, recorded).handleRpc("launch", vmLaunch()));
    expect(failure?.code).toBe("unsupported-runtime");
    expect(failure?.message).toContain("/dev/kvm unavailable");
    expect(failure?.message).toContain("turn on virtualization");
    expect(failure?.message).toContain("never runs a host-vm workspace on Docker");
    expect(recorded.launches).toEqual([]);
  });

  it("refuses resources, a restricted policy and brokered secrets on a VM with what to do instead", async () => {
    const runtime = makeRuntime(AVAILABLE, fresh());
    const resources = await failureOf(
      runtime.handleRpc("launch", vmLaunch({ resourceTunnel: { streamId: 1 } })),
    );
    expect(resources?.code).toBe("runtime-requirement-unsupported");
    expect(resources?.message).toContain("cannot reach project resources yet");
    const restricted = await failureOf(
      runtime.handleRpc(
        "launch",
        vmLaunch({}, { networkPolicy: { mode: "restricted", policyHash: "p_1" } }),
      ),
    );
    expect(restricted?.message).toContain("standard network policy only");
    const brokered = await failureOf(
      runtime.handleRpc("launch", vmLaunch({}, { brokeredSecrets: [{ secretId: "s_1" }] })),
    );
    expect(brokered?.message).toContain("brokers project secrets");
  });

  it("runs a launch that names no runtime as host-vm on a node that offers host-vm alone, and refuses docker there", async () => {
    const recorded = fresh();
    const runtime = makeRuntime(AVAILABLE, recorded, { runtimes: ["host-vm"] });
    await Effect.runPromise(runtime.handleRpc("launch", vmLaunch({ runtime: undefined })));
    expect(recorded.launches).toHaveLength(1);
    const docker = await failureOf(runtime.handleRpc("launch", vmLaunch({ runtime: "docker" })));
    expect(docker?.code).toBe("unsupported-runtime");
    expect(docker?.message).toContain("host-vm workspaces only");
  });

  it("keeps a VM proxy's admin socket inside a Unix socket path, however deep the state directory", () => {
    const roots: Array<string> = [];
    const deep = path.join(makeTempDir(), "a".repeat(60), "b".repeat(60));
    createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir: deep,
      agentVersion: "0.36.0",
      commandRunner: dockerRunner,
      hostVm: {
        availability: () => AVAILABLE,
        createExecutor: ({ proxiesRoot }) => {
          roots.push(proxiesRoot);
          return recordingExecutor(fresh());
        },
      },
    });
    const [root] = roots;
    expect(root).toBeDefined();
    const socket = path.join(root ?? "", `${RUNNER}-proxy`, "proxy-admin.sock");
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(96);
  });

  it("launches a VM known by its runner's name, writes credentials through it, and removes it on stop", async () => {
    const recorded = fresh();
    const runtime = makeRuntime(AVAILABLE, recorded);
    const credential = Buffer.from('{"token":"cred_secret"}').toString("base64");
    const launched = await Effect.runPromise(
      runtime.handleRpc(
        "launch",
        vmLaunch({
          credentialFiles: [
            { path: "/root/.codex/auth.json", mode: "0600", contentBase64: credential },
          ],
        }),
      ),
    );
    expect(launched).toEqual({
      resourceId: RUNNER,
      reference: RUNNER,
      status: "ready",
      controlScope: expect.stringMatching(/^s-[0-9a-f]{12}$/),
    });
    const [launch] = recorded.launches;
    // The base disk is built from the image the node verified and loaded, by its local id.
    expect(launch?.image).toEqual({ digest: DIGEST, reference: DIGEST });
    expect(launch?.secretEnv).toEqual({ SEALANT_CAPTURE_TOKEN: "capture_secret" });
    expect(JSON.stringify(launch?.bootEnv)).not.toContain("capture_secret");
    expect(launch?.labels).toMatchObject({
      "mend.node.managed": "true",
      "mend.node.node_id": "node_1",
      "mend.node.run_id": "run_7",
      "mend.node.workspace_id": "ws_7",
    });
    // The credential's bytes go on stdin, never in the script.
    expect(recorded.execs).toHaveLength(1);
    expect(recorded.execs[0]?.stdin).toBe(credential);
    expect(recorded.execs[0]?.script).not.toContain("cred_secret");

    // A runner Docker pruned after it ended: its name still reaches the executor.
    expect(await Effect.runPromise(runtime.handleRpc("inspect", { resourceId: RUNNER }))).toEqual({
      state: "exited",
      detail: "the runner is gone; its data disk is kept",
    });
    expect(
      await Effect.runPromise(runtime.handleRpc("stop", { resourceId: RUNNER, phase: "remove" })),
    ).toEqual({ outcome: "stopped" });
    expect(recorded.stops).toEqual([{ name: RUNNER, phase: "remove" }]);
  });
});
