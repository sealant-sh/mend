/**
 * The choices a person makes for the next turn — model, thinking, mode and whether the agent
 * asks before acting — as ACP session config options, and back.
 */
import {
  EFFORT_LEVELS,
  type EffortLevel,
  type HarnessModelCatalog,
  isSelectableHarness,
  type PermissionMode,
  type TurnSelection,
} from "@mend/domain/workbench";

import type { ConfigOption, ConfigOptionValue } from "./protocol.ts";

/** What the next turn runs with. Null model and effort are the harness's defaults. */
export interface Choice {
  readonly model: string | null;
  readonly effort: EffortLevel | null;
  readonly mode: "default" | "plan";
  /** `bypass` is Mend's default for every conversation: a workspace is isolated. */
  readonly approvals: "bypass" | "ask";
}

export const DEFAULT_CHOICE: Choice = {
  model: null,
  effort: null,
  mode: "default",
  approvals: "bypass",
};

/** The value a config option says for "the harness's own default". */
const DEFAULT_VALUE = "default";

const MODES: ReadonlyArray<ConfigOptionValue> = [
  { value: "default", name: "Default", description: "The agent works on the request" },
  { value: "plan", name: "Plan", description: "The agent plans and changes nothing" },
];

const APPROVALS: ReadonlyArray<ConfigOptionValue> = [
  { value: "bypass", name: "Off", description: "The agent acts in its workspace without asking" },
  { value: "ask", name: "On", description: "The agent stops for your approval before it acts" },
];

/**
 * The session's config options, in the order a tool should show them. With `approvalsPinned`,
 * the tool's own permission setting decides Ask before acting, so the option is left out: one
 * thing never has two controls.
 */
export const configOptionsOf = (
  catalog: HarnessModelCatalog | undefined,
  choice: Choice,
  approvalsPinned: boolean,
): ReadonlyArray<ConfigOption> => {
  const models: ReadonlyArray<ConfigOptionValue> = [
    { value: DEFAULT_VALUE, name: "Default", description: "The harness's default model" },
    ...(catalog?.models ?? []).map((model) => ({ value: model.id, name: model.label })),
  ];
  const model = choice.model ?? DEFAULT_VALUE;
  const efforts: ReadonlyArray<ConfigOptionValue> = [
    { value: DEFAULT_VALUE, name: "Default" },
    ...(catalog?.efforts ?? []).map((effort) => ({ value: effort, name: effort })),
  ];
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: models.some((option) => option.value === model) ? model : DEFAULT_VALUE,
      options: models,
    },
    {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: choice.effort ?? DEFAULT_VALUE,
      options: efforts,
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: choice.mode,
      options: MODES,
    },
    ...(approvalsPinned
      ? []
      : [
          {
            id: "approvals",
            name: "Ask before acting",
            description:
              "Whether the agent stops for your approval before it runs a command or edits a file",
            category: "_approvals" as const,
            type: "select" as const,
            currentValue: choice.approvals,
            options: APPROVALS,
          },
        ]),
  ];
};

/** The choice with Ask before acting as `--approvals` set it; unchanged when it set nothing. */
export const withApprovalsPin = (choice: Choice, pin: Choice["approvals"] | null): Choice =>
  pin === null ? choice : { ...choice, approvals: pin };

/** The choice with one option set; a string saying why when the value is not one it offers. */
export const withConfigValue = (
  choice: Choice,
  configId: string,
  value: string,
  catalog: HarnessModelCatalog | undefined,
): Choice | string => {
  switch (configId) {
    case "model":
      if (value === DEFAULT_VALUE) return { ...choice, model: null };
      return (catalog?.models ?? []).some((model) => model.id === value)
        ? { ...choice, model: value }
        : `This harness offers no model ${value}`;
    case "thought_level": {
      if (value === DEFAULT_VALUE) return { ...choice, effort: null };
      const effort = EFFORT_LEVELS.find((level) => level === value);
      return effort !== undefined && (catalog?.efforts ?? []).includes(effort)
        ? { ...choice, effort }
        : `This harness takes no ${value} thinking`;
    }
    case "mode":
      return value === "default" || value === "plan"
        ? { ...choice, mode: value }
        : `No mode ${value}`;
    case "approvals":
      return value === "bypass" || value === "ask"
        ? { ...choice, approvals: value }
        : `Ask before acting is on or off, not ${value}`;
    default:
      return `No option ${configId}`;
  }
};

/** The selection a turn runs with; null for a harness that takes no choice per turn. */
export const selectionOf = (harness: string, choice: Choice): TurnSelection | null =>
  isSelectableHarness(harness)
    ? {
        harness,
        model: choice.model,
        effort: choice.effort,
        interactionMode: choice.mode,
        permissionMode: choice.approvals,
      }
    : null;

/**
 * The choice a session reopened in a tool starts with: the model, thinking and permission mode
 * its newest turn ran with, so a reload never turns "Ask before acting" off behind the person's
 * back. A turn that predates per-turn permission ran with its agent's launch mode. The mode is
 * not carried over: a plan is asked for, turn by turn.
 */
export const choiceOfSession = (
  turns: ReadonlyArray<{ readonly ordinal: number; readonly selection: TurnSelection | null }>,
  launchPermission: PermissionMode | null,
): Choice => {
  const newest = turns
    .filter((turn) => turn.selection !== null)
    .reduce<{ readonly ordinal: number; readonly selection: TurnSelection | null } | undefined>(
      (latest, turn) => (latest === undefined || turn.ordinal > latest.ordinal ? turn : latest),
      undefined,
    )?.selection;
  return {
    model: newest?.model ?? null,
    effort: newest?.effort ?? null,
    mode: "default",
    approvals: newest?.permissionMode ?? launchPermission ?? DEFAULT_CHOICE.approvals,
  };
};
