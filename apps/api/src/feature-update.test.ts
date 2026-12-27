import type { FeatureUpdateRequest } from "@mend/api-contracts";
import { InferenceError, InferenceProvider } from "@mend/inference";
import { SealantPrincipal } from "@mend/sealant";
import { Effect, Schema, SchemaRepresentation } from "effect";
import { expect, it } from "vitest";

import { readFeatureUpdate } from "./feature-update.ts";

const update = { text: "The last check is stale.", sources: [1] };
const reply = { text: "The worktree changed after the check.", sources: [2] };
const ask = (
  respond: InferenceProvider["Service"]["respond"],
  question: string | null = "Why?",
  provider: FeatureUpdateRequest["provider"] = "codex",
) =>
  Effect.runPromise(
    readFeatureUpdate("alice", "Wake", {
      provider,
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

it.each(["codex", "antigravity"] as const)(
  "rules out a blank summary alongside a cited %s reply before generation",
  async (provider) => {
    await ask(
      (req) => {
        if (!req.outputSchema) throw new Error("Missing structured response format");
        const accepts = Schema.is(
          SchemaRepresentation.fromJsonSchemaDocument(
            { dialect: "draft-2020-12", schema: req.outputSchema, definitions: {} },
            { patterns: "apply" },
          ),
        );
        expect(accepts({ update, reply })).toBe(true);
        expect(accepts({ update: { text: "", sources: [] }, reply })).toBe(false);
        expect(accepts({ update: { ...update, text: " " }, reply })).toBe(false);
        expect(accepts({ update, reply: { ...reply, sources: [] } })).toBe(false);
        expect(accepts({ update, reply: { ...reply, sources: [3] } })).toBe(false);
        return Effect.succeed({ update, reply });
      },
      "Why?",
      provider,
    );
  },
);
