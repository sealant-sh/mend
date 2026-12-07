/**
 * Mend's models as pi lists them: one per value of the session's Model option, from `mend acp`,
 * never from a list in this extension. pi's thinking level picks the session's Thinking option.
 */
import type { ConfigOption } from "./protocol.ts";
import type { Catalog } from "./settings.ts";

/** The value of Mend's options that means "the agent's own default". */
export const DEFAULT_VALUE = "default";

/** pi's thinking levels Mend has under the same name. */
const SHARED_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type SharedLevel = (typeof SHARED_LEVELS)[number];
const isSharedLevel = (level: string): level is SharedLevel =>
  SHARED_LEVELS.some((shared) => shared === level);

/** The catalog `mend acp`'s options describe. */
export const catalogOf = (options: ReadonlyArray<ConfigOption>): Catalog | null => {
  const models = options.find((option) => option.id === "model");
  if (models === undefined) return null;
  const efforts = options.find((option) => option.id === "thought_level");
  return {
    models: models.options.map((option) => ({ id: option.value, name: option.name })),
    efforts: (efforts?.options ?? [])
      .map((option) => option.value)
      .filter((value) => value !== DEFAULT_VALUE),
  };
};

/** Large enough that pi never compacts a transcript it does not own; Mend keeps the history. */
const CONTEXT_WINDOW = 100_000_000;

/** pi's model entries for a catalog; one "default" entry when there is no catalog yet. */
export const providerModels = (catalog: Catalog | null) => {
  const models = catalog?.models.length ? catalog.models : [{ id: DEFAULT_VALUE, name: "Default" }];
  const efforts = catalog?.efforts ?? [];
  const thinkingLevelMap = {
    // "off" in pi is the agent's own default in Mend.
    off: DEFAULT_VALUE,
    minimal: null,
    ...Object.fromEntries(
      SHARED_LEVELS.map((level) => [level, efforts.includes(level) ? level : null]),
    ),
  };
  return models.map((model) => ({
    id: model.id,
    // The agent's name is not in it: the session's agent is fixed when it starts (/mend agent).
    name: model.id === DEFAULT_VALUE ? "Mend (the agent's default model)" : `Mend · ${model.name}`,
    reasoning: efforts.length > 0,
    thinkingLevelMap,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    maxTokens: 1_000_000,
  }));
};

/** The Thinking value a turn runs with for pi's level; the agent's default when Mend has none. */
export const thoughtLevelOf = (level: string | undefined, catalog: Catalog | null): string =>
  level !== undefined && isSharedLevel(level) && (catalog?.efforts ?? []).includes(level)
    ? level
    : DEFAULT_VALUE;
