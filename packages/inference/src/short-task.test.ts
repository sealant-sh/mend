import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { InferenceError, InferenceProvider, type InferenceRequest } from "./provider.ts";
import { makeShortTasks, NAMING_MODELS } from "./short-task.ts";

const failed = (message: string) => Effect.fail(new InferenceError({ message, cause: null }));
/** sealant's own words for a login the person does not have, and for one that ended. */
const missing = (login: string) =>
  failed(`No ${login} connected account matches "default" for this owner.`);
const ended = failed("The Codex login did not authenticate — reconnect Codex.");
const refusedModel = failed(
  'Antigravity inference failed: invalid model selection (--model "gone" --effort ""): model gone is not recognized as a known model',
);

/** Asks one short task of a person whose logins answer, in order, as `outcomes` says. */
const ask = (
  outcomes: ReadonlyArray<Effect.Effect<unknown, InferenceError>>,
  configuration: Readonly<Record<string, string>> = {},
) => {
  const pending = [...outcomes];
  const asked: Array<readonly [InferenceRequest["provider"], string | undefined]> = [];
  const systems: Array<string | undefined> = [];
  const result = Effect.gen(function* () {
    const answer = yield* makeShortTasks(NAMING_MODELS);
    return yield* answer({
      context: "session-naming",
      instructions: "Name it.",
      answerLine: "Answer with JSON.",
      prompt: "Name this",
    });
  }).pipe(
    Effect.provideService(InferenceProvider, {
      respond: (request) => {
        asked.push([request.provider, request.model]);
        systems.push(request.system);
        return pending.shift() ?? Effect.die("scripted provider exhausted");
      },
    }),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(configuration))),
  );
  return { asked, systems, result };
};

describe("short tasks on the first login that works", () => {
  it.effect("runs on Antigravity, on a light model, when it is the only login", () => {
    const { asked, systems, result } = ask([
      missing("claude"),
      missing("codex"),
      Effect.succeed("named"),
    ]);
    return Effect.gen(function* () {
      expect(yield* result).toBe("named");
      expect(asked).toEqual([
        ["claude", "claude-haiku-4-5"],
        ["codex", "gpt-5.6-luna"],
        ["antigravity", "gemini-4-hydrogen-low"],
      ]);
      // Told the JSON in words too, Antigravity writes it inside the schema's first field.
      expect(systems).toEqual([
        "Name it.\nAnswer with JSON.",
        "Name it.\nAnswer with JSON.",
        "Name it.",
      ]);
    });
  });

  it.effect("moves on from a Codex login that ended", () => {
    const { asked, result } = ask([missing("claude"), ended, Effect.succeed("named")]);
    return Effect.gen(function* () {
      expect(yield* result).toBe("named");
      expect(asked.at(-1)?.[0]).toBe("antigravity");
    });
  });

  for (const [login, before] of [
    ["claude", []],
    ["codex", [missing("claude")]],
  ] as const) {
    it.effect(`never spends another login when ${login}'s engine fails`, () => {
      const { asked, result } = ask([...before, failed("model overloaded")]);
      return Effect.gen(function* () {
        expect((yield* Effect.flip(result)).message).toBe("model overloaded");
        expect(asked.at(-1)?.[0]).toBe(login);
      });
    });
  }

  it.effect("uses Antigravity's own default once it refuses the configured model", () => {
    const { asked, result } = ask(
      [missing("claude"), missing("codex"), refusedModel, Effect.succeed("named")],
      { MEND_INFERENCE_NAMING_MODEL_ANTIGRAVITY: "gone" },
    );
    return Effect.gen(function* () {
      expect(yield* result).toBe("named");
      expect(asked.slice(2)).toEqual([
        ["antigravity", "gone"],
        ["antigravity", undefined],
      ]);
    });
  });

  it.effect("leaves an Antigravity login still being refreshed to the caller's retry", () => {
    const late = "The Antigravity login is due a refresh and did not get one in time. Try again.";
    const { asked, result } = ask([missing("claude"), missing("codex"), failed(late)]);
    return Effect.gen(function* () {
      expect((yield* Effect.flip(result)).message).toBe(late);
      expect(asked).toHaveLength(3);
    });
  });
});
