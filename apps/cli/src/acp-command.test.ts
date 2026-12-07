import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { AcpAgent, AcpLogin, CheckoutCapture } from "@mend/acp";
import { CONVERSATION_HARNESSES } from "@mend/domain/workbench";
import { countedCheckout, handoffWorlds } from "@mend/local-git/testing";
import { ConfigProvider, Effect, Layer, Sink, Stream } from "effect";
import { HttpClient } from "effect/http";
import * as Stdio from "effect/Stdio";

import {
  ACP_HARNESSES,
  acpProcessLayer,
  loginOf,
  parseAcpArguments,
  statusResult,
  writeStatus,
} from "./acp-command.ts";

const world = handoffWorlds();

/** A platform with no stdin and no server: the process starts, finds stdin closed, and ends. */
const platform = Layer.mergeAll(
  Stdio.layerTest({ stdin: Stream.empty, stdout: () => Sink.drain }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("no request goes out before a session starts")),
  ),
  NodeFileSystem.layer,
  NodePath.layer,
);

describe("parseAcpArguments", () => {
  it.each([
    [["--client", "bb", "--approvals", "ask"], "ask"],
    [["--approvals", "bypass", "--with", "codex"], "bypass"],
    [["--client", "paseo"], null],
    // bb launches with `--approvals bypass` and appends its permission mode's flag: the last wins.
    [["--approvals", "bypass", "--client", "bb", "--approvals", "ask"], "ask"],
  ] as const)("mend acp %j pins Ask before acting to %s", (args, approvals) => {
    expect(parseAcpArguments(args)).toMatchObject({ _tag: "Serve", approvals });
  });

  it("refuses an --approvals value it does not know", () => {
    expect(parseAcpArguments(["--approvals", "always"])._tag).toBe("Invalid");
  });
});

describe("acpProcessLayer", () => {
  it.effect("builds the whole mend acp process, which ends when stdin closes", () =>
    Effect.gen(function* () {
      const agent = yield* AcpAgent;
      yield* agent.run;
    }).pipe(
      Effect.provide(
        acpProcessLayer({
          settings: {
            harness: "codex",
            project: null,
            client: null,
            mirror: true,
            threadId: null,
            bb: false,
            approvals: null,
            stateDirectory: "/nonexistent/mend-acp-state",
            version: "0.0.0-test",
          },
          login: Layer.succeed(
            AcpLogin,
            AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
          ),
          capture: CheckoutCapture.layerInProcess,
          platform,
        }),
      ),
    ),
  );

  it.effect(
    "builds the live copy with it: a MEND_ACP_FILE_BYTES that is no number stops the start",
    () =>
      Effect.gen(function* () {
        const exit = yield* Layer.build(
          acpProcessLayer({
            settings: {
              harness: "codex",
              project: null,
              client: null,
              mirror: true,
              threadId: null,
              bb: false,
              stateDirectory: "/nonexistent/mend-acp-state",
              version: "0.0.0-test",
            },
            login: Layer.succeed(
              AcpLogin,
              AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
            ),
            capture: CheckoutCapture.layerInProcess,
            platform,
          }).pipe(
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ MEND_ACP_FILE_BYTES: "lots" })),
            ),
          ),
        ).pipe(Effect.scoped, Effect.exit);
        expect(exit._tag).toBe("Failure");
      }),
  );
});

/** Copy `checkout`, counting the 5 ms ticks this thread ran meanwhile. */
const ticksDuringCapture = (capture: Layer.Layer<CheckoutCapture>, checkout: string) =>
  Effect.gen(function* () {
    const capturer = yield* CheckoutCapture;
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    const captured = yield* capturer
      .capture({
        checkout,
        defaultBranch: "main",
        maxFileBytes: 64 * 1024,
        cutAt: new Date().toISOString(),
      })
      .pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))));
    return { captured, ticks };
  }).pipe(Effect.provide(capture));

describe("mend acp capture-checkout", () => {
  it.live(
    "copies the folder in a child, while this thread keeps running",
    () =>
      Effect.gen(function* () {
        const checkout = countedCheckout(world());
        const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
        const child = yield* ticksDuringCapture(
          CheckoutCapture.layerChild([
            process.execPath,
            "--experimental-strip-types",
            entry,
            "acp",
            "capture-checkout",
          ]),
          checkout,
        );
        expect(child.captured.bundle.byteLength).toBeGreaterThan(0);
        // The child takes far longer than 5 ms to start: this thread ticked through it.
        expect(child.ticks).toBeGreaterThan(0);
        // On this thread git blocks it: not one tick while it ran.
        const here = yield* ticksDuringCapture(CheckoutCapture.layerInProcess, checkout);
        expect(here.captured.bundle.byteLength).toBeGreaterThan(0);
        expect(here.ticks).toBe(0);
      }),
    30_000,
  );
});

describe("mend acp on a closed stdout", () => {
  it.live(
    "ends the connection through its own scope, saying so on stderr, and exits 0",
    () =>
      Effect.promise(async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-epipe-"));
        const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", entry, "acp", "--with", "codex"],
          {
            env: {
              PATH: process.env["PATH"] ?? "",
              HOME: home,
              XDG_CONFIG_HOME: path.join(home, "config"),
              XDG_STATE_HOME: path.join(home, "state"),
              MEND_URL: "http://127.0.0.1:9",
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        // The tool stops reading: its end of the pipe is gone before the agent writes.
        child.stdout.destroy();
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
        );
        const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
        fs.rmSync(home, { recursive: true, force: true });
        return { code, stderr };
      }).pipe(
        Effect.map(({ code, stderr }) => {
          expect(stderr).toContain("mend acp could not write to stdout");
          expect(code).toBe(0);
        }),
      ),
    30_000,
  );
});

describe("loginOf", () => {
  it.effect("reads an empty token as no token", () =>
    Effect.gen(function* () {
      const login = yield* AcpLogin;
      const read = yield* login.read;
      expect(read.token).toBeNull();
    }).pipe(
      Effect.provide(
        loginOf({
          loadLogin: () => ({ url: "http://mend.test", token: "" }),
          login: () => Promise.resolve(),
          version: "0.0.0-test",
        }),
      ),
    ),
  );
});

describe("parseAcpArguments status", () => {
  it("names an ACP session by its id, or a thread by its tool and thread id", () => {
    expect(parseAcpArguments(["status", "mend-acp-1", "--json"])).toEqual({
      _tag: "Status",
      json: true,
      lineCounts: true,
      query: { _tag: "Session", acpSessionId: "mend-acp-1" },
    });
    expect(parseAcpArguments(["status", "--client", "paseo", "--thread", "agent-7"])).toEqual({
      _tag: "Status",
      json: false,
      lineCounts: true,
      query: { _tag: "Thread", client: "paseo", threadId: "agent-7" },
    });
  });

  it("leaves out the line counts with --no-line-counts", () => {
    expect(parseAcpArguments(["status", "mend-acp-1", "--no-line-counts", "--json"])).toMatchObject(
      { _tag: "Status", lineCounts: false },
    );
  });

  it("refuses both ways at once, neither, or half a thread", () => {
    for (const args of [
      ["status", "mend-acp-1", "--client", "paseo", "--thread", "agent-7"],
      ["status", "--json"],
      ["status", "--client", "paseo"],
      ["status", "mend-acp-1", "mend-acp-2"],
    ])
      expect(parseAcpArguments(args), args.join(" ")).toMatchObject({ _tag: "StatusInvalid" });
  });
});

describe("mend acp status output", () => {
  // Synthetic credentials, shaped like Mend's and others', in every field that is someone's text.
  const ACCESS_KEY = "mak_0b6c9a52-8f0e-4e1f-9a43-7d2f1f2c1e11_SynthEticSecret0";
  const DEVICE_TOKEN = "mdt_SynthEticDeviceToken0123";
  const BEARER = "Bearer synthetic.bearer-token_0123";
  const status = {
    state: "attached" as const,
    acpSessionId: "mend-acp-1",
    server: "mend.example.com",
    session: {
      id: "11111111-2222-4333-8444-555555555555",
      title: `deploy with ${ACCESS_KEY}`,
      harness: "codex",
      status: "failed" as const,
      ask: { kind: "question" as const, subject: `Use ${DEVICE_TOKEN}?` },
      failure: `curl -H 'Authorization: ${BEARER}' failed`,
      activity: null,
      turnOpen: false,
    },
    change: null,
    previews: [],
    previewsUnprepared: null,
    services: [
      {
        name: `api-${DEVICE_TOKEN}`,
        state: "reachable",
        url: null,
        reach: "tunnel" as const,
        connect: "mend service connect api",
      },
    ],
    links: { session: "https://mend.example.com/sessions/1", review: null },
    linksReach: "anywhere" as const,
  };

  const printed = (json: boolean) => {
    const out: string[] = [];
    const code = writeStatus(statusResult({ _tag: "Success", success: status }), json, {
      out: (text) => out.push(text),
      err: (text) => out.push(text),
    });
    return { code, text: out.join("") };
  };

  it("never prints a credential, as lines or as JSON", () => {
    for (const json of [false, true]) {
      const { code, text } = printed(json);
      expect(code).toBe(0);
      expect(text).toContain("[redacted]");
      for (const secret of [ACCESS_KEY, DEVICE_TOKEN, "synthetic.bearer-token_0123", "SynthEtic"])
        expect(text, `${json ? "json" : "lines"} leaks ${secret}`).not.toContain(secret);
    }
  });
});

describe("the agents mend acp starts", () => {
  it("are the harnesses Mend runs as a conversation, and only those", () => {
    expect(ACP_HARNESSES).toEqual([...CONVERSATION_HARNESSES]);
    expect(parseAcpArguments(["--with", "codex"])).toMatchObject({
      _tag: "Serve",
      harness: "codex",
    });
    // pi and opencode run only in a terminal: their first prompt would fail, so --with refuses them.
    for (const harness of ["pi", "opencode"])
      expect(parseAcpArguments(["--with", harness])).toMatchObject({
        _tag: "Invalid",
        message: expect.stringContaining(`not "${harness}"`),
      });
  });

  it("lists them for a plugin with mend acp harnesses --json", () => {
    expect(parseAcpArguments(["harnesses", "--json"])).toEqual({ _tag: "Harnesses", json: true });
    expect(parseAcpArguments(["harnesses", "--all"])).toMatchObject({ _tag: "Invalid" });
  });
});

/** `mend acp status …` run as a person or a plugin runs it, with no login and no server. */
const runStatus = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.promise(async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-status-"));
    const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", entry, "acp", "status", ...args],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, "config"),
          XDG_STATE_HOME: path.join(home, "state"),
          MEND_URL: "http://127.0.0.1:9",
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    fs.rmSync(home, { recursive: true, force: true });
    return { code, stdout };
  });

describe("mend acp status --json", () => {
  it.live(
    "exits 0 with no-session for a local id this machine never recorded, asking no server",
    () =>
      runStatus(["mend-acp-0b6c9a52", "--json"]).pipe(
        Effect.map(({ code, stdout }) => {
          expect(JSON.parse(stdout)).toEqual({
            v: 1,
            status: "done",
            data: { state: "no-session", acpSessionId: "mend-acp-0b6c9a52" },
          });
          expect(code).toBe(0);
        }),
      ),
    30_000,
  );

  it.live(
    "exits 2 with needs_input when neither a session nor a thread is named",
    () =>
      runStatus(["--json"]).pipe(
        Effect.map(({ code, stdout }) => {
          expect(JSON.parse(stdout)).toMatchObject({
            v: 1,
            status: "usage",
            error: { code: "needs_input" },
          });
          expect(code).toBe(2);
        }),
      ),
    30_000,
  );

  it.live(
    "exits 1 with unreachable when the server does not answer",
    () =>
      runStatus(["11111111-2222-4333-8444-555555555555", "--json"], {
        MEND_TOKEN: "mend-test-token-9d2e",
      }).pipe(
        Effect.map(({ code, stdout }) => {
          expect(JSON.parse(stdout)).toMatchObject({
            v: 1,
            status: "failed",
            error: { code: "unreachable" },
          });
          expect(stdout).not.toContain("mend-test-token-9d2e");
          expect(code).toBe(1);
        }),
      ),
    30_000,
  );
});
