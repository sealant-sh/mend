
import { ProjectScript } from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  NO_MODEL_PREFERENCES,
  type KeptModelPreferences,
  type ModelPreferences,
} from "./model-preferences.ts";
import {
  NO_PERSON_CONFIGURATION,
  PersonConfiguration,
  type KeptPersonConfiguration,
} from "./person-settings.ts";
import {
  GatewayStateError,
  type ModelPreferencesRead,
  type NextChoices,
  decodeEffortRows,
  decodeModeRows,
  decodeModelPreferencesRow,
  decodeModelPreferencesVersion,
  decodeModelRows,
  decodeProjectScriptsRows,
  decodeSpeedRows,
  encodeModelPreferencesRow,
  encodeProjectScripts,
  keptOrNone,
  GatewayDatabase,
} from "./state.ts";

/** A person's next choices (mode, model, effort, speed), model preferences, configuration and project scripts. */
export interface GatewayChoiceStateShape {
  /** The permission mode a person chose for a session's next launch; null clears it. */
  readonly setNextMode: (
    mendUserId: string,
    sessionId: string,
    mode: "bypass" | "ask" | null,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Every next-launch mode a person chose, by session. */
  readonly listNextModes: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, "bypass" | "ask">, GatewayStateError>;
  /**
   * The model and reasoning effort a person chose for a session's next launch, written together:
   * an absent field stays as it is, null clears it.
   */
  readonly setNextChoices: (
    mendUserId: string,
    sessionId: string,
    choices: NextChoices,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Every next-launch effort a person chose, by session. */
  readonly listNextEfforts: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, GatewayStateError>;
  /** Each person's service tier for the next new turn, independent of queued turns. */
  readonly listNextSpeeds: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, "standard" | "fast">, GatewayStateError>;
  /** A person's model favorites, hidden models and model order; unset until a client sets them. */
  readonly modelPreferences: (
    mendUserId: string,
  ) => Effect.Effect<KeptModelPreferences, GatewayStateError>;
  /**
   * Replaces a person's model preferences with `change` of the kept ones and counts the write,
   * read and written in one step, so two clients' changes never lose one another. Answers what
   * was kept.
   */
  readonly updateModelPreferences: <E>(
    mendUserId: string,
    change: (current: ModelPreferences) => Result.Result<ModelPreferences, E>,
  ) => Effect.Effect<KeptModelPreferences, GatewayStateError | E>;
  /** Client preferences and shortcuts, scoped to the paired person. */
  readonly personConfiguration: (
    mendUserId: string,
  ) => Effect.Effect<KeptPersonConfiguration, GatewayStateError>;
  /** Reads and replaces one person's configuration synchronously, so concurrent clients do not lose edits. */
  readonly updatePersonConfiguration: <E>(
    mendUserId: string,
    change: (current: PersonConfiguration) => Result.Result<PersonConfiguration, E>,
  ) => Effect.Effect<KeptPersonConfiguration, GatewayStateError | E>;
  /** Every next-launch model a person chose, by session. */
  readonly listNextModels: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, GatewayStateError>;
  /** Keeps the project actions a person saved for a project, or, for null, lets go of them. */
  readonly setProjectScripts: (
    mendUserId: string,
    projectId: string,
    scripts: ReadonlyArray<ProjectScript> | null,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Project id → the project actions the person saved for it. */
  readonly listProjectScripts: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<ProjectScript>>, GatewayStateError>;
}

/** A person's next choices (mode, model, effort, speed), model preferences, configuration and project scripts. */
export class GatewayChoiceState extends Context.Service<GatewayChoiceState, GatewayChoiceStateShape>()(
  "@mend/t3-gateway/GatewayChoiceState",
) {}

export const makeGatewayChoiceState: Effect.Effect<GatewayChoiceStateShape, never, GatewayDatabase> = Effect.gen(function* () {
    const { database, run, transaction, decoded } = yield* GatewayDatabase;
    const readModelPreferences = (mendUserId: string): ModelPreferencesRead => {
      const row = database
        .prepare(
          "SELECT favorites, provider_model_preferences, version FROM model_preferences WHERE mend_user_id = ?",
        )
        .get(mendUserId);
      if (row === undefined) return { version: 0, kept: Result.succeed(NO_MODEL_PREFERENCES) };
      return {
        version: decodeModelPreferencesVersion(row).version,
        kept: Result.map(decodeModelPreferencesRow(row), (kept) => ({
          favorites: kept.favorites,
          providerModelPreferences: kept.provider_model_preferences,
        })),
      };
    };
    const decodePersonRow = Schema.decodeUnknownSync(
      Schema.Struct({
        version: Schema.Number,
        configuration: Schema.fromJsonString(PersonConfiguration),
      }),
    );
    const readPersonConfiguration = (mendUserId: string): KeptPersonConfiguration => {
      const row = database
        .prepare("SELECT configuration, version FROM person_settings WHERE mend_user_id = ?")
        .get(mendUserId);
      return row === undefined
        ? { version: 0, configuration: NO_PERSON_CONFIGURATION }
        : decodePersonRow(row);
    };
    const setNextMode = (mendUserId: string, sessionId: string, mode: "bypass" | "ask" | null) =>
      run("setNextMode", () => {
        if (mode === null) {
          database
            .prepare("DELETE FROM next_modes WHERE mend_user_id = ? AND mend_session_id = ?")
            .run(mendUserId, sessionId);
          return;
        }
        database
          .prepare(
            "INSERT OR REPLACE INTO next_modes (mend_user_id, mend_session_id, permission_mode) VALUES (?, ?, ?)",
          )
          .run(mendUserId, sessionId, mode);
      });
    const listNextModes = (mendUserId: string) =>
      run("listNextModes", () =>
        database
          .prepare("SELECT mend_session_id, permission_mode FROM next_modes WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listNextModes", decodeModeRows)),
        Effect.map(
          (rows): ReadonlyMap<string, "bypass" | "ask"> =>
            new Map(rows.map((row) => [row.mend_session_id, row.permission_mode] as const)),
        ),
      );
    const setNextChoices = (mendUserId: string, sessionId: string, choices: NextChoices) =>
      transaction("setNextChoices", () => {
        const write = (
          table: "next_models" | "next_efforts" | "next_speeds",
          column: "model" | "effort" | "speed",
        ) => {
          const value = choices[column];
          if (value === undefined) return;
          if (value === null) {
            database
              .prepare(`DELETE FROM ${table} WHERE mend_user_id = ? AND mend_session_id = ?`)
              .run(mendUserId, sessionId);
            return;
          }
          database
            .prepare(
              `INSERT OR REPLACE INTO ${table} (mend_user_id, mend_session_id, ${column}) VALUES (?, ?, ?)`,
            )
            .run(mendUserId, sessionId, value);
        };
        write("next_models", "model");
        write("next_efforts", "effort");
        write("next_speeds", "speed");
      });
    const listNextEfforts = (mendUserId: string) =>
      run("listNextEfforts", () =>
        database
          .prepare("SELECT mend_session_id, effort FROM next_efforts WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listNextEfforts", decodeEffortRows)),
        Effect.map(
          (rows): ReadonlyMap<string, string> =>
            new Map(rows.map((row) => [row.mend_session_id, row.effort] as const)),
        ),
      );
    const listNextSpeeds = (mendUserId: string) =>
      run("listNextSpeeds", () =>
        database
          .prepare("SELECT mend_session_id, speed FROM next_speeds WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listNextSpeeds", decodeSpeedRows)),
        Effect.map(
          (rows): ReadonlyMap<string, "standard" | "fast"> =>
            new Map(rows.map((row) => [row.mend_session_id, row.speed] as const)),
        ),
      );
    const modelPreferences = (mendUserId: string) =>
      run("modelPreferences", () => readModelPreferences(mendUserId)).pipe(
        Effect.flatMap((kept) => keptOrNone(mendUserId, kept)),
      );
    const updateModelPreferences = <E>(
      mendUserId: string,
      change: (current: ModelPreferences) => Result.Result<ModelPreferences, E>,
    ) =>
      run("updateModelPreferences", () => {
        const read = readModelPreferences(mendUserId);
        const version = read.version + 1;
        const next = change(Result.getOrElse(read.kept, () => NO_MODEL_PREFERENCES));
        if (Result.isSuccess(next)) {
          const row = encodeModelPreferencesRow({
            favorites: next.success.favorites,
            provider_model_preferences: next.success.providerModelPreferences,
          });
          database
            .prepare(
              "INSERT OR REPLACE INTO model_preferences (mend_user_id, favorites, provider_model_preferences, version) VALUES (?, ?, ?, ?)",
            )
            .run(mendUserId, row.favorites, row.provider_model_preferences, version);
        }
        return { read, version, next };
      }).pipe(
        Effect.tap(({ read }) => keptOrNone(mendUserId, read)),
        Effect.flatMap(({ version, next }) =>
          Effect.map(Effect.fromResult(next), (preferences) => ({ version, preferences })),
        ),
      );
    const personConfiguration = (mendUserId: string) =>
      run("personConfiguration", () => readPersonConfiguration(mendUserId));
    const updatePersonConfiguration = <E>(
      mendUserId: string,
      change: (current: PersonConfiguration) => Result.Result<PersonConfiguration, E>,
    ) =>
      run("updatePersonConfiguration", (): Result.Result<KeptPersonConfiguration, E> => {
        const current = readPersonConfiguration(mendUserId);
        const next = change(current.configuration);
        if (Result.isFailure(next)) return Result.fail(next.failure);
        const kept = { version: current.version + 1, configuration: next.success };
        database
          .prepare(
            "INSERT OR REPLACE INTO person_settings (mend_user_id, configuration, version) VALUES (?, ?, ?)",
          )
          .run(mendUserId, JSON.stringify(kept.configuration), kept.version);
        return Result.succeed(kept);
      }).pipe(Effect.flatMap(Effect.fromResult));
    const listNextModels = (mendUserId: string) =>
      run("listNextModels", () =>
        database
          .prepare("SELECT mend_session_id, model FROM next_models WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listNextModels", decodeModelRows)),
        Effect.map(
          (rows): ReadonlyMap<string, string> =>
            new Map(rows.map((row) => [row.mend_session_id, row.model] as const)),
        ),
      );
    const setProjectScripts = (
      mendUserId: string,
      projectId: string,
      scripts: ReadonlyArray<ProjectScript> | null,
    ) =>
      Effect.gen(function* () {
        if (scripts === null) {
          return yield* run("setProjectScripts", () => {
            database
              .prepare("DELETE FROM project_scripts WHERE mend_user_id = ? AND mend_project_id = ?")
              .run(mendUserId, projectId);
          });
        }
        const encoded = yield* encodeProjectScripts(scripts).pipe(
          Effect.mapError(
            (cause) => new GatewayStateError({ operation: "setProjectScripts", cause }),
          ),
        );
        yield* run("setProjectScripts", () => {
          database
            .prepare(
              "INSERT OR REPLACE INTO project_scripts (mend_user_id, mend_project_id, scripts) VALUES (?, ?, ?)",
            )
            .run(mendUserId, projectId, encoded);
        });
      });
    const listProjectScripts = (mendUserId: string) =>
      run("listProjectScripts", () =>
        database
          .prepare("SELECT mend_project_id, scripts FROM project_scripts WHERE mend_user_id = ?")
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listProjectScripts", decodeProjectScriptsRows)),
        Effect.map(
          (rows): ReadonlyMap<string, ReadonlyArray<ProjectScript>> =>
            new Map(rows.map((row) => [row.mend_project_id, row.scripts] as const)),
        ),
      );

    return GatewayChoiceState.of({
      setNextMode,
      listNextModes,
      setNextChoices,
      listNextEfforts,
      listNextSpeeds,
      modelPreferences,
      updateModelPreferences,
      personConfiguration,
      updatePersonConfiguration,
      listNextModels,
      setProjectScripts,
      listProjectScripts,
    });
  });

export const GatewayChoiceStateLive: Layer.Layer<GatewayChoiceState, never, GatewayDatabase> = Layer.effect(
  GatewayChoiceState,
  makeGatewayChoiceState,
);
