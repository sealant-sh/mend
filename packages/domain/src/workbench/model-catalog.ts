import {
  EFFORT_LEVELS,
  FAST_CAPABLE_HARNESSES,
  HARNESS_EFFORTS,
  HARNESSES_CHOOSING_THEIR_OWN_MODEL,
  type EffortLevel,
  type SpeedMode,
} from "./harness-launch.ts";

/**
 * The server-owned model catalog (docs/models-audit.md): one list per harness, read by every
 * picker and applied by every launch. No client carries a model id of its own; the phone, the
 * web, the desktop, the CLI and VS Code read `GET /harnesses/models` and offer what it says.
 */

/**
 * The catalog as any reader holds it: the class (`./model-catalog-schema.ts`), or the same shape read off the wire by a
 * client with no schema runtime (the phone). Every helper below takes this, so a plain JSON
 * answer and a decoded instance are the same thing to the picker.
 */
export interface HarnessModelCatalogView {
  readonly harness: string;
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly isDefault: boolean;
    readonly efforts: ReadonlyArray<EffortLevel> | null;
    readonly speeds?: ReadonlyArray<SpeedMode>;
  }>;
  readonly defaultModel: string | null;
  readonly efforts: ReadonlyArray<EffortLevel>;
  readonly fastCapable: boolean;
}

/**
 * A harness's catalog from its listed models: the default is the one flagged, else the first,
 * except for a harness that chooses its own model (`HARNESSES_CHOOSING_THEIR_OWN_MODEL`), which
 * has a default only when one is flagged.
 */
export const harnessCatalogFields = <M extends HarnessModelCatalogView["models"][number]>(
  harness: string,
  models: ReadonlyArray<M>,
) => ({
  harness,
  models,
  defaultModel:
    models.find((model) => model.isDefault)?.id ??
    (HARNESSES_CHOOSING_THEIR_OWN_MODEL.has(harness) ? null : models[0]?.id) ??
    null,
  // Only an explicit model row can grant Persistent, including when restoring an unknown ID.
  efforts:
    harness === "codex"
      ? EFFORT_LEVELS.filter((level) => level !== "persistent")
      : (HARNESS_EFFORTS[harness] ?? EFFORT_LEVELS),
  fastCapable: FAST_CAPABLE_HARNESSES.has(harness),
});

/** The efforts to offer for a model: its own when it takes fewer, else the harness's. */
export const catalogEfforts = (
  catalog: HarnessModelCatalogView,
  model: string | null,
): ReadonlyArray<EffortLevel> =>
  catalog.models.find((entry) => entry.id === model)?.efforts ?? catalog.efforts;

/** A model's label when the catalog lists it, else the id as given. */
export const catalogModelLabel = (catalog: HarnessModelCatalogView, model: string): string =>
  catalog.models.find((entry) => entry.id === model)?.label ?? model;

/**
 * An effort the model takes: the one asked for when it does, else the highest it does, so a saved
 * `ultra` sent to claude, or to a codex model that stops at `max`, never fails a launch. Null when
 * none was asked for or the harness takes no effort flag.
 */
export const clampEffort = (
  catalog: HarnessModelCatalogView,
  model: string | null,
  effort: EffortLevel | null | undefined,
): EffortLevel | null => {
  if (effort === undefined || effort === null) return null;
  const taken = catalogEfforts(catalog, model);
  return taken.includes(effort) ? effort : (taken.at(-1) ?? null);
};

/** A launch's model and effort as the server runs and records them. */
export interface ResolvedLaunchOptions {
  /** The model the harness is told to run; null for a harness with no catalog. */
  readonly model: string | null;
  /** The effort passed; null is the harness's own default. */
  readonly effort: EffortLevel | null;
}

const trimmed = (value: string | null | undefined): string | null => {
  const body = value?.trim() ?? "";
  return body === "" ? null : body;
};

/**
 * What a launch runs: the model the request named, else the harness's default from the catalog;
 * the effort clamped to what that model takes. A model the catalog does not list is passed through
 * as named, since harnesses accept ids the list does not know yet.
 */
export const resolveLaunchOptions = (
  catalog: HarnessModelCatalogView,
  requested: {
    readonly model?: string | null | undefined;
    readonly effort?: EffortLevel | null | undefined;
  },
): ResolvedLaunchOptions => {
  const model = trimmed(requested.model) ?? catalog.defaultModel;
  return { model, effort: clampEffort(catalog, model, requested.effort) };
};

// ─── the picker, headless ────────────────────────────────────────────────────

/** A model row as the picker shows it. */
export interface ModelPickerItem {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly selected: boolean;
}

/** An effort row; `effort` null is the harness's own default. */
export interface EffortPickerItem {
  readonly effort: EffortLevel | null;
  readonly label: string;
  readonly selected: boolean;
}

/** What a person last chose for a harness; null means they chose nothing. */
export interface ModelPickerChoice {
  readonly model: string | null;
  readonly effort: EffortLevel | null;
}

/**
 * The picker's state for one harness: what to list, what is selected, and what to send. Built
 * once here; each client only draws it (docs/models-audit.md, decision 7).
 */
export interface ModelPicker {
  /** An explicit ID survives a catalog refresh. Only an absent choice takes the default. */
  readonly model: string | null;
  /** The effective effort: the sticky choice when the model takes it, else the highest it does. */
  readonly effort: EffortLevel | null;
  /**
   * The pill's word: the model's label, the id when unlisted, `default` when the harness chooses
   * its own (`HARNESSES_CHOOSING_THEIR_OWN_MODEL`), `model` when there is nothing to pick.
   */
  readonly modelLabel: string;
  readonly models: ReadonlyArray<ModelPickerItem>;
  /** The harness's default first, then the efforts the effective model takes. */
  readonly efforts: ReadonlyArray<EffortPickerItem>;
  /** Whether there is anything to pick: a harness with no catalog hides the model control. */
  readonly hasModels: boolean;
  readonly speeds: ReadonlyArray<SpeedMode>;
  readonly fastCapable: boolean;
}

export const modelPicker = (
  catalog: HarnessModelCatalogView,
  choice: ModelPickerChoice,
): ModelPicker => {
  const model = trimmed(choice.model) ?? catalog.defaultModel;
  const rows = [...catalog.models];
  if (model !== null && !rows.some((entry) => entry.id === model)) {
    rows.push({ id: model, label: model, isDefault: false, efforts: null });
  }
  const effort = clampEffort(catalog, model, choice.effort);
  const speeds: ReadonlyArray<SpeedMode> =
    catalog.models.find((row) => row.id === model)?.speeds ??
    (catalog.fastCapable ? ["standard", "fast"] : ["standard"]);
  return {
    model,
    effort,
    modelLabel:
      model !== null
        ? catalogModelLabel(catalog, model)
        : catalog.models.length > 0
          ? "default"
          : "model",
    models: rows.map((entry) => ({
      id: entry.id,
      label: entry.label,
      // The one a launch runs when none is named: the flagged row, else the first (`defaultModel`).
      isDefault: entry.id === catalog.defaultModel,
      selected: entry.id === model,
    })),
    efforts: [
      { effort: null, label: "default", selected: effort === null },
      ...catalogEfforts(catalog, model).map((level) => ({
        effort: level,
        label: level,
        selected: effort === level,
      })),
    ],
    hasModels: rows.length > 0,
    speeds,
    fastCapable: speeds.includes("fast"),
  };
};

/**
 * The picker before the catalog has answered, or when the server has none to give (an older
 * server, a request that failed): nothing to list, the sticky choice passes through as it is, and
 * the server resolves the default and the clamp. Nothing a person chose is dropped while a request
 * is in flight.
 */
export const pendingModelPicker = (harness: string, choice: ModelPickerChoice): ModelPicker => {
  const catalog = harnessCatalogFields(harness, []);
  const effort = clampEffort(catalog, null, choice.effort);
  return {
    model: choice.model,
    effort,
    modelLabel: choice.model ?? "model",
    models: [],
    efforts: [
      { effort: null, label: "default", selected: effort === null },
      ...catalog.efforts.map((level) => ({
        effort: level,
        label: level,
        selected: effort === level,
      })),
    ],
    hasModels: false,
    speeds: catalog.fastCapable ? ["standard", "fast"] : ["standard"],
    fastCapable: catalog.fastCapable,
  };
};

/**
 * The picker for one harness out of the server's answer: `undefined` is an answer not yet in
 * (`pendingModelPicker`), a list without the harness is a harness nobody listed models for.
 */
export const modelPickerFor = (
  catalogs: ReadonlyArray<HarnessModelCatalogView> | undefined,
  harness: string,
  choice: ModelPickerChoice,
): ModelPicker =>
  catalogs === undefined
    ? pendingModelPicker(harness, choice)
    : modelPicker(
        catalogs.find((catalog) => catalog.harness === harness) ??
          harnessCatalogFields(harness, []),
        choice,
      );

/** The model and effort fields a launch request carries for this picker state; absent means unset. */
export const pickerLaunchFields = (
  picker: Pick<ModelPicker, "model" | "effort">,
): { readonly model?: string; readonly effort?: EffortLevel } => ({
  ...(picker.model === null ? {} : { model: picker.model }),
  ...(picker.effort === null ? {} : { effort: picker.effort }),
});

/**
 * The words a session line carries for the model it runs on: the label when the catalog knows
 * the id, the id otherwise, and the effort when one was chosen. Null when nothing was recorded.
 */
export const sessionModelLine = (
  catalog: HarnessModelCatalogView | null,
  session: { readonly model: string | null; readonly effort: EffortLevel | null },
): string | null => {
  if (session.model === null && session.effort === null) return null;
  const parts: Array<string> = [];
  if (session.model !== null) {
    parts.push(catalog === null ? session.model : catalogModelLabel(catalog, session.model));
  }
  if (session.effort !== null) parts.push(session.effort);
  return parts.join(" · ");
};
