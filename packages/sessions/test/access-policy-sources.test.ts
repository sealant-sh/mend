import { AccessPoliciesRepo, SessionNotFoundError, SessionsRepo, WorktreesRepo } from "@mend/db";
import { SessionId } from "@mend/domain";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect, expectTypeOf } from "vitest";

import { AccessPolicyEnforcementLive } from "../src/access-policy-enforcement.ts";
import {
  AccessPolicies,
  AccessPoliciesFromDatabase,
  AccessPoliciesStandard,
  AccessPolicyStore,
} from "../src/access-policy.ts";
import type { SessionEngineLayer } from "../src/engine.ts";
import type { MendMcpLive, MendMcpWithoutScreensLive } from "../src/mend-mcp/server.ts";

type Sources = AccessPolicies | AccessPolicyStore;

describe("where Mend's enforcement points read a session's Access policy", () => {
  it.effect("has no default: a process that names no source reads none, never Standard", () =>
    Effect.gen(function* () {
      // As references they read Standard when nobody provided them: read-write Git and Executor
      // tools for a Restricted worktree, and an owner's revocations ignored.
      expect(Option.isNone(yield* Effect.serviceOption(AccessPolicies))).toBe(true);
      expect(Option.isNone(yield* Effect.serviceOption(AccessPolicyStore))).toBe(true);
    }),
  );

  it("is required by every layer that enforces it, so leaving it out does not compile", () => {
    expectTypeOf<
      Extract<Layer.Services<typeof SessionEngineLayer>, Sources>
    >().toEqualTypeOf<Sources>();
    expectTypeOf<
      Extract<Layer.Services<typeof AccessPolicyEnforcementLive>, Sources>
    >().toEqualTypeOf<AccessPolicyStore>();
    expectTypeOf<
      Extract<Layer.Services<typeof MendMcpLive>, Sources>
    >().toEqualTypeOf<AccessPolicies>();
    expectTypeOf<
      Extract<Layer.Services<typeof MendMcpWithoutScreensLive>, Sources>
    >().toEqualTypeOf<AccessPolicies>();
    expectTypeOf<Layer.Success<typeof AccessPoliciesFromDatabase>>().toEqualTypeOf<Sources>();
    expectTypeOf<Layer.Success<typeof AccessPoliciesStandard>>().toEqualTypeOf<Sources>();
  });

  it.effect(
    "from the database, gives a session it cannot read nothing it might not be allowed",
    () =>
      Effect.gen(function* () {
        const policies = yield* AccessPolicies;
        expect(yield* policies.forSession(SessionId.make("gone"))).toEqual({
          gitTransport: "disabled",
          allowExecutorTools: false,
        });
      }).pipe(
        Effect.provide(
          AccessPoliciesFromDatabase.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(SessionsRepo, {
                  byId: (sessionId) => Effect.fail(new SessionNotFoundError({ sessionId })),
                }),
                Layer.mock(WorktreesRepo, {}),
                Layer.mock(AccessPoliciesRepo, {}),
              ),
            ),
          ),
        ),
      ),
  );
});
