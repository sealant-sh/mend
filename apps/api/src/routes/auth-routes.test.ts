import { Auth } from "@mend/auth";
import { EventPublisher, type MendPointer } from "@mend/db";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { describe, expect, it } from "vitest";

import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "../budgets.ts";
import { AuthRoutes } from "./auth-routes.ts";

/**
 * A committed request that can end sign-ins asks every stream of the account to check its own
 * sign-in at once (docs/adr/0031, finding 9; SLNT-1644): an embed grant's open stream closes on
 * the event, not at the next sweep, and only the streams whose sign-in is gone end. It is never
 * the account's `access` event, which ends every stream and says the person was removed.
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

const publishedFor = async (path: string, answer = 200) => {
  const published: Array<MendPointer> = [];
  const { handler, dispose } = handlerFor(answer, published);
  await handler(post(path));
  await dispose();
  return published;
};

describe("a request that can end sign-ins", () => {
  it.each([
    "sign-out",
    "revoke-session",
    "revoke-sessions",
    "revoke-other-sessions",
    "delete-user",
  ])("publishes the account's sign-in removal once a %s commits", async (path) => {
    expect(await publishedFor(`/api/auth/${path}`)).toEqual([
      { type: "user", userId: "alice", facet: "sign-ins" },
    ]);
  });

  // Better Auth gives the caller's browser a new sign-in in place of the one it changed it with.
  it("names the caller's sign-in as renewed for a committed password change", async () => {
    expect(await publishedFor("/api/auth/change-password")).toEqual([
      { type: "user", userId: "alice", facet: "sign-ins", renewed: "session:alice" },
    ]);
  });

  it("publishes nothing for one that failed, or for anything else", async () => {
    expect(await publishedFor("/api/auth/sign-out", 500)).toEqual([]);
    expect(await publishedFor("/api/auth/change-password", 400)).toEqual([]);
    expect(await publishedFor("/api/auth/sign-in/email")).toEqual([]);
  });
});
