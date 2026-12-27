import type { InferenceLogin } from "@mend/domain";
import { Config, Effect } from "effect";

import { InferenceError, InferenceProvider, type InferenceRequest } from "./provider.ts";

/**
 * The model a short task runs on, per login: small and quick, since the work is a label or a
 * classification, not a reading of code. `agy`'s own default takes 20 seconds over what this one
 * answers in five (1.5.30, 27 Dec 2026).
 */
export const SHORT_TASK_MODELS: Readonly<Record<InferenceLogin, string>> = {
  claude: "claude-haiku-4-5",
  codex: "gpt-5.6-luna",
  antigravity: "gemini-4-hydrogen-low",
};

const modelFrom = (variable: string, login: InferenceLogin): Config.Config<string> =>
  Config.String(variable).pipe(Config.orElse(() => Config.succeed(SHORT_TASK_MODELS[login])));

/** The model each login names sessions with; commit messages fall back to it too. */
export const NAMING_MODELS: Readonly<Record<InferenceLogin, Config.Config<string>>> = {
  claude: modelFrom("MEND_INFERENCE_NAMING_MODEL_CLAUDE", "claude"),
  codex: modelFrom("MEND_INFERENCE_NAMING_MODEL_CODEX", "codex"),
  antigravity: modelFrom("MEND_INFERENCE_NAMING_MODEL_ANTIGRAVITY", "antigravity"),
};

export const INTENT_MODELS: Readonly<Record<InferenceLogin, Config.Config<string>>> = {
  claude: modelFrom("MEND_INFERENCE_INTENT_MODEL_CLAUDE", "claude"),
  codex: modelFrom("MEND_INFERENCE_INTENT_MODEL_CODEX", "codex"),
  antigravity: modelFrom("MEND_INFERENCE_INTENT_MODEL_ANTIGRAVITY", "antigravity"),
};

export const SLACK_MODELS: Readonly<Record<InferenceLogin, Config.Config<string>>> = {
  claude: modelFrom("MEND_INFERENCE_SLACK_MODEL_CLAUDE", "claude"),
  codex: modelFrom("MEND_INFERENCE_SLACK_MODEL_CODEX", "codex"),
  antigravity: modelFrom("MEND_INFERENCE_SLACK_MODEL_ANTIGRAVITY", "antigravity"),
};

/**
 * Whether the login itself is missing or unusable (the platform's 404 "No claude connected account
 * matches …", its 400 "requires a connected account" and its 409 "… reconnect it"). Only then does
 * a task move to the next login: an engine hiccup must not silently switch subscriptions.
 */
const isUnusableLogin = (error: InferenceError): boolean =>
  /connected account|reconnect/i.test(error.message);

/** `agy` refuses a model id outright, and Google renames and retires them between its releases. */
const isRetiredModel = (error: InferenceError): boolean =>
  /invalid model selection/i.test(error.message);

/** One answer to a short task: no tools, so any of the three logins can give it. */
export interface ShortTask extends Pick<InferenceRequest, "context" | "prompt" | "outputSchema"> {
  readonly instructions: string;
  /**
   * The line that spells the answer's JSON out, for Claude and Codex. Antigravity gets the schema
   * alone: told both, it wrote the whole JSON inside the schema's first field in 4 of 32 names,
   * and in none of 30 without the line (gemini-4-hydrogen-low, 27 Dec 2026).
   */
  readonly answerLine: string;
}

/**
 * Runs short tasks on the first login the person has that works: Claude, then Codex, then
 * Antigravity. The caller sets the Sealant principal.
 */
export const makeShortTasks = Effect.fnUntraced(function* (
  models: Readonly<Record<InferenceLogin, Config.Config<string>>>,
) {
  const provider = yield* InferenceProvider;
  const model = yield* Config.all(models);

  const on = (login: "claude" | "codex", { instructions, answerLine, ...task }: ShortTask) =>
    provider.respond({
      ...task,
      system: `${instructions}\n${answerLine}`,
      provider: login,
      model: model[login],
      maxRounds: 1,
    });

  const onAntigravity = ({ instructions, answerLine: _, ...task }: ShortTask) => {
    const request = {
      ...task,
      system: instructions,
      provider: "antigravity",
      maxRounds: 1,
    } as const;
    return provider
      .respond({ ...request, model: model.antigravity })
      .pipe(
        Effect.catchIf(isRetiredModel, () =>
          Effect.logWarning("Antigravity refused the short-task model; using its default").pipe(
            Effect.annotateLogs({ context: task.context, model: model.antigravity }),
            Effect.andThen(provider.respond(request)),
          ),
        ),
      );
  };

  return (task: ShortTask): Effect.Effect<unknown, InferenceError> =>
    on("claude", task).pipe(
      Effect.catchIf(isUnusableLogin, () => on("codex", task)),
      Effect.catchIf(isUnusableLogin, () => onAntigravity(task)),
    );
});
