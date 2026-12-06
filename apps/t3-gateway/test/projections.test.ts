import { AuthSessionId } from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { GatewayConfig } from "../src/config.ts";
import { FindParser } from "../src/find-parser.ts";
import { Projections } from "../src/hub.ts";
import { MendClientFetchLayer } from "../src/server.ts";
import { GatewayStateLayer } from "../src/state-layer.ts";
import { type BearerSession } from "../src/state.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { inlineFindParser } from "./support/find-parser.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";
import { testBearerSession } from "./support/stubs.ts";

const withGateway = <A, E, R>(test: (mend: FakeMend) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(
      Effect.scoped,
      Effect.provide(gatewayTestLayer(mend.url, ":memory:")),
    );
  });

/** Hubs that close a moment after their last holder lets go. The test yields only `Projections`. */
const projectionsOver = (mendUrl: URL) =>
  Projections.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        MendClientFetchLayer,
        GatewayStateLayer,
        Layer.succeed(FindParser, inlineFindParser),
        Socket.layerWebSocketConstructorGlobal,
      ),
    ),
    Layer.provide(
      Layer.succeed(GatewayConfig)({
        mendUrl,
        host: "127.0.0.1",
        port: 0,
        statePath: ":memory:",
        label: "Mend under test",
        hubIdleTimeToLive: "50 millis",
      }),
    ),
  );

const sessionOf = (claim: FakeMend["claims"][number], id: string): BearerSession => ({
  ...testBearerSession,
  sessionId: AuthSessionId.make(id),
  deviceToken: claim.token,
  mendDeviceId: claim.deviceId,
});

describe("the gateway's hold on a person", () => {
  it.live(
    "forgets their devices once their hub has closed: the next reads with who came back",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          yield* pairAndConnect(mend, "LAPTOP");
          yield* pairAndConnect(mend, "TABLET");
          const [laptopClaim, tabletClaim] = mend.claims;
          if (laptopClaim === undefined || tabletClaim === undefined) {
            return assert.fail("both devices paired");
          }
          const laptop = sessionOf(laptopClaim, "session-laptop");
          const tablet = sessionOf(tabletClaim, "session-tablet");
          const bearersSince = (from: number) =>
            new Set(mend.workbench.calls.slice(from).map((call) => call.authorization));
          yield* Effect.gen(function* () {
            const projections = yield* Projections;
            yield* Effect.scoped(
              projections.hub(laptop).pipe(Effect.flatMap((hub) => hub.shellSnapshot)),
            );
            // The laptop's hub goes idle and closes.
            yield* Effect.sleep("300 millis");
            const from = mend.workbench.calls.length;
            yield* Effect.scoped(
              projections.hub(tablet).pipe(Effect.flatMap((hub) => hub.shellSnapshot)),
            );
            assert.deepStrictEqual(bearersSince(from), new Set([`Bearer ${tablet.deviceToken}`]));
          }).pipe(Effect.provide(projectionsOver(mend.url)));
        }),
      ),
  );
});
