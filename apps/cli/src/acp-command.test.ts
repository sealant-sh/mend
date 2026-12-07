import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { AcpAgent, AcpLogin, CheckoutCapture } from "@mend/acp";
import { countedCheckout, handoffWorlds } from "@mend/local-git/testing";
import { ConfigProvider, Effect, Layer, Sink, Stream } from "effect";
import { HttpClient } from "effect/http";
import * as Stdio from "effect/Stdio";

import { acpProcessLayer, loginOf } from "./acp-command.ts";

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
