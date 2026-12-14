import { InferenceError, InferenceProvider } from "@mend/inference";
import { SealantPrincipal } from "@mend/sealant";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { readFeatureUpdate } from "./feature-update.ts";

const update = { text: "The last check is stale.", sources: [1] };
const reply = { text: "The worktree changed after the check.", sources: [2] };
const ask = (respond: InferenceProvider["Service"]["respond"], question: string | null = "Why?") =>
  Effect.runPromise(
    readFeatureUpdate("alice", "Wake", {
      provider: "codex",
      feature: crypto.randomUUID(),
      revision: 1,
      records: ["Wake", "New checkpoint after check"],
      question,
      previousUpdate: null,
      history: [],
    }).pipe(Effect.provideService(InferenceProvider, { respond })),
  );

it("uses the viewer's connected login and gives the model no tools", async () => {
  const result = await ask((req) =>
    Effect.gen(function* () {
      expect(yield* SealantPrincipal).toEqual({ kind: "user", userId: "alice" });
      expect(req.provider).toBe("codex");
      expect(req.tools).toBeUndefined();
      return { update, reply };
    }),
  );
  expect(result).toEqual({ update, reply });
});
it("requires a cited reply on follow-ups and never accepts a made-up destination", async () => {
  expect(await ask(() => Effect.succeed({ update }), null)).toEqual({ update, reply: null });
  expect(await ask(() => Effect.succeed({ update, reply: null }))).toBeNull();
  expect(await ask(() => Effect.succeed({ update, reply: { ...reply, sources: [3] } }))).toBeNull();
  expect(await ask(() => Effect.succeed({ update: { ...update, sources: [] }, reply }))).toBeNull();
  expect(
    await ask(() =>
      Effect.fail(new InferenceError({ message: "provider diagnostic", cause: null })),
    ),
  ).toBeNull();
});
