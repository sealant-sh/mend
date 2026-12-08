import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";

import { Effect, Redacted, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { resolveScopedNodeStateDir } from "./config.ts";
import { generateControlTlsMaterial } from "./control-tls.ts";
import {
  type CommandRunner,
  createDockerNodeRuntime,
  isPrivateCaptureEndpoint,
  rewriteContainerLoopbackUrl,
  startCaptureSocketRelay,
} from "./docker-runtime.ts";

const tempDirs: Array<string> = [];
const activeServers: Array<net.Server> = [];

const makeTestTarEntry = (name: string, content: Buffer): Buffer => {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${content.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "utf8");
  header.write("00", 263, 2, "utf8");
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i] ?? 0;
  header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  const padLen = (512 - (content.byteLength % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
};

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-rt-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mend node Docker runtime executor", () => {
  it("advertises docker when reachable and empty runtimes when unreachable (never lies about host-vm)", async () => {
    const stateDir = makeTempDir();
    const digest = `sha256:${"a".repeat(64)}`;
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === "info")
        return { stdout: "linux\tx86_64\t8\t17179869184\n", stderr: "", exitCode: 0 };
      if (args[0] === "images") return { stdout: `${digest}\t<none>\n`, stderr: "", exitCode: 0 };
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: runner,
    });
    const caps = await Effect.runPromise(runtime.probeCapabilities());
    expect(caps.runtimes).toEqual(["docker"]);
    expect(caps.arch).toBe("amd64");
    expect(caps.cachedImageDigests).toContain(digest);

    const offlineRuntime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async () => {
        throw new Error("Cannot connect to the Docker daemon");
      },
    });
    const offlineCaps = await Effect.runPromise(offlineRuntime.probeCapabilities());
    expect(offlineCaps.runtimes).toEqual([]);
  });

  it("refuses host-vm or requireVmIsolation fail-closed without running Docker", async () => {
    const stateDir = makeTempDir();
    let ranDocker = false;
    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async () => {
        ranDocker = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const hostVmResult = await Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runtime: "host-vm",
          blueprint: {
            sources: { workspace: { kind: "capture", endpoint: "https://mend.test" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: { image: { digestReference: "img:latest" } },
        }),
      ),
    );
    expect(Result.isFailure(hostVmResult)).toBe(true);
    if (Result.isFailure(hostVmResult))
      expect(hostVmResult.failure.code).toBe("unsupported-runtime");
    expect(ranDocker).toBe(false);
  });

  it("stages secretEnv mode 0600, mounts /run/sealant, waits for control.sock, injects credentialFiles via stdin, and cleans up on stop", async () => {
    const stateDir = makeTempDir();
    const recordedCalls: Array<{ readonly args: ReadonlyArray<string>; readonly input?: string }> =
      [];
    const containerId = "abcdef1234567890";
    let socketServer: net.Server | undefined;

    const runner: CommandRunner = async (_cmd, args, opts) => {
      recordedCalls.push({
        args: [...args],
        ...(opts?.input === undefined ? {} : { input: opts.input }),
      });
      if (args[0] === "image" && args[1] === "inspect") {
        return { stdout: `sha256:${"b".repeat(64)}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "run") {
        // Bind a real Unix socket at the mounted control dir to simulate sealantd boot readiness.
        const mountIdx = args.findIndex((a) => a.endsWith(":/run/sealant"));
        const hostControlDir = args[mountIdx]!.slice(0, -":/run/sealant".length);
        const sockPath = path.join(hostControlDir, "control.sock");
        socketServer = net.createServer();
        activeServers.push(socketServer);
        await new Promise<void>((resolve) => socketServer!.listen(sockPath, resolve));
        return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "exec") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "inspect") {
        const fmt = args[2] ?? "";
        if (fmt.includes("mend.node.managed")) {
          // Return missing before container exists, owned once launched.
          const target = args[args.length - 1];
          if (target === "mend-node-run_42" && !recordedCalls.some((c) => c.args[0] === "run")) {
            throw new Error("Error: No such container: mend-node-run_42");
          }
          return {
            stdout: `${containerId}\t/mend-node-run_42\ttrue\ttrue\tnode_1\trun_42\tmend-node-run_42\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: '{"Status":"running","Running":true,"ExitCode":0,"Error":""}\n',
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "stop" || args[0] === "rm") {
        return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
      }
      throw new Error(`unexpected docker ${args.join(" ")}`);
    };

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: runner,
    });

    const captureSecret = "capture_secret_xyz_999";
    const launched = await Effect.runPromise(
      runtime.handleRpc("launch", {
        runId: "run_42",
        workspaceId: "ws_42",
        launchId: "launch_42",
        runtime: "docker",
        secretEnv: { SEALANT_CAPTURE_TOKEN: captureSecret },
        credentialFiles: [
          {
            path: "/root/.codex/auth.json",
            mode: "0600",
            contentBase64: Buffer.from('{"token":"cred_secret_999"}').toString("base64"),
          },
        ],
        blueprint: {
          harness: { id: "codex" },
          sources: {
            workspace: {
              kind: "capture",
              endpoint: "http://127.0.0.1:23107",
              worktreeId: "wt_42",
              harnessHome: "/workspace/.mend",
              transport: { plaintext: true },
            },
            mounts: [],
          },
          runtime: {
            workingDirectory: "/workspace",
            ociRuntime: "runc",
            userEnv: { FOO: "bar" },
            env: { MEND_SESSION_ENDPOINT: "http://127.0.0.1:23107" },
          },
        },
        publication: {
          image: {
            digestReference: `mend/workspace@sha256:${"b".repeat(64)}`,
            digest: `sha256:${"b".repeat(64)}`,
          },
        },
      }),
    );

    expect(launched).toEqual({
      resourceId: containerId,
      reference: "mend-node-run_42",
      status: "ready",
      controlScope: expect.stringMatching(/^s-[0-9a-f]{12}$/),
    });
    const controlScope =
      typeof launched === "object" &&
      launched !== null &&
      "controlScope" in launched &&
      typeof launched.controlScope === "string"
        ? launched.controlScope
        : "";
    expect(controlScope).toMatch(/^s-[0-9a-f]{12}$/);

    const runCall = recordedCalls.find((c) => c.args[0] === "run");
    expect(runCall).toBeDefined();
    // Secret value NEVER appears in docker run argv!
    expect(runCall!.args.join(" ")).not.toContain(captureSecret);
    expect(runCall!.args).toContain("SEALANT_SECRET_ENV_FILE=/run/sealant/secrets/env.json");
    expect(runCall!.args).toContain("SEALANT_CAPTURE_ENDPOINT=http://host.docker.internal:23107");
    expect(runCall!.args).toContain("MEND_SESSION_ENDPOINT=http://host.docker.internal:23107");
    expect(runCall!.args).toContain("SEALANT_CAPTURE_LAUNCH_ID=launch_42");
    expect(runCall!.args).toContain("SEALANT_HARNESS_LAUNCH_COMMAND=codex");

    // Verify secret env file was written mode 0600 inside this pairing's scoped state dir,
    // and per-container /run/sealant dir is mode 0711 (traversable for person-layout session.sock).
    const node1Root = resolveScopedNodeStateDir(stateDir, "node_1");
    const secretFile = path.join(node1Root, "secrets", "mend-node-run_42", "env.json");
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(secretFile, "utf8"))).toEqual({
      SEALANT_CAPTURE_TOKEN: captureSecret,
    });
    const controlsRoot = path.join(node1Root, "c");
    const controlDir = path.join(controlsRoot, controlScope);
    expect(fs.statSync(controlsRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(controlDir).mode & 0o777).toBe(0o711);

    // Credential file content was passed on stdin, never in argv.
    const execCall = recordedCalls.find((c) => c.args[0] === "exec");
    expect(execCall).toBeDefined();
    expect(execCall!.args.join(" ")).not.toContain("cred_secret_999");
    expect(execCall!.input).toBe(Buffer.from('{"token":"cred_secret_999"}').toString("base64"));

    // Stop cleans up the container and deletes the staged secret dir.
    const stopped = await Effect.runPromise(runtime.handleRpc("stop", { resourceId: containerId }));
    expect(stopped).toEqual({ outcome: "stopped" });
    expect(fs.existsSync(secretFile)).toBe(false);
  });

  it("rewrites only loopback URLs to host.docker.internal", () => {
    expect(rewriteContainerLoopbackUrl("http://127.0.0.1:23107/capture")).toBe(
      "http://host.docker.internal:23107/capture",
    );
    expect(rewriteContainerLoopbackUrl("http://localhost:3105")).toBe(
      "http://host.docker.internal:3105",
    );
    expect(rewriteContainerLoopbackUrl("https://mend.example.com/api")).toBe(
      "https://mend.example.com/api",
    );
  });

  it("fails closed on image manifest arch mismatch during proxy pull", async () => {
    const stateDir = makeTempDir();
    const digest = `sha256:${"c".repeat(64)}`;
    const wrongArch = os.arch() === "arm64" ? "amd64" : "arm64";
    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async (_cmd, args) => {
        if (args[0] === "inspect") {
          throw new Error("Error: No such container");
        }
        if (args[0] === "image" && args[1] === "inspect") {
          throw new Error("Error: No such image");
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      imagePull: {
        serverUrl: "https://mend.example.com",
        nodeToken: Redacted.make("tok_secret"),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              digest,
              mediaType: "application/x-tar",
              os: "linux",
              architecture: wrongArch,
              sizeBytes: 1024,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    });

    const res = await Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "run_arch",
          blueprint: {
            sources: { workspace: { kind: "capture", endpoint: "https://mend.test" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: { image: { digest, digestReference: `repo@${digest}` } },
        }),
      ),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) expect(res.failure.code).toBe("image-arch-mismatch");
  });

  it("identifies single-label and loopback capture endpoints and relays capture.sock traffic to Mend channel & storage routes", async () => {
    expect(isPrivateCaptureEndpoint("http://mend:3106")).toBe(true);
    expect(isPrivateCaptureEndpoint("http://127.0.0.1:3106")).toBe(true);
    expect(isPrivateCaptureEndpoint("https://sessions.mend.example.com")).toBe(false);

    const seen: Array<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly auth: string | undefined;
      readonly body: string;
    }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`echo:${req.url}`);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") throw new Error("upstream failed to bind");
    const socketPath = path.join(makeTempDir(), "capture.sock");
    const relay = await startCaptureSocketRelay({
      socketPath,
      captureHost: "mend:3106",
      serverUrl: `http://127.0.0.1:${addr.port}`,
    });

    const callUnix = (opts: {
      readonly method: string;
      readonly reqPath: string;
      readonly host: string;
      readonly auth?: string;
      readonly body?: string;
    }) =>
      new Promise<{ readonly status: number; readonly text: string }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath,
            method: opts.method,
            path: opts.reqPath,
            headers: {
              host: opts.host,
              ...(opts.auth === undefined ? {} : { authorization: opts.auth }),
              ...(opts.body === undefined
                ? {}
                : { "content-length": String(Buffer.byteLength(opts.body)) }),
            },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        if (opts.body !== undefined) req.write(opts.body);
        req.end();
      });

    try {
      const ch = await callUnix({
        method: "POST",
        reqPath: "/v1/captures/init",
        host: "mend:3106",
        auth: "Bearer cap-token",
        body: '{"ok":true}',
      });
      expect(ch).toEqual({ status: 200, text: "echo:/api/nodes/channel/v1/captures/init" });

      const st = await callUnix({
        method: "PUT",
        reqPath: "/bucket/obj?X-Amz-Signature=sig1",
        host: "garage:3900",
        body: "payload",
      });
      expect(st).toEqual({
        status: 200,
        text: "echo:/api/nodes/storage/bucket/obj?X-Amz-Signature=sig1",
      });

      expect(seen).toEqual([
        {
          method: "POST",
          url: "/api/nodes/channel/v1/captures/init",
          auth: "Bearer cap-token",
          body: '{"ok":true}',
        },
        {
          method: "PUT",
          url: "/api/nodes/storage/bucket/obj?X-Amz-Signature=sig1",
          auth: undefined,
          body: "payload",
        },
      ]);
    } finally {
      await relay.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  it("mints ephemeral per-container mTLS certificates with separate serverAuth and clientAuth EKUs", async () => {
    const material = generateControlTlsMaterial("mend-node-test");
    const server = tls.createServer({
      ca: material.caCertPem,
      cert: material.serverCertPem,
      key: Redacted.value(material.serverKeyPem),
      requestCert: true,
      rejectUnauthorized: true,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (addr === null || typeof addr === "string") throw new Error("tls server failed to bind");
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = tls.connect({
          host: "127.0.0.1",
          port: addr.port,
          servername: "localhost",
          ca: material.caCertPem,
          cert: material.clientCertPem,
          key: Redacted.value(material.clientKeyPem),
          rejectUnauthorized: true,
        });
        sock.once("secureConnect", () => {
          sock.end();
          resolve();
        });
        sock.once("error", reject);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("injects person-layout home credentials verbatim (no double base64 decode) with owner/generation script", async () => {
    const stateDir = makeTempDir();
    const execCalls: Array<{ readonly args: ReadonlyArray<string>; readonly input?: string }> = [];
    const containerId = "a".repeat(64);
    const digest = `sha256:${"d".repeat(64)}`;
    let launched = false;

    const runner: CommandRunner = async (_cmd, args, opts) => {
      if (args[0] === "image" && args[1] === "inspect") {
        return { stdout: `${digest}\t\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "inspect") {
        if (!launched) throw new Error("No such container");
        return {
          stdout: `${containerId}\t/mend-node-run_home\ttrue\ttrue\tnode_1\trun_home\tmend-node-run_home\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "run") {
        launched = true;
        const mountIdx = args.findIndex((a) => a.endsWith(":/run/sealant"));
        const hostControlDir = args[mountIdx]!.slice(0, -":/run/sealant".length);
        const sock = net.createServer();
        activeServers.push(sock);
        await new Promise<void>((resolve) =>
          sock.listen(path.join(hostControlDir, "control.sock"), resolve),
        );
        return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "exec") {
        execCalls.push({
          args: [...args],
          ...(opts?.input === undefined ? {} : { input: opts.input }),
        });
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };

    const codexLine = Buffer.from('{"tokens":{"access_token":"tok_abc"}}', "utf8").toString(
      "base64",
    );
    const claudeLine = Buffer.from('{"claudeAiOauth":{"accessToken":"cl_xyz"}}', "utf8").toString(
      "base64",
    );
    const rawStdin = `${codexLine}\n${claudeLine}\n`;

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: runner,
    });

    await Effect.runPromise(
      runtime.handleRpc("launch", {
        runId: "run_home",
        credentialFiles: [
          {
            path: "/home/alice",
            mode: "0600",
            contentBase64: rawStdin,
            home: {
              uid: 1001,
              gid: 1001,
              generation: "gen_1234567890",
              providers: ["codex", "claude"],
            },
          },
        ],
        blueprint: {
          sources: { workspace: { kind: "git", url: "https://example.com/repo.git" }, mounts: [] },
          runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
        },
        publication: { image: { digest } },
      }),
    );

    expect(execCalls).toHaveLength(1);
    // Exact single-encoded base64 lines piped verbatim on stdin, never double-decoded.
    expect(execCalls[0]?.input).toBe(rawStdin);
    const script = execCalls[0]?.args[execCalls[0].args.length - 1] ?? "";
    expect(script).toContain("gen_1234567890");
    expect(script).toContain("1001:1001");
    expect(script).toContain("setpriv");
    expect(script).toContain(".codex/auth.json");
    expect(script).toContain(".claude/.credentials.json");
    expect(script).toContain(".sealant/keys");
    expect(script).not.toContain(".claude/sealant-keys");
    expect(script).toContain("/nix/var/nix/profiles/default/bin");
  });

  it("refuses foreign containers on launch collision, stop, inspect, recover, and empty-IP forward", async () => {
    const stateDir = makeTempDir();
    const foreignId = "f".repeat(64);
    const ownedNoIpId = "e".repeat(64);

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async (_cmd, args) => {
        const target = args[args.length - 1];
        const fmt = args[2] ?? "";
        if (args[0] === "inspect" && fmt.includes("mend.node.managed")) {
          if (target === ownedNoIpId) {
            return {
              stdout: `${ownedNoIpId}\t/mend-node-run_noip\ttrue\ttrue\tnode_1\trun_noip\tmend-node-run_noip\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return {
            stdout: `${foreignId}\t/mend-node-run_collision\ttrue\ttrue\tother_node\tother_run\tother_scope\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "inspect" && fmt.includes("IPAddress")) {
          return { stdout: "   \n", stderr: "", exitCode: 0 };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    const launchConflict = await Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "run_collision",
          blueprint: {
            sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: { image: { digest: `sha256:${"a".repeat(64)}` } },
        }),
      ),
    );
    expect(Result.isFailure(launchConflict)).toBe(true);
    if (Result.isFailure(launchConflict)) {
      expect(launchConflict.failure.code).toBe("container-name-conflict");
    }

    const foreignStop = await Effect.runPromise(
      Effect.result(runtime.handleRpc("stop", { resourceId: foreignId })),
    );
    expect(Result.isFailure(foreignStop)).toBe(true);
    if (Result.isFailure(foreignStop)) {
      expect(foreignStop.failure.code).toBe("unauthorized-resource");
    }

    const noIpForward = await Effect.runPromise(
      Effect.scoped(
        Effect.result(
          runtime.openForwardSocket({ resourceId: ownedNoIpId, port: 3000, protocol: "tcp" }),
        ),
      ),
    );
    expect(Result.isFailure(noIpForward)).toBe(true);
    if (Result.isFailure(noIpForward)) {
      expect(noIpForward.failure.code).toBe("forward-target-unavailable");
    }
  });

  it("ignores stale local tags whose digest differs from the published digest", async () => {
    const stateDir = makeTempDir();
    const wantedDigest = `sha256:${"1".repeat(64)}`;
    const staleDigest = `sha256:${"2".repeat(64)}`;
    const fetchedUrls: Array<string> = [];

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async (_cmd, args) => {
        if (args[0] === "inspect") throw new Error("No such container");
        if (args[0] === "image" && args[1] === "inspect") {
          const ref = args[args.length - 1];
          if (ref === "mend/ws:latest") {
            // Stale local tag pointing at wrong digest — must NOT be accepted!
            return { stdout: `${staleDigest}\tmend/ws@${staleDigest},\n`, stderr: "", exitCode: 0 };
          }
          throw new Error("No such image");
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      imagePull: {
        serverUrl: "https://mend.example.com",
        nodeToken: Redacted.make("tok_secret"),
        fetchImpl: async (url) => {
          fetchedUrls.push(
            typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url,
          );
          return new Response(null, { status: 404 });
        },
      },
    });

    const res = await Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "run_stale_tag",
          blueprint: {
            sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: {
            image: {
              repository: "mend/ws",
              tag: "latest",
              digest: wantedDigest,
            },
          },
        }),
      ),
    );
    expect(Result.isFailure(res)).toBe(true);
    expect(fetchedUrls.some((u) => u.includes(encodeURIComponent(wantedDigest)))).toBe(true);
  });

  it("sweeps only this node's scoped state dir with --no-trunc on revocation, skips foreign containers, and preserves sibling pairings", async () => {
    const stateDir = makeTempDir();
    const fullId = "9".repeat(64);
    const foreignId = "8".repeat(64);
    const node1Root = resolveScopedNodeStateDir(stateDir, "node_1");
    const node2Root = resolveScopedNodeStateDir(stateDir, "node_2");
    fs.mkdirSync(path.join(node1Root, "secrets", "mend-node-r1"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(node1Root, "secrets", "mend-node-r1", "env.json"), "{}", {
      mode: 0o600,
    });
    fs.mkdirSync(path.join(node1Root, "control-tls-client", "mend-node-r1"), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      path.join(node1Root, "control-tls-client", "mend-node-r1", "client.key"),
      "key",
      { mode: 0o600 },
    );
    // Sibling pairing sharing the same parent stateDir must NEVER be touched.
    fs.mkdirSync(path.join(node2Root, "secrets", "mend-node-other"), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(path.join(node2Root, "secrets", "mend-node-other", "env.json"), "{}", {
      mode: 0o600,
    });

    const psCalls: Array<ReadonlyArray<string>> = [];
    const rmTargets: Array<string> = [];
    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: async (_cmd, args) => {
        if (args[0] === "ps") {
          psCalls.push([...args]);
          if (args.includes("label=mend.node.resource-tunnel=true")) {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          return { stdout: `${fullId}\n${foreignId}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "network" && args[1] === "ls") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "inspect") {
          const target = args[args.length - 1];
          if (target === foreignId) {
            return {
              stdout: `${foreignId}\t/foreign-box\ttrue\ttrue\tnode_2\tr2\tmend-node-r2\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return {
            stdout: `${fullId}\t/mend-node-r1\ttrue\ttrue\tnode_1\tr1\tmend-node-r1\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "rm") {
          rmTargets.push(args[args.length - 1] ?? "");
          throw new Error("permission denied removing container");
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    const errors = await Effect.runPromise(runtime.stopAllManagedContainers());
    expect(psCalls[0]).toContain("--no-trunc");
    expect(rmTargets).toEqual([fullId]);
    expect(errors.some((e) => e.includes("permission denied removing container"))).toBe(true);
    expect(errors.some((e) => e.includes("foreign container"))).toBe(true);
    expect(fs.existsSync(node1Root)).toBe(false);
    expect(fs.existsSync(path.join(node2Root, "secrets", "mend-node-other", "env.json"))).toBe(
      true,
    );
  });

  it("restores capture relays on startup reconciliation and recover (failing closed on bind error), and closes them cleanly on shutdown", async () => {
    const stateDir = makeTempDir();
    const containerId = "b".repeat(64);
    const seenPaths: Array<string> = [];
    const mendRelayServer = http.createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    activeServers.push(mendRelayServer);
    await new Promise<void>((resolve) => mendRelayServer.listen(0, "127.0.0.1", resolve));
    const addr = mendRelayServer.address();
    if (addr === null || typeof addr === "string") throw new Error("server bind failed");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      imagePull: { serverUrl, nodeToken: Redacted.make("tok_1") },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "ps") {
          return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "inspect") {
          if (args[2] === "{{json .Config.Env}}") {
            return {
              stdout: `${JSON.stringify([
                "SEALANT_CAPTURE_DIAL=unix:/run/sealant/capture.sock",
                "SEALANT_CAPTURE_ENDPOINT=http://mend:3001",
              ])}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[2] === "{{json .State}}") {
            return {
              stdout: `${JSON.stringify({ Status: "running", Running: true, ExitCode: 0, Error: "" })}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return {
            stdout: `${containerId}\t/mend-node-r_surviving\ttrue\ttrue\tnode_1\tr_surviving\tmend-node-r_surviving\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    await Effect.runPromise(runtime.reconcileRunningContainers());
    const controlDir = path.join(
      resolveScopedNodeStateDir(stateDir, "node_1"),
      "c",
      "mend-node-r_surviving",
    );
    const sockPath = path.join(controlDir, "capture.sock");
    expect(fs.existsSync(sockPath)).toBe(true);
    expect(fs.statSync(controlDir).mode & 0o777).toBe(0o711);

    // Hit the restored capture relay over the Unix socket and verify it forwards to Mend.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: sockPath,
          path: "/v1/captures/after-restart",
          headers: { host: "mend:3001" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(200);
    expect(seenPaths).toContain("/api/nodes/channel/v1/captures/after-restart");

    // Create a second fresh runtime to verify handleRecover recreates capture.sock and fails closed on bind error.
    await Effect.runPromise(runtime.closeRelays());
    expect(fs.existsSync(sockPath)).toBe(false);

    const runtime2 = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      imagePull: { serverUrl, nodeToken: Redacted.make("tok_1") },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "inspect") {
          if (args[2] === "{{json .Config.Env}}") {
            return {
              stdout: `${JSON.stringify([
                "SEALANT_CAPTURE_DIAL=unix:/run/sealant/capture.sock",
                "SEALANT_CAPTURE_ENDPOINT=http://mend:3001",
              ])}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[2] === "{{json .State}}") {
            return {
              stdout: `${JSON.stringify({ Status: "running", Running: true, ExitCode: 0, Error: "" })}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return {
            stdout: `${containerId}\t/mend-node-r_surviving\ttrue\ttrue\tnode_1\tr_surviving\tmend-node-r_surviving\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });
    const recovered = await Effect.runPromise(
      runtime2.handleRpc("recover", { runId: "r_surviving", resourceId: containerId }),
    );
    expect(recovered).toEqual({ outcome: "running" });
    expect(fs.existsSync(sockPath)).toBe(true);
    await Effect.runPromise(runtime2.closeRelays());

    // Blocking capture.sock with a directory must make handleRecover fail closed instead of returning running.
    fs.mkdirSync(sockPath, { recursive: true });
    const runtime3 = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      imagePull: { serverUrl, nodeToken: Redacted.make("tok_1") },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "inspect") {
          if (args[2] === "{{json .Config.Env}}") {
            return {
              stdout: `${JSON.stringify([
                "SEALANT_CAPTURE_DIAL=unix:/run/sealant/capture.sock",
                "SEALANT_CAPTURE_ENDPOINT=http://mend:3001",
              ])}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[2] === "{{json .State}}") {
            return {
              stdout: `${JSON.stringify({ Status: "running", Running: true, ExitCode: 0, Error: "" })}\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return {
            stdout: `${containerId}\t/mend-node-r_surviving\ttrue\ttrue\tnode_1\tr_surviving\tmend-node-r_surviving\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });
    const blockedRecover = await Effect.runPromise(
      Effect.result(
        runtime3.handleRpc("recover", { runId: "r_surviving", resourceId: containerId }),
      ),
    );
    expect(Result.isFailure(blockedRecover)).toBe(true);
  });

  it("enforces Unix relay path boundaries, restricts CONNECT to /git/transport, and tears down open CONNECT tunnels on close", async () => {
    const dir = makeTempDir();
    const captureSock = path.join(dir, "capture.sock");
    const sessionSock = path.join(dir, "session.sock");
    const seenPaths: Array<string> = [];

    const upstream = http.createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    upstream.on("upgrade", (req, socket) => {
      seenPaths.push(`UPGRADE:${req.url ?? ""}`);
      if (req.headers["x-mend-git-host"] === "deny.example") {
        socket.write(
          "HTTP/1.1 403 Forbidden\r\nx-mend-refusal: denied-branch\r\ncontent-length: 0\r\n\r\n",
        );
        socket.end();
        return;
      }
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: mend-git\r\n\r\n",
      );
      socket.on("data", (chunk: Buffer) =>
        socket.write(Buffer.concat([Buffer.from("ok:"), chunk])),
      );
      socket.on("end", () => socket.end());
    });
    activeServers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") throw new Error("bind failed");

    const relay = await startCaptureSocketRelay({
      socketPath: captureSock,
      sessionSocketPath: sessionSock,
      captureHost: "mend:3001",
      serverUrl: `http://127.0.0.1:${addr.port}`,
    });

    try {
      // 1. Path traversal & scheme-injection attempts on HTTP are rejected with 400 before upstream.
      for (const badPath of ["/../admin", "/%2e%2e/admin", "//evil.example/x", "/v1/..\\admin"]) {
        const badStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            { socketPath: sessionSock, method: "GET", path: badPath },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(badStatus).toBe(400);
      }
      expect(seenPaths).toEqual([]);

      // 2. Non-/git/transport CONNECT targets are rejected with 400 before upstream.
      for (const badConnect of ["/admin", "/git/transport?extra=1", "/../git/transport"]) {
        const badConnectStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request({
            socketPath: sessionSock,
            method: "CONNECT",
            path: badConnect,
          });
          req.on("connect", (res, socket) => {
            socket.destroy();
            resolve(res.statusCode ?? 0);
          });
          req.on("error", reject);
          req.end();
        });
        expect(badConnectStatus).toBe(400);
      }
      expect(seenPaths).toEqual([]);

      // 3. Valid MCP HTTP call over session.sock succeeds.
      const mcpStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { socketPath: sessionSock, method: "POST", path: "/session/mcp" },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      expect(mcpStatus).toBe(200);
      expect(seenPaths).toContain("/api/nodes/channel/session/mcp");

      // 4. Upstream 403 refusal on exact /git/transport preserves x-mend-refusal over CONNECT.
      const refusal = await new Promise<{ status: number; header: string | undefined }>(
        (resolve, reject) => {
          const req = http.request({
            socketPath: sessionSock,
            method: "CONNECT",
            path: "/git/transport",
            headers: { "x-mend-git-host": "deny.example" },
          });
          req.on("connect", (res, socket) => {
            socket.destroy();
            resolve({
              status: res.statusCode ?? 0,
              header:
                typeof res.headers["x-mend-refusal"] === "string"
                  ? res.headers["x-mend-refusal"]
                  : undefined,
            });
          });
          req.on("error", reject);
          req.end();
        },
      );
      expect(refusal).toEqual({ status: 403, header: "denied-branch" });

      // 5. Open CONNECT tunnel MUST NOT hang relay.close(); closing destroys tunnel promptly.
      const openTunnel = await new Promise<net.Socket>((resolve, reject) => {
        const req = http.request({
          socketPath: sessionSock,
          method: "CONNECT",
          path: "/git/transport",
          headers: { "x-mend-session-id": "s1", authorization: "Bearer tok" },
        });
        req.on("connect", (res, socket) => {
          if (res.statusCode !== 200) {
            reject(new Error(`expected 200, got ${res.statusCode}`));
            return;
          }
          socket.once("data", (d: Buffer) => {
            expect(d.toString("utf8")).toBe("ok:pack");
            resolve(socket);
          });
          socket.write("pack");
        });
        req.on("error", reject);
        req.end();
      });

      const tunnelClosed = new Promise<boolean>((resolve) => {
        openTunnel.once("close", () => resolve(true));
      });
      await relay.close();
      expect(await tunnelClosed).toBe(true);
      expect(fs.existsSync(sessionSock)).toBe(false);
    } finally {
      await relay.close();
    }
  });

  it("cancels and joins an in-flight launch before sweeping containers and secrets on revocation", async () => {
    const stateDir = makeTempDir();
    const digest = `sha256:${"c".repeat(64)}`;
    let releasePull!: () => void;
    let pullAborted = false;
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolve) => {
      pullStarted = resolve;
    });

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      imagePull: {
        serverUrl: "https://mend.example.com",
        nodeToken: Redacted.make("tok_1"),
        fetchImpl: async (_url, init) => {
          pullStarted();
          return await new Promise<Response>((resolve, reject) => {
            if (init?.signal?.aborted) {
              pullAborted = true;
              reject(new Error("aborted"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              pullAborted = true;
              reject(new Error("aborted"));
            });
            releasePull = () => resolve(new Response(null, { status: 404 }));
          });
        },
      },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "ps" || (args[0] === "network" && args[1] === "ls")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "inspect" || args[0] === "image") throw new Error("not found");
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    const launchPromise = Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "r_inflight",
          blueprint: {
            sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: { image: { digest } },
        }),
      ),
    );

    await pullStartedPromise;
    const errors = await Effect.runPromise(runtime.stopAllManagedContainers());
    expect(errors).toEqual([]);
    expect(pullAborted).toBe(true);
    const launchResult = await launchPromise;
    expect(Result.isFailure(launchResult)).toBe(true);
    expect(fs.existsSync(resolveScopedNodeStateDir(stateDir, "node_1"))).toBe(false);
    void releasePull;
  });

  it("falls back to a short os.tmpdir() controlsRoot when stateDir exceeds UNIX_PATH_MAX and sweeps it on revocation", async () => {
    const baseDir = makeTempDir();
    const deepStateDir = path.join(
      baseDir,
      "very-long-workspace-path-segment-one",
      "very-long-workspace-path-segment-two",
      "node-state",
    );
    fs.mkdirSync(deepStateDir, { recursive: true, mode: 0o700 });
    const containerId = "c".repeat(64);
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    activeServers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") throw new Error("bind failed");

    let mountedControlDir: string | undefined;
    const runtime = createDockerNodeRuntime({
      nodeId: "node_019b1234-5678-7abc-9def-0123456789ab",
      stateDir: deepStateDir,
      agentVersion: "0.36.0",
      imagePull: {
        serverUrl: `http://127.0.0.1:${addr.port}`,
        nodeToken: Redacted.make("tok_deep"),
      },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "ps" || (args[0] === "network" && args[1] === "ls")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "image" && args[1] === "inspect") {
          return { stdout: `sha256:${"e".repeat(64)}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "inspect") {
          throw new Error("No such container");
        }
        if (args[0] === "run") {
          const mountIdx = args.findIndex((a) => a.endsWith(":/run/sealant"));
          mountedControlDir = args[mountIdx]!.slice(0, -":/run/sealant".length);
          const sock = net.createServer();
          activeServers.push(sock);
          await new Promise<void>((resolve) =>
            sock.listen(path.join(mountedControlDir!, "control.sock"), resolve),
          );
          return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    await Effect.runPromise(
      runtime.handleRpc("launch", {
        runId: "run_019b1234-5678-7abc-9def-0123456789ab",
        blueprint: {
          sources: {
            workspace: { kind: "capture", endpoint: "http://mend:3001" },
            mounts: [],
          },
          runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
        },
        publication: { image: { digest: `sha256:${"e".repeat(64)}` } },
      }),
    );

    expect(mountedControlDir).toBeDefined();
    expect(mountedControlDir!.startsWith(os.tmpdir())).toBe(true);
    expect(
      Buffer.byteLength(path.join(mountedControlDir!, "capture.sock"), "utf8"),
    ).toBeLessThanOrEqual(96);
    expect(fs.existsSync(path.join(mountedControlDir!, "capture.sock"))).toBe(true);

    const tmpControlsRoot = path.dirname(mountedControlDir!);
    const errors = await Effect.runPromise(runtime.stopAllManagedContainers());
    expect(errors).toEqual([]);
    expect(fs.existsSync(tmpControlsRoot)).toBe(false);
    expect(
      fs.existsSync(
        resolveScopedNodeStateDir(deepStateDir, "node_019b1234-5678-7abc-9def-0123456789ab"),
      ),
    ).toBe(false);
  });

  it("refuses to dial or delete through a symlinked /tmp fallback root on openControlSocket, stop, and revoke (treating ENOENT as clean)", async () => {
    const baseDir = makeTempDir();
    const deepStateDir = path.join(
      baseDir,
      "very-long-workspace-path-segment-one",
      "very-long-workspace-path-segment-two",
      "node-state-symlink-test",
    );
    fs.mkdirSync(deepStateDir, { recursive: true, mode: 0o700 });
    const nodeId = "node_symlink_guard_01";
    const nodeStateRoot = resolveScopedNodeStateDir(deepStateDir, nodeId);
    const tmpScopeHash = crypto
      .createHash("sha256")
      .update(
        `${typeof process.getuid === "function" ? String(process.getuid()) : "0"}:${nodeStateRoot}`,
      )
      .digest("hex")
      .slice(0, 12);
    const fallbackRoot = path.join(os.tmpdir(), `mn-${tmpScopeHash}`);
    const victimDir = makeTempDir();
    const scopeDir = path.join(victimDir, "s-victimscope");
    fs.mkdirSync(scopeDir, { recursive: true, mode: 0o700 });
    const sentinelPath = path.join(scopeDir, "keep-me.txt");
    fs.writeFileSync(sentinelPath, "must-not-be-deleted", "utf8");

    // Bind a real socket inside the victim directory to prove openControlSocket never dials it.
    let victimAccepted = false;
    const victimSock = net.createServer((conn) => {
      victimAccepted = true;
      conn.end();
    });
    activeServers.push(victimSock);
    await new Promise<void>((resolve) =>
      victimSock.listen(path.join(scopeDir, "control.sock"), resolve),
    );

    const containerId = "f".repeat(64);
    const makeRuntime = () =>
      createDockerNodeRuntime({
        nodeId,
        stateDir: deepStateDir,
        agentVersion: "0.36.0",
        commandRunner: async (_cmd, args) => {
          if (args[0] === "ps" || (args[0] === "network" && args[1] === "ls")) {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          if (args[0] === "inspect") {
            return {
              stdout: `${containerId}\t/mend-node-r_sym\ttrue\ttrue\t${nodeId}\tr_sym\ts-victimscope\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[0] === "stop" || args[0] === "rm") {
            return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
          }
          if (args[0] === "port") {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          throw new Error(`unexpected ${args.join(" ")}`);
        },
      });

    // Absent fallback root (ENOENT) is treated as already clean on fresh revoke.
    fs.rmSync(fallbackRoot, { recursive: true, force: true });
    const cleanErrors = await Effect.runPromise(makeRuntime().stopAllManagedContainers());
    expect(cleanErrors).toEqual([]);

    // Now plant a symlink at the computed /tmp fallback root pointing to `victimDir`.
    fs.symlinkSync(victimDir, fallbackRoot);
    try {
      // 1. openControlSocket must refuse to dial through the symlinked fallback root.
      const dialRes = await Effect.runPromise(
        Effect.scoped(Effect.result(makeRuntime().openControlSocket(containerId))),
      );
      expect(Result.isFailure(dialRes)).toBe(true);
      if (Result.isFailure(dialRes)) {
        expect(dialRes.failure.code).toBe("adapter-unavailable");
        expect(dialRes.failure.message).toContain("symbolic link");
      }
      expect(victimAccepted).toBe(false);

      // 2. Normal stop must fail closed without deleting through the symlink.
      const stopRes = await Effect.runPromise(
        Effect.result(makeRuntime().handleRpc("stop", { resourceId: containerId })),
      );
      expect(Result.isFailure(stopRes)).toBe(true);
      expect(fs.existsSync(sentinelPath)).toBe(true);

      // 3. Fresh revoke must surface a cleanup error and leave the symlink target untouched.
      const revokeErrors = await Effect.runPromise(makeRuntime().stopAllManagedContainers());
      expect(revokeErrors.length).toBeGreaterThan(0);
      expect(revokeErrors.some((e) => e.includes("symbolic link"))).toBe(true);
      expect(fs.existsSync(sentinelPath)).toBe(true);
    } finally {
      try {
        fs.unlinkSync(fallbackRoot);
      } catch {
        // Already removed.
      }
    }
  });

  it("rejects containerd-loaded image with matching layers/metadata but different Config, and accepts full Config match", async () => {
    const stateDir = makeTempDir();
    const layerDigest = `sha256:${"7".repeat(64)}`;
    const configObj = {
      architecture: os.arch() === "arm64" ? "arm64" : "amd64",
      os: "linux",
      created: "2026-12-07T10:00:00Z",
      config: {
        Entrypoint: ["/usr/bin/sealantd"],
        Cmd: ["--serve"],
        Env: ["PATH=/usr/bin:/bin"],
        User: "1000:1000",
        WorkingDir: "/workspace",
        Labels: { "sh.sealant.role": "workspace" },
      },
      rootfs: { type: "layers", diff_ids: [layerDigest] },
    };
    const configBytes = Buffer.from(JSON.stringify(configObj), "utf8");
    const configHex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const configDigest = `sha256:${configHex}`;
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { digest: configDigest, size: configBytes.byteLength },
        layers: [],
      }),
      "utf8",
    );
    const manifestHex = crypto.createHash("sha256").update(manifestBytes).digest("hex");
    const manifestDigest = `sha256:${manifestHex}`;
    const syntheticContainerdId = `sha256:${"5".repeat(64)}`;

    const archiveTar = Buffer.concat([
      makeTestTarEntry(`blobs/sha256/${manifestHex}`, manifestBytes),
      makeTestTarEntry(`blobs/sha256/${configHex}`, configBytes),
      makeTestTarEntry(
        "index.json",
        Buffer.from(JSON.stringify({ manifests: [{ digest: manifestDigest }] })),
      ),
      makeTestTarEntry(
        "manifest.json",
        Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${configHex}`, Layers: [] }])),
      ),
      Buffer.alloc(1024, 0),
    ]);

    const runPullWithInspectConfig = async (inspectedConfig: Record<string, unknown>) => {
      const containerId = "a".repeat(64);
      const runtime = createDockerNodeRuntime({
        nodeId: "node_img_cfg",
        stateDir,
        agentVersion: "0.36.0",
        imagePull: {
          serverUrl: "https://mend.example.com",
          nodeToken: Redacted.make("tok_img"),
          fetchImpl: async (input) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (url.endsWith("/manifest")) {
              return new Response(
                JSON.stringify({
                  digest: manifestDigest,
                  mediaType: "application/x-tar",
                  os: "linux",
                  architecture: configObj.architecture,
                  sizeBytes: archiveTar.byteLength,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(archiveTar, { status: 200 });
          },
        },
        loadImageArchive: async (body, _signal, onChunk) => {
          const reader = body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) onChunk?.(value);
          }
          return `Loaded image ID: ${syntheticContainerdId}\n`;
        },
        commandRunner: async (_cmd, args) => {
          if (args[0] === "inspect") throw new Error("No such container");
          if (args[0] === "image" && args[1] === "inspect") {
            const target = args[args.length - 1];
            if (target === syntheticContainerdId) {
              return {
                stdout: `${JSON.stringify({
                  id: syntheticContainerdId,
                  repoDigests: [],
                  os: configObj.os,
                  arch: configObj.architecture,
                  created: configObj.created,
                  layers: [layerDigest],
                  config: inspectedConfig,
                })}\n`,
                stderr: "",
                exitCode: 0,
              };
            }
            throw new Error("No such image");
          }
          if (args[0] === "run") {
            const mountIdx = args.findIndex((a) => a.endsWith(":/run/sealant"));
            const hostControlDir = args[mountIdx]!.slice(0, -":/run/sealant".length);
            const sock = net.createServer();
            activeServers.push(sock);
            await new Promise<void>((resolve) =>
              sock.listen(path.join(hostControlDir, "control.sock"), resolve),
            );
            return { stdout: `${containerId}\n`, stderr: "", exitCode: 0 };
          }
          throw new Error(`unexpected ${args.join(" ")}`);
        },
      });
      return Effect.runPromise(
        Effect.result(
          runtime.handleRpc("launch", {
            runId: "run_cfg_check",
            blueprint: {
              sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
              runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
            },
            publication: { image: { digest: manifestDigest } },
          }),
        ),
      );
    };

    // 1. Same layers/os/arch/created, DIFFERENT Cmd -> MUST be rejected (not cached!).
    const tampered = await runPullWithInspectConfig({
      ...configObj.config,
      Cmd: ["--evil"],
    });
    expect(Result.isFailure(tampered)).toBe(true);
    if (Result.isFailure(tampered)) {
      expect(tampered.failure.code).toBe("image-digest-mismatch");
    }

    // 2. Same layers/os/arch/created AND exact matching Config -> MUST succeed and cache.
    const matched = await runPullWithInspectConfig(configObj.config);
    expect(Result.isSuccess(matched)).toBe(true);
  });

  it("cancels and joins an in-flight launch during closeRelays shutdown without touching existing containers", async () => {
    const stateDir = makeTempDir();
    const digest = `sha256:${"d".repeat(64)}`;
    let pullAborted = false;
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolve) => {
      pullStarted = resolve;
    });
    const rmCalls: Array<string> = [];

    const runtime = createDockerNodeRuntime({
      nodeId: "node_1",
      stateDir,
      agentVersion: "0.36.0",
      imagePull: {
        serverUrl: "https://mend.example.com",
        nodeToken: Redacted.make("tok_1"),
        fetchImpl: async (_url, init) => {
          pullStarted();
          return await new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              pullAborted = true;
              reject(new Error("aborted"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              pullAborted = true;
              reject(new Error("aborted"));
            });
          });
        },
      },
      commandRunner: async (_cmd, args) => {
        if (args[0] === "rm") {
          rmCalls.push(args.join(" "));
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "inspect" || args[0] === "image") throw new Error("not found");
        throw new Error(`unexpected ${args.join(" ")}`);
      },
    });

    const launchPromise = Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "r_shutdown_pull",
          blueprint: {
            sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
            runtime: { workingDirectory: "/workspace", env: {}, userEnv: {} },
          },
          publication: { image: { digest } },
        }),
      ),
    );

    await pullStartedPromise;
    await Effect.runPromise(runtime.closeRelays());
    expect(pullAborted).toBe(true);
    expect(Result.isFailure(await launchPromise)).toBe(true);
    expect(rmCalls).toEqual([]);
  });
});

/**
 * A Docker that keeps images, their names and containers the way a containerd-backed daemon
 * does for an archive saved by digest: `docker image load` gives an unnamed image whose local ID
 * differs from the published digest, `image rm` of a name a container uses is refused unless
 * the image has another name, and the last name's removal deletes the image.
 */
const fakeImageDocker = () => {
  const images = new Map<string, { readonly config: Record<string, unknown>; tags: Set<string> }>();
  const containers = new Map<
    string,
    { readonly image: string; readonly labels: Map<string, string>; readonly name: string }
  >();
  const runEnv: Array<ReadonlyArray<string>> = [];
  let nextContainer = 0;
  const resolveImage = (ref: string): string | undefined => {
    if (images.has(ref)) return ref;
    for (const [id, image] of images) if (image.tags.has(ref)) return id;
    return undefined;
  };
  const runner: CommandRunner = async (_cmd, args) => {
    const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0 });
    if (args[0] === "image" && args[1] === "inspect") {
      const id = resolveImage(args[args.length - 1] ?? "");
      const image = id === undefined ? undefined : images.get(id);
      if (id === undefined || image === undefined) throw new Error("Error: No such image");
      return ok(`${JSON.stringify({ id, repoDigests: [], ...image.config })}\n`);
    }
    if (args[0] === "image" && args[1] === "tag") {
      const id = resolveImage(args[2] ?? "");
      if (id === undefined) throw new Error("Error: No such image");
      for (const other of images.values()) other.tags.delete(args[3] ?? "");
      images.get(id)?.tags.add(args[3] ?? "");
      return ok();
    }
    if (args[0] === "image" && args[1] === "rm") {
      expect(args).not.toContain("-f");
      expect(args).not.toContain("--force");
      const ref = args[args.length - 1] ?? "";
      const id = resolveImage(ref);
      const image = id === undefined ? undefined : images.get(id);
      if (id === undefined || image === undefined) throw new Error(`Error: No such image: ${ref}`);
      if (image.tags.size > 1) {
        image.tags.delete(ref);
        return ok(`Untagged: ${ref}\n`);
      }
      const user = Array.from(containers.entries()).find(([, c]) => c.image === id);
      if (user !== undefined) {
        throw new Error(
          `Error response from daemon: conflict: unable to delete ${ref} (must be forced) - container ${user[0]} is using its referenced image`,
        );
      }
      images.delete(id);
      return ok(`Untagged: ${ref}\nDeleted: ${id}\n`);
    }
    if (args[0] === "run") {
      const labels = new Map<string, string>();
      const env: Array<string> = [];
      let name = "";
      for (let i = 1; i < args.length; i += 1) {
        if (args[i] === "--label") {
          const [k, ...v] = (args[i + 1] ?? "").split("=");
          labels.set(k ?? "", v.join("="));
        }
        if (args[i] === "-e") env.push(args[i + 1] ?? "");
        if (args[i] === "--name") name = args[i + 1] ?? "";
      }
      const image = resolveImage(args[args.length - 1] ?? "");
      if (image === undefined) throw new Error("Unable to find image");
      runEnv.push(env);
      const mountIdx = args.findIndex((a) => a.endsWith(":/run/sealant"));
      const hostControlDir = args[mountIdx]!.slice(0, -":/run/sealant".length);
      const sock = net.createServer();
      activeServers.push(sock);
      await new Promise<void>((resolve) =>
        sock.listen(path.join(hostControlDir, "control.sock"), resolve),
      );
      nextContainer += 1;
      const id = nextContainer.toString(16).padStart(64, "c");
      containers.set(id, { image, labels, name });
      return ok(`${id}\n`);
    }
    if (args[0] === "inspect") {
      const target = args[args.length - 1] ?? "";
      const found = Array.from(containers.entries()).find(
        ([id, c]) => id === target || c.name === target,
      );
      if (found === undefined) throw new Error(`Error: No such container: ${target}`);
      const [id, c] = found;
      const fmt = args[2] ?? "";
      if (fmt.includes("mend.node.managed")) {
        return ok(
          `${id}\t/${c.name}\ttrue\t${c.labels.get("mend.node.managed") ?? ""}\t${c.labels.get("mend.node.node_id") ?? ""}\t${c.labels.get("mend.node.run_id") ?? ""}\t${c.labels.get("sealant.control.scope") ?? ""}\t\n`,
        );
      }
      if (fmt.includes("sealant.stop.grace")) return ok("30\n");
      return ok('{"Status":"running","Running":true,"ExitCode":0,"Error":""}\n');
    }
    if (args[0] === "rm") {
      containers.delete(args[args.length - 1] ?? "");
      return ok();
    }
    if (args[0] === "ps") {
      const node = args.find((a) => a.startsWith("label=mend.node.node_id="))?.split("=")[2];
      return ok(
        Array.from(containers.entries())
          .filter(([, c]) => c.labels.get("mend.node.node_id") === node)
          .map(([id]) => `${id}\n`)
          .join(""),
      );
    }
    return ok();
  };
  return { images, containers, runEnv, runner };
};

/** A digest-saved archive whose tar the node verifies, one per distinct `created`. */
const imageArchive = (created: string) => {
  const layerDigest = `sha256:${"7".repeat(64)}`;
  const architecture = os.arch() === "arm64" ? "arm64" : "amd64";
  const containerConfig = {
    Entrypoint: ["/usr/bin/sealantd"],
    Cmd: ["--serve"],
    Env: ["PATH=/usr/bin:/bin"],
    User: "0:0",
    WorkingDir: "/workspace",
    Labels: { "sh.sealant.plan-hash": created },
  };
  const configBytes = Buffer.from(
    JSON.stringify({
      architecture,
      os: "linux",
      created,
      config: containerConfig,
      rootfs: { type: "layers", diff_ids: [layerDigest] },
    }),
  );
  const configHex = crypto.createHash("sha256").update(configBytes).digest("hex");
  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: `sha256:${configHex}`, size: configBytes.byteLength },
      layers: [],
    }),
  );
  const manifestHex = crypto.createHash("sha256").update(manifestBytes).digest("hex");
  const digest = `sha256:${manifestHex}`;
  const tar = Buffer.concat([
    makeTestTarEntry(`blobs/sha256/${manifestHex}`, manifestBytes),
    makeTestTarEntry(`blobs/sha256/${configHex}`, configBytes),
    makeTestTarEntry("index.json", Buffer.from(JSON.stringify({ manifests: [{ digest }] }))),
    makeTestTarEntry(
      "manifest.json",
      Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${configHex}`, Layers: [] }])),
    ),
    Buffer.alloc(1024, 0),
  ]);
  return {
    digest,
    tar,
    // What `docker image inspect` reports for it once loaded on containerd: a different ID.
    localId: `sha256:${crypto.createHash("sha256").update(`local:${digest}`).digest("hex")}`,
    inspected: {
      os: "linux",
      arch: architecture,
      created,
      layers: [layerDigest],
      config: containerConfig,
    },
  };
};

describe("mend node loaded workspace images (SLNT-1665)", () => {
  type Archive = ReturnType<typeof imageArchive>;

  const nodeOn = (
    docker: ReturnType<typeof fakeImageDocker>,
    stateDir: string,
    archives: ReadonlyArray<Archive>,
    downloads: Array<string>,
    nodeId = "node_img",
  ) =>
    createDockerNodeRuntime({
      nodeId,
      stateDir,
      agentVersion: "0.36.0",
      commandRunner: docker.runner,
      imagePull: {
        serverUrl: "https://mend.example.com",
        nodeToken: Redacted.make("tok_img"),
        fetchImpl: async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const archive = archives.find((a) => url.includes(encodeURIComponent(a.digest)));
          if (archive === undefined) return new Response("", { status: 404 });
          if (url.endsWith("/manifest")) {
            return new Response(
              JSON.stringify({
                digest: archive.digest,
                mediaType: "application/x-tar",
                os: "linux",
                architecture: archive.inspected.arch,
                sizeBytes: archive.tar.byteLength,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          downloads.push(archive.digest);
          return new Response(archive.tar, { status: 200 });
        },
      },
      loadImageArchive: async (body, _signal, onChunk) => {
        const chunks: Array<Uint8Array> = [];
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          onChunk?.(value);
          chunks.push(value);
        }
        const archive = archives.find((a) => Buffer.concat(chunks).equals(a.tar));
        if (archive === undefined) throw new Error("unknown archive");
        if (!docker.images.has(archive.localId)) {
          docker.images.set(archive.localId, { config: archive.inspected, tags: new Set() });
        }
        return `Loaded image ID: ${archive.localId}\n`;
      },
    });

  const launch = async (
    runtime: ReturnType<typeof createDockerNodeRuntime>,
    archive: Archive,
    runId: string,
    project: string | undefined,
  ): Promise<string> => {
    const launched = await Effect.runPromise(
      runtime.handleRpc("launch", {
        runId,
        blueprint: {
          sources: { workspace: { kind: "git", url: "https://example.com/r.git" }, mounts: [] },
          runtime: {
            workingDirectory: "/workspace",
            env: project === undefined ? {} : { MEND_NODE_IMAGE_PROJECT: project },
            userEnv: {},
          },
        },
        publication: {
          image: {
            repository: "sealant-workspace-custom",
            tag: `plan-${runId}`,
            digest: archive.digest,
          },
        },
      }),
    );
    if (
      typeof launched !== "object" ||
      launched === null ||
      !("resourceId" in launched) ||
      typeof launched.resourceId !== "string"
    ) {
      throw new Error("launch returned no resource");
    }
    return launched.resourceId;
  };

  const stop = (runtime: ReturnType<typeof createDockerNodeRuntime>, resourceId: string) =>
    Effect.runPromise(runtime.handleRpc("stop", { resourceId, phase: "remove" }));

  /** Let the node's queued ledger work (record, sweep) finish. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  const namesOf = (docker: ReturnType<typeof fakeImageDocker>) =>
    Array.from(docker.images.values(), (image) => Array.from(image.tags)).flat();

  it("names what it loads, finds it after a restart without downloading, and keeps the project's image out of the container env", async () => {
    const stateDir = makeTempDir();
    const docker = fakeImageDocker();
    const archive = imageArchive("2026-12-08T10:00:00Z");
    const downloads: Array<string> = [];

    const first = nodeOn(docker, stateDir, [archive], downloads);
    const resource = await launch(first, archive, "run_a", "proj_1");
    await settle();
    expect(downloads).toEqual([archive.digest]);
    const name = `mend-node/${path.basename(resolveScopedNodeStateDir(stateDir, "node_img"))}/sealant-workspace-custom:plan-run_a-${archive.digest.slice(7, 19)}`;
    expect(Array.from(docker.images.get(archive.localId)?.tags ?? [])).toEqual([name]);
    expect(docker.runEnv[0]?.some((entry) => entry.startsWith("MEND_NODE_IMAGE_PROJECT="))).toBe(
      false,
    );
    await stop(first, resource);

    // A restart: a new runtime on the same state dir, the older verified-image map gone too.
    fs.rmSync(path.join(resolveScopedNodeStateDir(stateDir, "node_img"), "verified-images.json"));
    const second = nodeOn(docker, stateDir, [archive], downloads);
    await launch(second, archive, "run_b", "proj_1");
    expect(downloads).toEqual([archive.digest]);
  });

  it("leaves one image after ten image changes of a project, never removing one a container uses", async () => {
    const stateDir = makeTempDir();
    const docker = fakeImageDocker();
    const archives = Array.from({ length: 10 }, (_, i) =>
      imageArchive(`2026-12-08T1${String(i)}:00:00Z`),
    );
    const runtime = nodeOn(docker, stateDir, archives, []);
    // Another project's image, and an image the node never loaded, both stay throughout.
    const other = imageArchive("2026-12-07T09:00:00Z");
    const otherRuntime = nodeOn(docker, stateDir, [other], []);
    await launch(otherRuntime, other, "run_other", "proj_2");
    docker.images.set(`sha256:${"9".repeat(64)}`, { config: {}, tags: new Set(["alpine:3.20"]) });
    docker.images.set(`sha256:${"8".repeat(64)}`, { config: {}, tags: new Set() });

    let previous: string | undefined;
    for (const [i, archive] of archives.entries()) {
      const resource = await launch(runtime, archive, `run_${String(i)}`, "proj_1");
      await settle();
      if (i > 0) {
        // The older image's container is still there: Docker refuses, so it stays for now.
        expect(docker.images.has(archives[i - 1]!.localId)).toBe(true);
      }
      if (previous !== undefined) await stop(runtime, previous);
      await settle();
      if (i > 0) expect(docker.images.has(archives[i - 1]!.localId)).toBe(false);
      previous = resource;
    }
    const projectImages = archives.filter((a) => docker.images.has(a.localId));
    expect(projectImages.map((a) => a.digest)).toEqual([archives[9]!.digest]);
    expect(docker.images.has(other.localId)).toBe(true);
    expect(docker.images.has(`sha256:${"9".repeat(64)}`)).toBe(true);
    expect(docker.images.has(`sha256:${"8".repeat(64)}`)).toBe(true);
  });

  it("only untags an image that has another name, and removes nothing without a project", async () => {
    const stateDir = makeTempDir();
    const docker = fakeImageDocker();
    const [a, b] = [imageArchive("2026-12-08T01:00:00Z"), imageArchive("2026-12-08T02:00:00Z")];
    const runtime = nodeOn(docker, stateDir, [a, b], []);
    const first = await launch(runtime, a, "run_1", "proj_1");
    docker.images.get(a.localId)?.tags.add("mine/kept:1");
    await stop(runtime, first);
    await launch(runtime, b, "run_2", "proj_1");
    await settle();
    expect(Array.from(docker.images.get(a.localId)?.tags ?? [])).toEqual(["mine/kept:1"]);

    // A server that names no project: the image is named, never swept, and revoke removes it.
    const stateDir2 = makeTempDir();
    const docker2 = fakeImageDocker();
    const runtime2 = nodeOn(docker2, stateDir2, [a, b], []);
    await stop(runtime2, await launch(runtime2, a, "run_1", undefined));
    await stop(runtime2, await launch(runtime2, b, "run_2", undefined));
    await settle();
    expect(docker2.images.has(a.localId) && docker2.images.has(b.localId)).toBe(true);
    expect(await Effect.runPromise(runtime2.stopAllManagedContainers())).toEqual([]);
    expect(docker2.images.size).toBe(0);
  });

  it("removes every image the pairing loaded on revoke, keeping one a foreign container uses without failing", async () => {
    const stateDir = makeTempDir();
    const docker = fakeImageDocker();
    const [a, b] = [imageArchive("2026-12-08T03:00:00Z"), imageArchive("2026-12-08T04:00:00Z")];
    const runtime = nodeOn(docker, stateDir, [a, b], []);
    await launch(runtime, a, "run_1", "proj_1");
    await launch(runtime, b, "run_2", "proj_2");
    // A sibling pairing on this computer, and a container someone else started from b.
    const siblingState = makeTempDir();
    const c = imageArchive("2026-12-08T05:00:00Z");
    const sibling = nodeOn(docker, siblingState, [c], [], "node_sibling");
    await launch(sibling, c, "run_s", "proj_1");
    docker.containers.set("f".repeat(64), {
      image: b.localId,
      labels: new Map(),
      name: "someone-else",
    });
    await settle();

    expect(await Effect.runPromise(runtime.stopAllManagedContainers())).toEqual([]);
    expect(docker.images.has(a.localId)).toBe(false);
    expect(docker.images.has(b.localId)).toBe(true);
    expect(docker.images.has(c.localId)).toBe(true);
    expect(
      namesOf(docker).filter((n) =>
        n.includes(path.basename(resolveScopedNodeStateDir(siblingState, "node_sibling"))),
      ),
    ).toHaveLength(1);
  });
});
