import { describe, expect, it } from "@effect/vitest";
import type { AgentEvent } from "@mend/domain/workbench";
import { Effect } from "effect";

import { CodexAdapter } from "../src/index.ts";
import { ignore, makeWire } from "./steering-wire.ts";

const THREAD = "native";
const TURN = "turn-1";

const started = (id: string) => ({
  method: "item/started",
  params: { threadId: THREAD, turnId: TURN, item: { type: "agentMessage", id, text: "" } },
});
const delta = (id: string, words: string) => ({
  method: "item/agentMessage/delta",
  params: { threadId: THREAD, turnId: TURN, itemId: id, delta: words },
});
const completed = (id: string, text: string) => ({
  method: "item/completed",
  params: { threadId: THREAD, turnId: TURN, item: { type: "agentMessage", id, text } },
});

/** The messages the turn ends with, by item, as their last update left them. */
const messages = (events: ReadonlyArray<AgentEvent>) => {
  const last = new Map<string, { readonly status: string; readonly text: string | null }>();
  for (const event of events)
    if (event._tag === "item.updated" && event.item.kind === "assistant-message")
      last.set(event.item.providerItemId, { status: event.item.status, text: event.item.text });
  return [...last.values()];
};

/** Runs one Codex turn made of `frames` and returns every event the adapter told. */
const turnOf = (frames: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    let push: (value: unknown) => void = ignore;
    const wire = yield* makeWire((frame) => {
      if (typeof frame["id"] !== "number") return;
      push({
        id: frame["id"],
        result: frame["method"] === "thread/start" ? { thread: { id: THREAD } } : {},
      });
    });
    push = wire.push;
    const events: AgentEvent[] = [];
    yield* CodexAdapter.start(wire.transport, {
      cwd: "/repo",
      permissionMode: "ask",
      onEvent: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    });
    wire.push({ method: "turn/started", params: { threadId: THREAD, turn: { id: TURN } } });
    for (const frame of frames) wire.push(frame);
    wire.push({
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: TURN, status: "completed" } },
    });
    yield* wire.drain;
    return events;
  });

describe("Codex retried message", () => {
  // As Codex 0.160.1 wrote it on a check VM (SLNT-1496): a response lost mid-stream, never
  // completed, then the retry under a new id. The reply read the lost words, cut mid-sentence,
  // followed by the retry's from its heading.
  it.effect("reads a message Codex sampled again once, from the retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* turnOf([
          started("msg_lost"),
          delta("msg_lost", "## Keys on a ring\n\nA hash ring pla"),
          started("msg_retry"),
          delta("msg_retry", "## Keys on a circle\n\n"),
          delta("msg_retry", "A hash ring places servers."),
          completed("msg_retry", "## Keys on a circle\n\nA hash ring places servers."),
        ]);
        expect(messages(events)).toEqual([
          { status: "completed", text: "## Keys on a circle\n\nA hash ring places servers." },
        ]);
      }),
    ),
  );

  it.effect("keeps a finished message and the next one apart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* turnOf([
          started("msg_first"),
          delta("msg_first", "Reading the files."),
          completed("msg_first", "Reading the files."),
          started("msg_second"),
          delta("msg_second", "Done."),
          completed("msg_second", "Done."),
        ]);
        expect(messages(events)).toEqual([
          { status: "completed", text: "Reading the files." },
          { status: "completed", text: "Done." },
        ]);
      }),
    ),
  );
});
