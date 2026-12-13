import type { AgentTurnUsage } from "@mend/domain/workbench";

type Counter = Exclude<keyof AgentTurnUsage, "contextWindow" | "contextTokens">;
const COUNTERS: ReadonlyArray<Counter> = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "totalTokens",
];

export const combinedTurnUsage = (
  segments: ReadonlyArray<AgentTurnUsage | null>,
): AgentTurnUsage | null => {
  if (segments.length === 0) return null;
  const counter = (key: Counter): number | null =>
    segments.reduce<number | null>((sum, segment) => {
      const value = segment?.[key] ?? null;
      return sum === null || value === null ? null : sum + value;
    }, 0);
  const contextWindow = segments.reduce<number | null>(
    (last, segment) => segment?.contextWindow ?? last,
    null,
  );
  const contextTokens = segments.findLast(
    (segment) => segment?.contextTokens !== undefined,
  )?.contextTokens;
  const usage: AgentTurnUsage = {
    inputTokens: counter("inputTokens"),
    outputTokens: counter("outputTokens"),
    cachedInputTokens: counter("cachedInputTokens"),
    totalTokens: counter("totalTokens"),
    contextWindow,
    ...(contextTokens === undefined ? {} : { contextTokens }),
  };
  return COUNTERS.every((key) => usage[key] === null) && contextWindow === null ? null : usage;
};
