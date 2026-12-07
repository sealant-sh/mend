import { gitKeysGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import { UserEvents, UserGitAccessRepo, UserGitAuthorRepo, SessionEmbedsRepo } from "@mend/db";
import { type GitAuthor, ResolvedGitAuthor } from "@mend/domain/workbench";
import { AgentBridge, MendKeys } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { GitKeysHandlers } from "./workbench.ts";

/** The account setting "Git author" (docs/GIT-ACCESS.md) over `/api/me/git-author`. */

const AUTHORIZATION = "Bearer git-author-routes-test";
const GitKeysApi = HttpApi.make("mend").add(gitKeysGroup).prefix("/api");

const authLayer: Layer.Layer<Auth> = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: () => Effect.die("unused"),
  getSession: (headers) =>
    Effect.succeed(
      headers.get("authorization") === AUTHORIZATION
        ? Option.some({
            user: { id: "anna", email: "anna@example.com", name: "Anna Example" },
            expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          })
        : Option.none(),
    ),
});

/** One request against a world whose saved setting is `saved` (null: none). */
const call = Effect.fn(function* (
  method: "GET" | "PUT" | "DELETE",
  body?: unknown,
  initial: GitAuthor | null = null,
) {
  const saved: Array<GitAuthor | null> = [];
  const asked: Array<string> = [];
  let setting = initial;
  const dependencies = Layer.mergeAll(
    Layer.mock(AgentBridge, { socketPath: () => "/unused/agent.sock" }),
    Layer.mock(MendKeys, {}),
    Layer.mock(UserEvents, {}),
    Layer.mock(UserGitAccessRepo, {}),
    Layer.succeed(UserGitAuthorRepo, {
      resolve: (userId) =>
        Effect.sync(() => {
          asked.push(`resolve:${userId}`);
          return setting === null
            ? new ResolvedGitAuthor({
                name: "Anna Example",
                email: "anna@example.com",
                source: "account",
              })
            : new ResolvedGitAuthor({ ...setting, source: "setting" });
        }),
      set: (userId, author) =>
        Effect.sync(() => {
          asked.push(`set:${userId}`);
          setting = author;
          saved.push(author);
        }),
      clear: (userId) =>
        Effect.sync(() => {
          asked.push(`clear:${userId}`);
          setting = null;
          saved.push(null);
        }),
    }),
  );
  const apiLayer = HttpApiBuilder.layer(GitKeysApi).pipe(
    Layer.provide(GitKeysHandlers),
    Layer.provide(
      AuthMiddlewareLayer.pipe(
        Layer.provide(authLayer),
        Layer.provide(SessionEmbedsRepo.layerMemory),
      ),
    ),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(RemovalFenceLayer),
  );
  const context = yield* Layer.build(dependencies);
  const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const response = yield* Effect.promise(() =>
    handler(
      new Request("http://api.internal/api/me/git-author", {
        method,
        headers: { authorization: AUTHORIZATION, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      context,
    ),
  );
  const answer: unknown = yield* Effect.promise(() => response.json());
  return { status: response.status, body: answer, saved, asked };
});

describe("/api/me/git-author", () => {
  it.effect("answers the account's registration name and email until one is saved", () =>
    Effect.gen(function* () {
      const read = yield* call("GET");
      expect(read.status).toBe(200);
      expect(read.asked).toEqual(["resolve:anna"]);
      expect(read.body).toEqual({
        name: "Anna Example",
        email: "anna@example.com",
        source: "account",
      });
    }),
  );

  it.effect("saves a trimmed author and answers it as the account's setting", () =>
    Effect.gen(function* () {
      const result = yield* call("PUT", { name: "  Anna E. ", email: " anna@work.example " });
      expect(result.status).toBe(200);
      expect(result.asked).toEqual(["set:anna", "resolve:anna"]);
      expect(result.saved.map((author) => (author === null ? null : { ...author }))).toEqual([
        { name: "Anna E.", email: "anna@work.example" },
      ]);
      expect(result.body).toEqual({
        name: "Anna E.",
        email: "anna@work.example",
        source: "setting",
      });
    }),
  );

  it.effect("refuses an author git would not commit as it was typed, and saves nothing", () =>
    Effect.gen(function* () {
      const result = yield* call("PUT", { name: "Anna <anna@x>", email: "anna@example.com" });
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({
        _tag: "SettingsFailure",
        message: "git author not saved · the name contains <, > or a line break",
      });
      expect(result.saved).toEqual([]);
    }),
  );

  it.effect("clears back to the account's own", () =>
    Effect.gen(function* () {
      const result = yield* call("DELETE", undefined, {
        name: "Work Anna",
        email: "anna@work.example",
      });
      expect(result.status).toBe(200);
      expect(result.saved).toEqual([null]);
      expect(result.asked).toEqual(["clear:anna", "resolve:anna"]);
      expect(result.body).toEqual({
        name: "Anna Example",
        email: "anna@example.com",
        source: "account",
      });
    }),
  );
});
