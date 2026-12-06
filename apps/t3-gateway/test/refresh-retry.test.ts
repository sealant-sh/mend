import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
} from "@mend/t3-contracts";
import { assert, describe, it, TestClock } from "@mend/test-ci/effect-vitest";
import * as Effect from "effect/Effect";

import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";
import { GatewayTimers, withGatewayTimers } from "./support/timers.ts";

type ShellItem = OrchestrationV2ShellStreamItem;

const withGateway = <A, E, R>(test: (mend: FakeMend) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
  });

const projectReads = (mend: FakeMend) =>
  mend.workbench.calls.filter(
    (call) => call.method === "GET" && call.path === "/api/projects/project-1",
  ).length;

describe("a refresh Mend did not answer", () => {
  it.effect("is asked for again, so a project's change still reaches the shell", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const timers = yield* GatewayTimers;
        mend.workbench.addProject("project-1", "mend");
        const { rpc } = yield* pairAndConnect(mend, "RETRY");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        yield* TestClock.withLive(
          shell.next(
            (item): item is Extract<ShellItem, { kind: "snapshot" }> => item.kind === "snapshot",
          ),
        );
        const before = projectReads(mend);
        const project = mend.workbench.projects.get("project-1");
        if (project === undefined) return assert.fail("the project was added");
        project.name = "mend renamed";
        // The project's pointer arrives while Mend is coming back from a restart: its read fails.
        mend.workbench.projectDetailFailures = 1;
        mend.workbench.emit({ type: "project", projectId: "project-1" });
        yield* timers.drive(
          { within: "30 seconds", deadline: "1 minute" },
          () => projectReads(mend) >= before + 2,
          "the project read again after its failure",
        );
        const updated = yield* TestClock.withLive(
          shell.next(
            (item): item is Extract<ShellItem, { kind: "project.updated" }> =>
              item.kind === "project.updated",
            "4 seconds",
          ),
        );
        assert.strictEqual(updated.project.title, "mend renamed");
      }),
    ).pipe(withGatewayTimers),
  );
});
