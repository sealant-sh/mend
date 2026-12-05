import type { ServerUpsertKeybindingInput, ServerRemoveKeybindingInput } from "@mend/t3-contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  keptSettingsOf,
  type ModelPreferencesPatch,
  boundedModelPreferences,
  applyModelPreferencesPatch,
} from "../model-preferences.ts";
import {
  type PersonConfiguration,
  type PersonPreferencesPatch,
  applyPersonPreferences,
  upsertPersonKeybinding,
  removePersonKeybinding,
} from "../person-settings.ts";
import type { BearerSession } from "../state.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";

/**
 * The person's settings: model and person preferences, keybindings, and their changes.
 */
export const makeSettingsApi = (h: HubBase & HubState) => {
  const { settingsChanges, choiceState } = h;
  const settingsLock = Semaphore.makeUnsafe(1);
  const settings = (session: BearerSession) =>
    Effect.all([
      choiceState.modelPreferences(session.mendUser.id),
      choiceState.personConfiguration(session.mendUser.id),
    ]).pipe(Effect.map(([models, person]) => keptSettingsOf(models, person)));
  const updateModelPreferences = (session: BearerSession, patch: ModelPreferencesPatch) =>
    choiceState
      .updateModelPreferences(session.mendUser.id, (current) =>
        boundedModelPreferences(applyModelPreferencesPatch(current, patch)),
      )
      .pipe(
        Effect.flatMap((models) =>
          choiceState
            .personConfiguration(session.mendUser.id)
            .pipe(Effect.map((person) => keptSettingsOf(models, person))),
        ),
        Effect.tap((next) => settingsChanges.publish([next])),
        Effect.map((next) => next.settings),
        settingsLock.withPermits(1),
      );
  const changePersonConfiguration = <E>(
    session: BearerSession,
    change: (current: PersonConfiguration) => Result.Result<PersonConfiguration, E>,
  ) =>
    choiceState.updatePersonConfiguration(session.mendUser.id, change).pipe(
      Effect.flatMap((person) =>
        choiceState
          .modelPreferences(session.mendUser.id)
          .pipe(Effect.map((models) => keptSettingsOf(models, person))),
      ),
      Effect.tap((next) => settingsChanges.publish([next])),
      settingsLock.withPermits(1),
    );
  const updatePersonPreferences = (session: BearerSession, patch: PersonPreferencesPatch) =>
    changePersonConfiguration(session, (current) => applyPersonPreferences(current, patch)).pipe(
      Effect.map((next) => next.settings),
    );
  const upsertKeybinding = (
    session: BearerSession,
    binding: ServerUpsertKeybindingInput,
    path: string,
  ) =>
    changePersonConfiguration(session, (current) =>
      upsertPersonKeybinding(current, binding, path),
    ).pipe(Effect.map((next) => next.keybindings ?? []));
  const removeKeybinding = (session: BearerSession, binding: ServerRemoveKeybindingInput) =>
    changePersonConfiguration(session, (current) =>
      Result.succeed(removePersonKeybinding(current, binding)),
    ).pipe(Effect.map((next) => next.keybindings ?? []));
  const subscribeSettings = (session: BearerSession) =>
    Effect.gen(function* () {
      const changes = yield* settingsChanges.subscribe(() => true);
      const now = yield* settings(session);
      return Stream.concat(Stream.make(now), changes);
    });
  return {
    removeKeybinding,
    settings,
    subscribeSettings,
    updateModelPreferences,
    updatePersonPreferences,
    upsertKeybinding,
  };
};

export type SettingsApi = ReturnType<typeof makeSettingsApi>;
