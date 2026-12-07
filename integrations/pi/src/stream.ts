/**
 * The `mend` provider's stream: one part of a Mend turn as one of pi's assistant messages. A part
 * ends with the session's next tool calls (pi then draws them and asks for the next part) or with
 * the turn's end. pi's own model never runs: the words, thinking and calls are the session's.
 */
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";

import { withoutSecrets } from "./acp-client.ts";
import { piCallsOf } from "./tool-calls.ts";
import type { RemoteTurn } from "./turn.ts";

/**
 * How long a part waits, after the session's first tool call, for more that started with it. The
 * session's parallel calls start together; a call that starts later shows in the next part.
 */
export const SIBLING_WINDOW_MS = 150;

const emptyMessage = (model: Model<Api>): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "pending",
  timestamp: Date.now(),
});

/** A message that is only `text`, ending the request: what pi shows when there is no turn to read. */
export const sayOnly = (
  model: Model<Api>,
  text: string,
  asError: boolean,
): AssistantMessageEventStream => {
  const stream = createAssistantMessageEventStream();
  const message = emptyMessage(model);
  if (asError) {
    message.stopReason = "error";
    message.errorMessage = withoutSecrets(text);
    stream.push({ type: "error", reason: "error", error: message });
  } else {
    message.content.push({ type: "text", text });
    message.stopReason = "stop";
    stream.push({ type: "start", partial: message });
    stream.push({ type: "text_start", contentIndex: 0, partial: message });
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
    stream.push({ type: "done", reason: "stop", message });
  }
  stream.end();
  return stream;
};

export interface PartInput {
  readonly model: Model<Api>;
  /** The turn, or one still starting; a string is why it could not start, in words for the person. */
  readonly turn: RemoteTurn | Promise<RemoteTurn | string>;
  /** The folder pi runs in: paths under it are shown relative to it. */
  readonly folder: string;
  readonly signal: AbortSignal | undefined;
  /** The person pressed Esc (or pi is quitting): the owner decides whether to stop the turn. */
  readonly onAbort: () => void;
  /** Words for a turn that failed: Mend's message, or why Mend could not be reached. */
  readonly failureText: (turn: RemoteTurn) => string;
  readonly siblingWindowMs?: number;
}

/** The next part of `turn`, as one assistant message. */
export const streamPart = (input: PartInput): AssistantMessageEventStream => {
  const stream = createAssistantMessageEventStream();
  const message = emptyMessage(input.model);
  const { signal } = input;
  const aborted = () => signal?.aborted === true;
  const window = input.siblingWindowMs ?? SIBLING_WINDOW_MS;
  let open: {
    readonly channel: "text" | "thinking";
    readonly index: number;
    readonly id: string | null;
  } | null = null;

  const close = () => {
    if (open === null) return;
    const block = message.content[open.index];
    // Words stream in pieces, so a URL's password or a Mend token can span two of them: the whole
    // block is redacted as it closes, in the message pi keeps.
    if (block?.type === "text") block.text = withoutSecrets(block.text);
    else if (block?.type === "thinking") block.thinking = withoutSecrets(block.thinking);
    if (block?.type === "text")
      stream.push({
        type: "text_end",
        contentIndex: open.index,
        content: block.text,
        partial: message,
      });
    else if (block?.type === "thinking")
      stream.push({
        type: "thinking_end",
        contentIndex: open.index,
        content: block.thinking,
        partial: message,
      });
    open = null;
  };

  const finish = (reason: "stop" | "toolUse") => {
    close();
    message.stopReason = reason;
    stream.push({ type: "done", reason, message });
    stream.end();
  };

  const fail = (reason: "aborted" | "error", text: string) => {
    close();
    message.stopReason = reason;
    message.errorMessage = withoutSecrets(text);
    stream.push({ type: "error", reason, error: message });
    stream.end();
  };

  const words = (channel: "text" | "thinking", text: string, id: string | null) => {
    if (open === null || open.channel !== channel || open.id !== id) {
      close();
      message.content.push(
        channel === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      );
      open = { channel, index: message.content.length - 1, id };
      stream.push({
        type: channel === "text" ? "text_start" : "thinking_start",
        contentIndex: open.index,
        partial: message,
      });
    }
    const block = message.content[open.index];
    if (block?.type === "text") block.text += text;
    else if (block?.type === "thinking") block.thinking += text;
    stream.push({
      type: channel === "text" ? "text_delta" : "thinking_delta",
      contentIndex: open.index,
      delta: text,
      partial: message,
    });
  };

  const run = async () => {
    const onAbort = () => input.onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const turn = await input.turn;
      stream.push({ type: "start", partial: message });
      // Mend's own trouble (signed out, mend missing, the server down) is said as text: as a pi
      // error, pi would add that it may be a pi bug.
      if (typeof turn === "string") {
        words("text", turn, null);
        return finish("stop");
      }
      let calls = 0;
      for (;;) {
        if (aborted()) return fail("aborted", "Stopped");
        const event = await turn.next(calls > 0 ? window : undefined, signal);
        if (event === null) break;
        if (event._tag === "Words") {
          // Words after a call belong to the next part, after pi has drawn the call.
          if (calls > 0) {
            turn.unread(event);
            break;
          }
          words(event.channel, event.text, event.messageId);
          continue;
        }
        close();
        for (const call of piCallsOf(event.call.id, event.call.fields, input.folder)) {
          const toolCall: ToolCall = {
            type: "toolCall",
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          };
          message.content.push(toolCall);
          const index = message.content.length - 1;
          stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: message });
          calls += 1;
        }
      }
      if (aborted()) return fail("aborted", "Stopped");
      if (calls > 0) return finish("toolUse");
      const outcome = turn.outcome;
      if (outcome?._tag === "Failed") {
        words("text", input.failureText(turn), null);
        return finish("stop");
      }
      if (outcome?._tag === "Ended" && outcome.stopReason === "cancelled" && turn.stopped)
        return fail("aborted", "Stopped");
      if (outcome?._tag === "Ended" && outcome.stopReason === "cancelled")
        words("text", "The turn was stopped in Mend.", null);
      return finish("stop");
    } catch (error) {
      return fail("error", error instanceof Error ? error.message : String(error));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
  void run();
  return stream;
};
