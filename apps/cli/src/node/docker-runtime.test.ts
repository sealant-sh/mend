import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";

import { Effect, Redacted, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";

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
      controlScope: "mend-node-run_42",
    });

    const runCall = recordedCalls.find((c) => c.args[0] === "run");
    expect(runCall).toBeDefined();
    // Secret value NEVER appears in docker run argv!
    expect(runCall!.args.join(" ")).not.toContain(captureSecret);
    expect(runCall!.args).toContain("SEALANT_SECRET_ENV_FILE=/run/sealant/secrets/env.json");
    expect(runCall!.args).toContain("SEALANT_CAPTURE_ENDPOINT=http://host.docker.internal:23107");
    expect(runCall!.args).toContain("MEND_SESSION_ENDPOINT=http://host.docker.internal:23107");
    expect(runCall!.args).toContain("SEALANT_CAPTURE_LAUNCH_ID=launch_42");
    expect(runCall!.args).toContain("SEALANT_HARNESS_LAUNCH_COMMAND=codex");

    // Verify secret env file was written mode 0600 with the exact capture token.
    const secretFile = path.join(stateDir, "secrets", "mend-node-run_42", "env.json");
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(secretFile, "utf8"))).toEqual({
      SEALANT_CAPTURE_TOKEN: captureSecret,
    });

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
});
