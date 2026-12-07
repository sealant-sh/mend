/**
 * What one call of pi to the `mend` provider is. pi sends its whole transcript every time; none of
 * it goes to Mend except the words the person just typed. Which call that is comes from pi's own
 * record of the message (its `message_end`), never from guessing at the transcript's tail:
 *
 * - **Prompt**: messages the person sent and Mend has not had are in the request, after the last
 *   assistant message. Mend gets their text, in order, as one new turn; each is sent once.
 * - **Continuation**: the request ends with results of tool calls of the turn running now. Mend
 *   gets nothing; the stream reads on.
 * - **Stray**: anything else, such as pi's compaction or tree summary, another extension's direct
 *   call, or results of a turn this pi no longer follows after a restart. Mend gets nothing.
 */
import { remoteOf } from "./tool-calls.ts";
import type { RemoteTurn } from "./turn.ts";

/** The part of a pi message this reads. */
export interface RequestMessage {
  readonly role: string;
  readonly timestamp?: number;
  readonly content?: unknown;
  readonly toolCallId?: string;
}

/**
 * The person's messages pi has recorded (`message_end`) and Mend has not had yet, oldest first, by
 * their timestamps. pi can put several in one request (queued follow-ups, `followUpMode: "all"`).
 */
export type PendingPrompts = ReadonlyArray<number>;

export type RequestKind =
  | {
      readonly _tag: "Prompt";
      readonly text: string;
      readonly hadImages: boolean;
      /** The pending messages this prompt delivers, each exactly once. */
      readonly delivered: PendingPrompts;
    }
  | { readonly _tag: "Continuation"; readonly turn: RemoteTurn }
  /** Tool results of a turn this pi does not follow any more (pi restarted, or the turn ended). */
  | { readonly _tag: "StaleContinuation" }
  | { readonly _tag: "Stray" };

const isBlock = (value: unknown): value is { readonly type: unknown } =>
  typeof value === "object" && value !== null && "type" in value;

/** The text of a user message and whether it carried images. */
const textOf = (content: unknown): { readonly text: string; readonly hadImages: boolean } => {
  if (typeof content === "string") return { text: content, hadImages: false };
  if (!Array.isArray(content)) return { text: "", hadImages: false };
  const blocks: ReadonlyArray<unknown> = content;
  const text = blocks
    .flatMap((block) => {
      if (!isBlock(block) || block.type !== "text" || !("text" in block)) return [];
      return typeof block.text === "string" ? [block.text] : [];
    })
    .join("\n");
  return { text, hadImages: blocks.some((block) => isBlock(block) && block.type === "image") };
};

/** `pending` without the messages `delivered` (one entry each, in case two share a timestamp). */
export const withoutDelivered = (
  pending: PendingPrompts,
  delivered: PendingPrompts,
): PendingPrompts => {
  const left = [...pending];
  for (const timestamp of delivered) {
    const at = left.indexOf(timestamp);
    if (at !== -1) left.splice(at, 1);
  }
  return left;
};

export const classifyRequest = (
  messages: ReadonlyArray<RequestMessage>,
  pending: PendingPrompts,
  turn: RemoteTurn | null,
): RequestKind => {
  let lastAssistant = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index]?.role === "assistant") {
      lastAssistant = index;
      break;
    }
  const since = messages.slice(lastAssistant + 1);
  // Every pending message in this request, in the order the person sent them, delivered together.
  let unmatched = [...pending];
  const prompts = since.filter((message) => {
    if (message.role !== "user" || message.timestamp === undefined) return false;
    const at = unmatched.indexOf(message.timestamp);
    if (at === -1) return false;
    unmatched = [...unmatched.slice(0, at), ...unmatched.slice(at + 1)];
    return true;
  });
  if (prompts.length > 0) {
    const parts = prompts.map((message) => textOf(message.content));
    return {
      _tag: "Prompt",
      text: parts
        .map((part) => part.text)
        .filter((part) => part !== "")
        .join("\n\n"),
      hadImages: parts.some((part) => part.hadImages),
      delivered: prompts.flatMap((message) =>
        message.timestamp === undefined ? [] : [message.timestamp],
      ),
    };
  }
  // Messages another extension adds between the parts of a turn do not reach Mend either.
  const results = since.filter((message) => message.role === "toolResult");
  if (results.length === 0) return { _tag: "Stray" };
  const ours = results.every((message) => {
    const remote = message.toolCallId === undefined ? null : remoteOf(message.toolCallId);
    return remote !== null && turn?.calls.has(remote.id) === true;
  });
  if (ours && turn !== null) return { _tag: "Continuation", turn };
  return results.some(
    (message) => message.toolCallId !== undefined && remoteOf(message.toolCallId) !== null,
  )
    ? { _tag: "StaleContinuation" }
    : { _tag: "Stray" };
};
