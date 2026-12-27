/**
 * Codex's sub-agents, read from the items its multi-agent v2 tools record. `spawn_agent` records a
 * `subAgentActivity` item of kind `started`; a message to the agent, an interrupt and the end of
 * the agent's work each record another item for the same agent thread. Codex sends `completed` by
 * itself when the agent finishes, whether or not the parent waits. It sends nothing for an agent
 * that fails, and `completed` carries no answer.
 *
 * Checked field by field, like `tasks.ts`: `data` is the harness's own JSON.
 */

const ACTIVITY_KINDS = ["started", "interacted", "interrupted", "completed"] as const;
export type CodexSubAgentActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface CodexSubAgentActivity {
  readonly kind: CodexSubAgentActivityKind;
  /** The agent's own Codex thread: its identity across every activity item. */
  readonly agentThreadId: string;
  /** Codex's name for the agent, under its parent's: `/root/readme`. */
  readonly agentPath: string;
  /** The model it started with; only `started` says, and only on newer Codex versions. */
  readonly model: string | null;
}

/** What the activity items say of an agent; `running` until one says it ended. */
export type CodexSubAgentStatus = "running" | "interrupted" | "completed";

const isRow = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const filled = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/** The sub-agent activity an item's `data` records; null for any other item. */
export const codexSubAgentActivityOf = (data: unknown): CodexSubAgentActivity | null => {
  if (!isRow(data) || data["type"] !== "subAgentActivity") return null;
  const kind = ACTIVITY_KINDS.find((known) => known === data["kind"]);
  const agentThreadId = filled(data["agentThreadId"]);
  const agentPath = filled(data["agentPath"]);
  if (kind === undefined || agentThreadId === null || agentPath === null) return null;
  return { kind, agentThreadId, agentPath, model: filled(data["model"]) };
};

/**
 * Where an agent stands after one more activity. `completed` always holds: an interrupted agent
 * given more work completes it. An interrupt changes only a running agent, since Codex also accepts
 * one for an agent that has already finished. A message says nothing of whether the agent works on
 * it, so it changes nothing.
 */
export const codexSubAgentStatusAfter = <Status extends string>(
  previous: Status,
  kind: CodexSubAgentActivityKind,
): Status | CodexSubAgentStatus => {
  if (kind === "completed") return "completed";
  return kind === "interrupted" && previous === "running" ? "interrupted" : previous;
};

/**
 * Whether an item's `data` is multi-agent v2's `wait`: it waits for any agent's message, and names
 * no agent and no state. The older `wait` names the agents it waits for.
 */
export const isCodexAgentWait = (data: unknown): boolean => {
  if (!isRow(data) || data["type"] !== "collabAgentToolCall" || data["tool"] !== "wait")
    return false;
  const receivers = data["receiverThreadIds"];
  const states = data["agentsStates"];
  return (
    (!Array.isArray(receivers) || receivers.length === 0) &&
    (!isRow(states) || Object.keys(states).length === 0)
  );
};
