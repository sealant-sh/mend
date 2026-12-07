import { Auth } from "@mend/auth";
import { EventPublisher, type MendPointer } from "@mend/db";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { describe, expect, it } from "vitest";

import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { AuthRoutes } from "./auth-routes.ts";

/**
 * A sign-out that commits tells the streams held on that sign-in at once (docs/adr/0031,
 * finding 9): an embed grant's open stream closes on the event, not at the next sweep.
 */
const handlerFor = (answer: number, published: Array<MendPointer>) =>
  HttpRouter.toWebHandler(
    AuthRoutes.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Auth, {
            handler: () => Effect.succeed(new Response(null, { status: answer })),
            issuePasswordReset: () => Effect.die("unused"),
            getSession: () =>
              Effect.succeed(
                Option.some({
                  user: { id: "alice", email: "alice@example.invalid", name: "Alice" },
                  expiresAt: new Date("2100-01-01T00:00:00.000Z"),
                  credential: "session:alice",
                }),
              ),
          }),
          Layer.succeed(EventPublisher, {
            publish: (pointer) => Effect.sync(() => void published.push(pointer)),
          }),
          Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS)),
          HttpServer.layerServices,
        ),
      ),
    ),
    { disableLogger: true },
  );

const post = (path: string) =>
  new Request(`http://api.internal${path}`, { method: "POST", body: "{}" });

describe("signing out", () => {
  it("publishes the person's access event once the sign-out commits", async () => {
    const published: Array<MendPointer> = [];
    const { handler, dispose } = handlerFor(200, published);
    await handler(post("/api/auth/sign-out"));
    await dispose();
    expect(published).toEqual([{ type: "user", userId: "alice", facet: "access" }]);
  });

  it.each(["change-password", "revoke-session", "revoke-sessions", "revoke-other-sessions"])(
    "publishes it for a committed %s, which ends sign-ins too",
    async (path) => {
      const published: Array<MendPointer> = [];
      const { handler, dispose } = handlerFor(200, published);
      await handler(post(`/api/auth/${path}`));
      await dispose();
      expect(published).toEqual([{ type: "user", userId: "alice", facet: "access" }]);
    },
  );

  it("publishes nothing for a sign-out that failed, or for anything else", async () => {
    const published: Array<MendPointer> = [];
    const failed = handlerFor(500, published);
    await failed.handler(post("/api/auth/sign-out"));
    await failed.dispose();
    const other = handlerFor(200, published);
    await other.handler(post("/api/auth/sign-in/email"));
    await other.dispose();
    expect(published).toEqual([]);
  });
});
