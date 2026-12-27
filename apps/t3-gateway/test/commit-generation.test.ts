import { ANTIGRAVITY_DEFAULT_MODEL, ProviderInstanceId, WS_METHODS } from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import { Effect, Stream } from "effect";

import { startFakeMend } from "./support/fake-mend.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";

// An ordinary Commit with an empty message uses T3's default writer, including its effort hint.
describe("commit message generation in pinned T3", () => {
  it.live("generates with the default selected model even when the typed message is blank", () =>
    Effect.gen(function* () {
      const mend = yield* startFakeMend;
      mend.workbench.addProject("project-1", "mend");
      mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
      mend.workbench.stats.set("change-session-1", { files: 1, additions: 1, deletions: 0 });
      yield* Effect.gen(function* () {
        const { rpc } = yield* pairAndConnect(mend, "GENERATED-COMMIT");
        const config = yield* rpc[WS_METHODS.serverGetConfig]({});
        assert.isTrue(config.providers.every((provider) => provider.supportsTextGeneration));
        const selected = config.settings.textGenerationModelSelection;
        const turnsBefore = mend.workbench.turns.size;
        assert.deepStrictEqual(selected.options, [{ id: "reasoningEffort", value: "low" }]);
        const events = yield* rpc[WS_METHODS.gitRunStackedAction]({
          actionId: "default-generation",
          cwd: "/var/lib/mend/store/project-1/worktrees/wt-session-1",
          action: "commit",
        }).pipe(Stream.runCollect);
        const ended = events.find((event) => event.kind === "action_finished");
        assert.strictEqual(
          ended?.kind === "action_finished" ? ended.result.commit.status : null,
          "created",
        );
        const request = mend.workbench.calls.find((call) => call.path.endsWith("/commit"));
        assert.deepStrictEqual(request?.body, {
          writer: {
            provider: "codex",
            model: selected.model,
            instructions: "Follow the repository's commit conventions.",
          },
        });
        assert.strictEqual(mend.workbench.turns.size, turnsBefore);
      }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
    }).pipe(Effect.scoped),
  );

  for (const [picked, sent] of [
    [ANTIGRAVITY_DEFAULT_MODEL, {}],
    ["gemini-4-carbon", { model: "gemini-4-carbon" }],
  ] as const) {
    it.live(`writes on the person's Antigravity login when they pick ${picked}`, () =>
      Effect.gen(function* () {
        const mend = yield* startFakeMend;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.stats.set("change-session-1", { files: 1, additions: 1, deletions: 0 });
        yield* Effect.gen(function* () {
          const { rpc } = yield* pairAndConnect(mend, "ANTIGRAVITY-COMMIT");
          yield* rpc[WS_METHODS.serverUpdateSettings]({
            patch: {
              sourceControlWriterModelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: picked,
              },
            },
          });
          yield* rpc[WS_METHODS.gitRunStackedAction]({
            actionId: "antigravity-generation",
            cwd: "/var/lib/mend/store/project-1/worktrees/wt-session-1",
            action: "commit",
          }).pipe(Stream.runDrain);
          const request = mend.workbench.calls.find((call) => call.path.endsWith("/commit"));
          assert.deepStrictEqual(request?.body, {
            writer: {
              provider: "antigravity",
              ...sent,
              instructions: "Follow the repository's commit conventions.",
            },
          });
        }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
      }).pipe(Effect.scoped),
    );
  }
});
