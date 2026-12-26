import type {
  AgentEventItem,
  AgentItemStatus,
  AgentTaskAgent,
  AgentTaskData,
  AgentTaskStatus,
} from "@mend/domain/workbench";
import { Option, Schema } from "effect";

import { Count, isUnknownArray, type JsonObject, stringField, tolerant } from "./wire.ts";

/**
 * Claude's background tasks as Mend records them. Claude reports each task (a workflow, a
 * background agent or command) on `system` lines: `task_started`, `task_progress` (a workflow's
 * carries its phases and agents), `task_updated` and `task_notification`. They keep arriving after
 * the turn that started the task has ended, so the item stays on that turn and grows there.
 */

/** Agent previews are for a glance; the record keeps the full result. */
const PREVIEW_LIMIT = 240;

const preview = (text: string | null): string | null =>
  text === null || text.length <= PREVIEW_LIMIT ? text : `${text.slice(0, PREVIEW_LIMIT - 1)}…`;

/** The task subtypes this module folds; every other `system` line is not a task's. */
export const isTaskSubtype = (subtype: string | null): boolean =>
  subtype === "task_started" ||
  subtype === "task_progress" ||
  subtype === "task_updated" ||
  subtype === "task_notification";

const taskStatus = (raw: string | null): AgentTaskStatus | null => {
  switch (raw) {
    case "pending":
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "killed":
    case "stopped":
      return "stopped";
    case "paused":
      return "paused";
    default:
      return null;
  }
};

/** A phase of a `workflow_progress` snapshot. */
const WorkflowPhaseWire = Schema.Struct({
  type: Schema.Literal("workflow_phase"),
  index: Count,
  title: Schema.String,
});

/** An agent of a `workflow_progress` snapshot; one without an index is dropped. */
const WorkflowAgentWire = Schema.Struct({
  type: Schema.Literal("workflow_agent"),
  index: Count,
  label: tolerant(Schema.String),
  phaseIndex: tolerant(Count),
  state: tolerant(Schema.String),
  startedAt: Schema.optionalKey(Schema.Unknown),
  blocked: tolerant(Schema.Boolean),
  model: tolerant(Schema.String),
  tokens: tolerant(Count),
  toolCalls: tolerant(Count),
  durationMs: tolerant(Count),
  lastToolName: tolerant(Schema.String),
  error: tolerant(Schema.String),
  resultPreview: tolerant(Schema.String),
});
type WorkflowAgentWire = typeof WorkflowAgentWire.Type;

const decodeWorkflowEntry = Schema.decodeUnknownOption(
  Schema.Union([WorkflowPhaseWire, WorkflowAgentWire]),
);

/** The usage a `task_progress` or `task_notification` line reports so far. */
const TaskUsageWire = Schema.Struct({
  total_tokens: tolerant(Count),
  tool_uses: tolerant(Count),
  duration_ms: tolerant(Count),
});
const decodeTaskUsage = Schema.decodeUnknownOption(TaskUsageWire);

/** What a `task_updated` line changes. */
const TaskPatchWire = Schema.Struct({
  status: tolerant(Schema.String),
  description: tolerant(Schema.String),
  error: tolerant(Schema.String),
});
const decodeTaskPatch = Schema.decodeUnknownOption(TaskPatchWire);

/**
 * A workflow agent's state, in words a reader needs: queued, running, done or error. Claude says
 * `start` (queued until it has a start time), `progress`, `done` or `error`.
 */
const agentState = (entry: WorkflowAgentWire): string => {
  if (entry.blocked === true) return "error";
  const state = entry.state ?? null;
  if (state === "start") return entry.startedAt === undefined ? "queued" : "running";
  if (state === "progress" || state === null) return "running";
  return state;
};

const workflowAgent = (entry: WorkflowAgentWire): AgentTaskAgent => ({
  index: entry.index,
  label: entry.label ?? `agent ${entry.index}`,
  phaseIndex: entry.phaseIndex ?? null,
  state: agentState(entry),
  model: entry.model ?? null,
  tokens: entry.tokens ?? null,
  toolCalls: entry.toolCalls ?? null,
  durationMs: entry.durationMs ?? null,
  lastTool: entry.lastToolName ?? null,
  preview: preview(entry.error ?? entry.resultPreview ?? null),
});

/** Phases and agents from a `workflow_progress` snapshot; null when the line carries none. */
const workflowProgress = (value: unknown): Pick<AgentTaskData, "phases" | "agents"> | null => {
  if (!isUnknownArray(value)) return null;
  const phases: Array<AgentTaskData["phases"][number]> = [];
  const agents: Array<AgentTaskAgent> = [];
  for (const raw of value) {
    const entry = Option.getOrNull(decodeWorkflowEntry(raw));
    if (entry?.type === "workflow_phase") phases.push({ index: entry.index, title: entry.title });
    else if (entry?.type === "workflow_agent") agents.push(workflowAgent(entry));
  }
  return {
    phases: phases.toSorted((a, b) => a.index - b.index),
    agents: agents.toSorted((a, b) => a.index - b.index),
  };
};

const withUsage = (data: AgentTaskData, value: unknown): AgentTaskData =>
  Option.match(decodeTaskUsage(value), {
    onNone: () => data,
    onSome: (usage) => ({
      ...data,
      totalTokens: usage.total_tokens ?? data.totalTokens,
      toolUses: usage.tool_uses ?? data.toolUses,
      durationMs: usage.duration_ms ?? data.durationMs,
    }),
  });

const started = (taskId: string, message: JsonObject): AgentTaskData => ({
  taskId,
  taskType: stringField(message, "task_type") ?? "task",
  workflow: stringField(message, "workflow_name"),
  description: stringField(message, "description") ?? "",
  status: "running",
  summary: null,
  error: null,
  phases: [],
  agents: [],
  totalTokens: null,
  toolUses: null,
  durationMs: null,
  toolUseId: stringField(message, "tool_use_id"),
});

/**
 * Fold one task line into what is known of the task. A line for a task never seen starting (one
 * started before Mend attached) starts it from what the line itself says.
 */
export const foldTaskLine = (
  previous: AgentTaskData | undefined,
  subtype: string,
  message: JsonObject,
): AgentTaskData | null => {
  const taskId = stringField(message, "task_id");
  if (taskId === null) return null;
  const base = previous ?? started(taskId, message);
  switch (subtype) {
    case "task_started":
      return previous === undefined ? base : { ...previous, status: "running" };
    case "task_progress": {
      const progress = workflowProgress(message["workflow_progress"]);
      const doing = stringField(message, "description")?.trim() ?? "";
      const said = doing.length === 0 ? base : { ...base, progress: doing };
      return withUsage(progress === null ? said : { ...said, ...progress }, message["usage"]);
    }
    case "task_updated": {
      const patch = Option.getOrNull(decodeTaskPatch(message["patch"]));
      if (patch === null) return base;
      return {
        ...base,
        status: taskStatus(patch.status ?? null) ?? base.status,
        description: patch.description ?? base.description,
        error: patch.error ?? base.error,
      };
    }
    case "task_notification":
      return withUsage(
        {
          ...base,
          status: taskStatus(stringField(message, "status")) ?? base.status,
          summary: stringField(message, "summary") ?? base.summary,
        },
        message["usage"],
      );
    default:
      return null;
  }
};

const itemStatus = (status: AgentTaskStatus): AgentItemStatus => {
  switch (status) {
    case "running":
    case "paused":
      return "in-progress";
    case "failed":
      return "failed";
    case "completed":
    case "stopped":
      return "completed";
  }
};

const taskTitle = (data: AgentTaskData): string => {
  switch (data.taskType) {
    case "local_workflow":
      return data.workflow === null ? "Workflow" : `Workflow ${data.workflow}`;
    case "local_agent":
      return "Background agent";
    case "local_bash":
      return "Background command";
    default:
      return "Background task";
  }
};

/** One line a renderer that knows nothing of tasks can still show. */
const taskText = (data: AgentTaskData): string => {
  const parts = [data.description];
  if (data.agents.length > 0) {
    const done = data.agents.filter((agent) => agent.state === "done").length;
    parts.push(`${done}/${data.agents.length} agents done`);
  }
  if (data.totalTokens !== null) parts.push(`${data.totalTokens} tokens`);
  parts.push(data.summary ?? data.status);
  return parts.filter((part) => part !== "").join(" · ");
};

export const taskItemId = (taskId: string): string => `task:${taskId}`;

/** The task as an item on the turn that started it. */
export const taskItem = (data: AgentTaskData, providerTurnId: string): AgentEventItem => ({
  providerItemId: taskItemId(data.taskId),
  providerTurnId,
  kind: "task",
  status: itemStatus(data.status),
  title: taskTitle(data),
  text: taskText(data),
  data,
});
