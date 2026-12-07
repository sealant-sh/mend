import * as os from "node:os";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schedule } from "effect";

import { AcpAgent } from "../../src/agent.ts";
import { Bridges } from "../../src/bridges.ts";
import { FolderHandoff } from "../../src/folder.ts";
import { MendApi } from "../../src/mend-api.ts";
import { LiveCopyLayerNoDeps } from "../../src/mirror/live-copy.ts";
import { Mirror } from "../../src/mirror/mirror.ts";
import { MirrorReports } from "../../src/mirror/report.ts";
import { Registry } from "../../src/registry.ts";
import { AcpLogin, AcpSettings } from "../../src/settings.ts";
import { AcpWire } from "../../src/wire.ts";
import { layerTestClient, TestClient, type Written } from "../support/client.ts";
import { layerMendMemory } from "../support/mend-memory.ts";
import { expectedTree, folderTree, makeCheckout, NodeFiles, writeEntry } from "./folder.ts";
import { file, layerMemory, MemoryMend, treeOf } from "./memory-source.ts";

/**
 * `mend acp` as the CLI builds it, the live copy beside the agent, over memory Mends: the copy
 * hears the bridge that a prompt started a session, copies into the thread's folder, and says
 * what it kept in the thread.
 */

const START = treeOf({ "README.md": file("hello\n") });
const SESSION = treeOf({ "README.md": file("the session's\n"), "NEW.md": file("new\n") });

/** The folder hands off as itself; what the handoff left behind is nothing. */
const FolderAsIs: Layer.Layer<FolderHandoff, never, MendApi> = Layer.effect(
  FolderHandoff,
  Effect.gen(function* () {
    const mend = yield* MendApi;
    return FolderHandoff.of({
      projectOf: (cwd) =>
        Effect.flatMap(mend.projects, ([project]) =>
          project === undefined
            ? Effect.die("the memory Mend has one project")
            : Effect.succeed({
                checkout: {
                  top: cwd,
                  gitDir: `${cwd}/.git`,
                  commonDir: `${cwd}/.git`,
                  originUrl: null,
                },
                project,
              }),
        ),
      handOff: (folder, harness) =>
        mend
          .handOff(folder.project.id, harness, new Uint8Array())
          .pipe(Effect.map((received) => ({ ...received, leftOut: [] }))),
    });
  }),
);

const Wired = Layer.mergeAll(AcpAgent.layerNoDeps, LiveCopyLayerNoDeps).pipe(
  Layer.provide(Mirror.layer),
  Layer.provide(MirrorReports.layer),
  // One set of bridges for the agent, the copy and its reports.
  Layer.provide(Bridges.layerNoDeps),
  Layer.provide(Layer.mergeAll(AcpWire.layer, FolderAsIs, Registry.layer)),
  Layer.provide(layerMendMemory),
  // The test drives the client and the copy's Mend, so those two stay in its context.
  Layer.provideMerge(layerTestClient),
  // The memory Mend of SLNT-1594 hands off into `worktree-1`; the copy's reads serve that one.
  Layer.provideMerge(layerMemory({ start: START, worktreeId: "worktree-1" })),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        AcpSettings,
        AcpSettings.of({
          harness: "codex",
          project: null,
          client: "test",
          mirror: true,
          threadId: null,
          stateDirectory: os.tmpdir(),
          version: "0.0.0-test",
        }),
      ),
      Layer.succeed(
        AcpLogin,
        AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
      ),
      NodeFiles,
    ),
  ),
);

const isCopyReport = (message: Written): boolean => {
  const params = message["params"];
  if (typeof params !== "object" || params === null || !("update" in params)) return false;
  const update = params.update;
  return (
    typeof update === "object" &&
    update !== null &&
    "toolCallId" in update &&
    typeof update.toolCallId === "string" &&
    update.toolCallId.startsWith("mend-copy:")
  );
};

describe("mend acp with the live copy", () => {
  it.live("copies a session a prompt started into the thread's folder, and says what it kept", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const client = yield* TestClient;
      const mend = yield* MemoryMend;
      const agent = yield* AcpAgent;
      yield* agent.run.pipe(Effect.forkScoped);
      yield* client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const created = yield* client.request("session/new", { cwd: checkout.top, mcpServers: [] });
      const result = created.answer["result"];
      const sessionId =
        typeof result === "object" && result !== null && "sessionId" in result
          ? String(result.sessionId)
          : "";
      yield* client.start("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Change the README" }],
      });

      // The person edits the README after the handoff; then the session changes it too.
      yield* Effect.sleep("100 millis");
      writeEntry(checkout.top, "README.md", file("mine\n"));
      yield* mend.capture(SESSION);

      const { message } = yield* client.until(isCopyReport);
      expect(message["params"]).toMatchObject({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          title: "Kept your version of README.md",
          kind: "other",
          status: "completed",
        },
      });
      yield* Effect.try(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION))).pipe(
        Effect.retry({ schedule: Schedule.spaced("25 millis"), times: 200 }),
      );
    }).pipe(Effect.provide(Wired)),
  );
});
