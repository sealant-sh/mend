/**
 * One turn of the Mend session, as `mend acp` streams it, read by several of pi's model calls: pi
 * asks for the next part after each batch of tool calls, and every part continues this same turn.
 * It holds the updates the stream has not read yet and the state of every tool call.
 */
import type { AcpFailure } from "./acp-client.ts";
import type { SessionUpdate, ToolCallContent, ToolCallUpdate } from "./protocol.ts";

/** A tool call as the session has reported it so far: the fields of every update, merged. */
export interface CallFields {
  readonly title: string;
  readonly kind: string;
  readonly status: "pending" | "in_progress" | "completed" | "failed";
  readonly content: ReadonlyArray<ToolCallContent>;
  readonly locations: ReadonlyArray<{ readonly path: string }>;
  readonly rawInput: unknown;
  readonly rawOutput: unknown;
}

export class RemoteCall {
  readonly id: string;
  #fields: CallFields;
  readonly #listeners = new Set<() => void>();
  readonly settled: Promise<void>;
  #settle!: () => void;

  constructor(first: ToolCallUpdate) {
    this.id = first.toolCallId;
    this.#fields = {
      title: first.title ?? "Tool",
      kind: first.kind ?? "other",
      status: first.status ?? "pending",
      content: first.content ?? [],
      locations: first.locations ?? [],
      rawInput: first.rawInput,
      rawOutput: first.rawOutput,
    };
    this.settled = new Promise((resolve) => (this.#settle = resolve));
    if (this.done) this.#settle();
  }

  get fields(): CallFields {
    return this.#fields;
  }

  get done(): boolean {
    return this.#fields.status === "completed" || this.#fields.status === "failed";
  }

  apply(update: ToolCallUpdate): void {
    const previous = this.#fields;
    this.#fields = {
      title: update.title ?? previous.title,
      kind: update.kind ?? previous.kind,
      status: update.status ?? previous.status,
      content: update.content ?? previous.content,
      locations: update.locations ?? previous.locations,
      rawInput: update.rawInput === undefined ? previous.rawInput : update.rawInput,
      rawOutput: update.rawOutput === undefined ? previous.rawOutput : update.rawOutput,
    };
    for (const listener of this.#listeners) listener();
    if (this.done) this.#settle();
  }

  /** Called on every update until the returned function is called. */
  watch(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The turn ended without saying how this call ended. */
  abandon(): void {
    this.#settle();
  }
}

/** Something the stream turns into part of an assistant message. */
export type TurnEvent =
  | {
      readonly _tag: "Words";
      readonly channel: "text" | "thinking";
      readonly text: string;
      readonly messageId: string | null;
    }
  | { readonly _tag: "Call"; readonly call: RemoteCall };

/** How the turn ended. */
export type TurnOutcome =
  | { readonly _tag: "Ended"; readonly stopReason: string }
  | { readonly _tag: "Failed"; readonly failure: AcpFailure };

export class RemoteTurn {
  readonly #events: Array<TurnEvent> = [];
  readonly calls = new Map<string, RemoteCall>();
  #outcome: TurnOutcome | null = null;
  #wake: (() => void) | null = null;
  #ended!: () => void;
  /** Resolves when the turn has ended, however it ended. */
  readonly ended: Promise<void> = new Promise((resolve) => (this.#ended = resolve));
  /** Set when the person stopped it from pi. */
  stopped = false;

  get outcome(): TurnOutcome | null {
    return this.#outcome;
  }

  push(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const block = update.content;
        const text = block.type === "text" ? block.text : `[${block.name}](${block.uri})`;
        this.#events.push({
          _tag: "Words",
          channel: update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
          text,
          messageId: update.messageId ?? null,
        });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const known = this.calls.get(update.toolCallId);
        if (known === undefined) {
          const call = new RemoteCall(update);
          this.calls.set(call.id, call);
          this.#events.push({ _tag: "Call", call });
        } else known.apply(update);
        break;
      }
      default:
        return;
    }
    this.#wake?.();
  }

  end(outcome: TurnOutcome): void {
    if (this.#outcome !== null) return;
    this.#outcome = outcome;
    for (const call of this.calls.values()) call.abandon();
    this.#wake?.();
    this.#ended();
  }

  /** Put an event back at the front: the stream read one that belongs to the next part. */
  unread(event: TurnEvent): void {
    this.#events.unshift(event);
  }

  /**
   * The next event; null once the turn has ended and every event was read, or when `waitMs`
   * passes with nothing new. Without `waitMs` it waits until there is something.
   */
  async next(waitMs?: number, signal?: AbortSignal): Promise<TurnEvent | null> {
    while (this.#events.length === 0 && this.#outcome === null) {
      if (signal?.aborted === true) return null;
      let resolveWoke!: (woke: boolean) => void;
      const wait = new Promise<boolean>((resolve) => (resolveWoke = resolve));
      const settle = (value: boolean) => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolveWoke(value);
      };
      const onAbort = () => settle(false);
      const timer = waitMs === undefined ? undefined : setTimeout(() => settle(false), waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#wake = () => settle(true);
      const woke = await wait;
      this.#wake = null;
      if (!woke) return null;
    }
    return this.#events.shift() ?? null;
  }
}
