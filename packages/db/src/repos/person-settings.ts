import { defaultPersonSettings, PersonSettings } from "@mend/domain";
import type { AccountAppearance } from "@mend/domain/workbench";
import { eq } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { userAppearance, userAutomationSettings } from "../schema/workbench.ts";

/** One stored row as the domain reads it; no row is a person who never saved, on Mend's defaults. */
export const personSettingsFromRow = (
  row: typeof userAutomationSettings.$inferSelect | undefined,
): PersonSettings =>
  row === undefined
    ? defaultPersonSettings
    : new PersonSettings({
        autoTour: row.autoTour,
        autoSuggest: row.autoSuggest,
        autoName: row.autoName,
        autoLand: row.autoLand,
        backgroundSessions: row.backgroundSessions,
      });

const make: Effect.Effect<PersonSettingsRepo["Service"], never, MendDB> = Effect.gen(function* () {
  const db = yield* MendDB;
  return {
    appearance: Effect.fnUntraced(function* (userId: string) {
      const [row] = yield* db
        .select()
        .from(userAppearance)
        .where(eq(userAppearance.userId, userId))
        .pipe(Effect.orDie);
      return row?.appearance ?? null;
    }),
    setAppearance: Effect.fnUntraced(function* (userId: string, appearance: AccountAppearance) {
      yield* db
        .insert(userAppearance)
        .values({ userId, appearance })
        .onConflictDoUpdate({ target: userAppearance.userId, set: { appearance } })
        .pipe(Effect.orDie);
      return appearance;
    }),
    forUser: Effect.fnUntraced(function* (userId: string) {
      const [row] = yield* db
        .select()
        .from(userAutomationSettings)
        .where(eq(userAutomationSettings.userId, userId))
        .limit(1)
        .pipe(Effect.orDie);
      return personSettingsFromRow(row);
    }),
    set: Effect.fnUntraced(function* (userId: string, settings: PersonSettings) {
      const values = {
        autoTour: settings.autoTour,
        autoSuggest: settings.autoSuggest,
        autoName: settings.autoName,
        autoLand: settings.autoLand,
        backgroundSessions: settings.backgroundSessions,
      };
      const [row] = yield* db
        .insert(userAutomationSettings)
        .values({ userId, ...values })
        .onConflictDoUpdate({
          target: userAutomationSettings.userId,
          set: { ...values, updatedAt: yield* DateTime.nowAsDate },
        })
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined)
        return yield* Effect.die(new Error("person settings upsert returned no row"));
      return personSettingsFromRow(row);
    }),
  };
});

/**
 * A person's own automation switches (`PersonSettings`): what their sessions get, switch by switch.
 * Only the person writes their own, and nothing else is read in their place.
 */
export class PersonSettingsRepo extends Context.Service<
  PersonSettingsRepo,
  {
    /** Until the first save, keep each device's existing theme. */
    readonly appearance: (userId: string) => Effect.Effect<AccountAppearance | null>;
    readonly setAppearance: (
      userId: string,
      appearance: AccountAppearance,
    ) => Effect.Effect<AccountAppearance>;
    /** The person's own values; Mend's defaults when they never saved. */
    readonly forUser: (userId: string) => Effect.Effect<PersonSettings>;
    /** Replace the person's own values. */
    readonly set: (userId: string, settings: PersonSettings) => Effect.Effect<PersonSettings>;
  }
>()("@mend/db/repos/PersonSettingsRepo") {
  static readonly layer: Layer.Layer<PersonSettingsRepo, never, MendDB> = Layer.effect(
    PersonSettingsRepo,
    make,
  );
}
