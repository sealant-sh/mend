import type { HarnessModel } from "@mend/domain/workbench";
import { Clock, Effect, Layer, Scope } from "effect";
import * as Context from "effect/Context";

const prefixOf = (person: string, harness: string) => JSON.stringify([person, harness]) + ":";
const keyOf = (person: string, harness: string, account: string) =>
  prefixOf(person, harness) + account;
const CACHE_LIMIT = 128;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

type Models = ReadonlyArray<HarnessModel>;
type Source = {
  readonly read: Effect.Effect<Models>;
  readonly invalidate: Effect.Effect<void>;
};

/**
 * One source per live adapter, identified by the login actually placed in its home.
 * Keep a bounded last good result after a workspace stops. A server upgrade forgets
 * these observations so a new runtime starts with the shipped catalog.
 */
export class RuntimeModels extends Context.Service<
  RuntimeModels,
  {
    readonly attach: (
      person: string,
      harness: string,
      account: string,
      read: Effect.Effect<Models, unknown>,
      scope: Scope.Scope,
    ) => Effect.Effect<void>;
    readonly known: (person: string, harness: string) => boolean;
    readonly read: (
      person: string,
      harness: string,
      account: string,
      refresh: boolean,
    ) => Effect.Effect<{ readonly models: Models; readonly source: "workspace" | "cached" } | null>;
  }
>()("@mend/sessions/RuntimeModels") {
  static readonly layer = Layer.effect(
    RuntimeModels,
    Effect.sync(() => {
      const live = new Map<string, Set<Source>>();
      const saved = new Map<string, { models: Models; at: number }>();
      const latest = (key: string) => Array.from(live.get(key) ?? []).at(-1);
      return RuntimeModels.of({
        known: (person, harness) => {
          const prefix = prefixOf(person, harness);
          return [...live.keys(), ...saved.keys()].some((key) => key.startsWith(prefix));
        },
        attach: (person, harness, account, read, scope) =>
          Effect.gen(function* () {
            const key = keyOf(person, harness, account);
            const sources = live.get(key) ?? new Set<Source>();
            const [fetch, invalidate] = yield* Effect.cachedInvalidateWithTTL(
              read.pipe(
                Effect.timeout("2 seconds"),
                Effect.orElseSucceed((): Models => []),
                Effect.tap((models) =>
                  Effect.gen(function* () {
                    const at = yield* Clock.currentTimeMillis;
                    if (!models.length || latest(key) !== source) return;
                    saved.delete(key);
                    saved.set(key, { models, at });
                    const oldest = saved.keys().next().value;
                    if (saved.size > CACHE_LIMIT && oldest !== undefined) saved.delete(oldest);
                  }),
                ),
              ),
              "5 minutes",
            );
            const source: Source = { read: fetch, invalidate };
            sources.add(source);
            live.set(key, sources);
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                sources.delete(source);
                if (!sources.size) live.delete(key);
              }),
            );
            yield* Effect.forkIn(fetch, scope);
          }),
        read: (person, harness, account, refresh) =>
          Effect.gen(function* () {
            const key = keyOf(person, harness, account);
            const source = latest(key);
            if (source) {
              if (refresh) yield* source.invalidate;
              const models = yield* source.read;
              if (models.length && latest(key) === source)
                return { models, source: "workspace" as const };
            }
            const cached = saved.get(key);
            const now = yield* Clock.currentTimeMillis;
            return cached && now - cached.at < MAX_AGE_MS
              ? { models: cached.models, source: "cached" as const }
              : null;
          }),
      });
    }),
  );
}
