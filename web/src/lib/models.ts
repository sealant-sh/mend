import type { AgentModels } from "#/api/generated.ts";

export type ModelChoice = NonNullable<AgentModels["models"]>[number];

/**
 * What the model and effort pickers offer (docs/blood-agents.md, "Model and effort"): the agent's
 * own list for the person's login, newest; "" each for the agent's default. The list fills the
 * pickers; the agent alone decides what it takes.
 */

/** The model the agent's list marks its default, if it marks one. */
export const defaultModel = (list: AgentModels | undefined): ModelChoice | undefined => list?.models?.find((m) => m.default);

/** The efforts model `id` takes ("" its default model's): none when the list doesn't say. */
export const effortsOf = (list: AgentModels | undefined, id: string): ReadonlyArray<string> => {
  const m = id === "" ? defaultModel(list) : list?.models?.find((x) => x.id === id);
  return m?.efforts ?? [];
};

/** The models to pick among: the default's own entry is the "Default" choice, not a second one. */
export const choices = (list: AgentModels | undefined): ReadonlyArray<ModelChoice> => (list?.models ?? []).filter((m) => m.id !== "default");

/**
 * A model's name as the picker's button shows it. The default is "Default model", never a name: a
 * repository's own settings may name another. A choice the list doesn't hold shows by its id.
 */
export const modelLabel = (list: AgentModels | undefined, id: string): string => (id === "" ? "Default model" : (list?.models?.find((m) => m.id === id)?.name ?? id));

/** An effort as the picker shows it. */
export const effortLabel = (effort: string): string => (effort === "" ? "Default effort" : `${effort.charAt(0).toUpperCase()}${effort.slice(1)} effort`);

/** The effort that stays when the model changes: one the new model doesn't take goes back to its default. */
export const effortFor = (list: AgentModels | undefined, model: string, effort: string): string => {
  if (effort === "") return "";
  const takes = effortsOf(list, model);
  return takes.length === 0 || takes.includes(effort) ? effort : "";
};
