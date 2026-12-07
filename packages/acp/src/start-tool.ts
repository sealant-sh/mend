import { Effect } from "effect";

import type { SessionUpdate } from "./protocol.ts";

/** A prompt that may hold the start's tool call open. */
export interface StartHolder {
  startToolOpen: boolean;
}

/**
 * The tool call a bridge shows while a session starts: the handoff, then the agent. One per
 * bridge; a start the person stopped leaves it for the next prompt to take up.
 */
export const makeStartTool = (
  localId: string,
  send: (update: SessionUpdate) => Effect.Effect<void>,
) => {
  const toolCallId = `mend-start:${localId}`;
  const lines: Array<string> = [];
  let sent = false;
  const content = () => [
    { type: "content" as const, content: { type: "text" as const, text: lines.join("\n") } },
  ];

  /** Open the start's tool call, or take up the one a stopped start left. */
  const open = (prompt: StartHolder) =>
    Effect.suspend(() => {
      prompt.startToolOpen = true;
      if (sent)
        return send({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      sent = true;
      return send({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Starting the Mend session",
        kind: "other",
        status: "in_progress",
      });
    });

  const step = (line: string) =>
    Effect.suspend(() => {
      lines.push(line);
      return send({ sessionUpdate: "tool_call_update", toolCallId, content: content() });
    });

  const close = (prompt: StartHolder, status: "completed" | "failed", line: string) =>
    Effect.suspend(() => {
      if (!prompt.startToolOpen) return Effect.void;
      prompt.startToolOpen = false;
      lines.push(line);
      return send({ sessionUpdate: "tool_call_update", toolCallId, status, content: content() });
    });

  return { open, step, close };
};
