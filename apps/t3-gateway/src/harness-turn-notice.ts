import { isUnexplainedHarnessTurn } from "@mend/domain/workbench";
import type { OrchestrationV2Notification } from "@mend/t3-contracts";

/** Native T3's words for background work that woke the agent without saying which. */
const UNEXPLAINED_SUMMARY = "Background activity updated";

/**
 * How a task notification's summary ended, read from the words after its quoted label: Claude
 * writes `Agent "x" completed`, `Background command "y" failed (exit code 1)`, `… was stopped`.
 * Only the icon depends on it, so anything unrecognised is `updated`.
 */
const outcomeOf = (summary: string): OrchestrationV2Notification["outcome"] => {
  const words = summary.replaceAll(/"[^"]*"/g, "");
  if (/\bfailed\b/i.test(words)) return "failed";
  if (/\b(stopped|killed|cancelled)\b/i.test(words)) return "cancelled";
  if (/\b(completed|finished)\b/i.test(words)) return "completed";
  return "updated";
};

/**
 * What a turn the harness opened on its own shows in T3: a notification row, as native T3 shows a
 * background wake (`notificationTurnItem`), never a user bubble. Its input is the task
 * notification's summary when one said why, else Mend's fallback words, which no one should read.
 */
export const harnessTurnNotification = (input: string): OrchestrationV2Notification => {
  const said = input.trim().split("\n")[0]?.trim() ?? "";
  return isUnexplainedHarnessTurn(input.trim()) || said.length === 0
    ? { source: { kind: "background_task" }, outcome: "updated", summary: UNEXPLAINED_SUMMARY }
    : { source: { kind: "background_task" }, outcome: outcomeOf(said), summary: said };
};
