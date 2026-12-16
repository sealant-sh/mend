import type { AgentConversationDto } from "@mend/agent-conversation";
import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import type { MendEvent } from "@mend/api-contracts/events";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyStreamed, conversationKey, followConversation } from "@/data/conversation-stream";
import {
  FOLLOWED_SETTLE_MS,
  followMachineEvents,
  invalidationsFor,
  RECORD_SETTLE_MS,
  SETTLE_MS,
} from "@/data/live-events";
import type { Machine } from "@/data/machine";
import { pairingKeyOf } from "@/data/pairing-key";

const at = { sessionId: "s1", projectId: "p1" } as const;

describe("what a machine's event reads again on the phone", () => {
  it("re-reads the session and its project for a session event, its record and landings too", () => {
    expect(invalidationsFor({ type: "session", ...at }, 0)).toEqual([
      { queryKey: ["session", "s1"] },
      { queryKey: ["transcript", "s1"] },
      { queryKey: ["session-landings", "s1"] },
      { queryKey: ["project", "p1"] },
    ]);
  });

  it("re-reads a conversation's items alone, and a record line its transcript alone", () => {
    expect(invalidationsFor({ type: "agent-conversation", ...at }, 0)).toEqual([
      { queryKey: ["session", "s1", "conversation"] },
    ]);
    expect(
      invalidationsFor({ type: "session-progress", ...at, sequence: "4", line: "…" }, 0),
    ).toEqual([{ queryKey: ["transcript", "s1"] }]);
  });

  it("re-reads the waiting line when what holds the next turn moved, as the web does", () => {
    expect(invalidationsFor({ type: "conversation-wait", ...at }, 0)).toEqual([
      { queryKey: ["session", "s1", "conversation", "waiting"], exact: true },
    ]);
  });

  it("re-reads what a terminal's login changes, and nothing for a device's", () => {
    const accounts = invalidationsFor({ type: "user", userId: "u1", facet: "accounts" }, 0);
    expect(accounts.map((each) => each.queryKey)).toContainEqual(["appearance"]);
    expect(accounts.map((each) => each.queryKey)).toContainEqual(["github-status"]);
    expect(invalidationsFor({ type: "user", userId: "u1", facet: "devices" }, 0)).toEqual([]);
  });

  it("re-reads a change's screens but never opens its review again", () => {
    const keys = invalidationsFor(
      { type: "session-change", changeId: "c1", worktreeId: "w1", ...at },
      0,
    ).map((each) => each.queryKey);
    expect(keys).toContainEqual(["change", "c1", "comments"]);
    expect(keys).toContainEqual(["change", "c1", "review-diff"]);
    expect(keys.some((key) => key[2] === "review-open")).toBe(false);
  });

  it("re-reads everything after a resync, and nothing for the retired queue", () => {
    expect(invalidationsFor({ type: "resync", reason: "subscribed" }, 0)).toEqual([
      { queryKey: [] },
    ]);
    expect(invalidationsFor({ type: "brief", changeId: "c1", issueId: "i1" }, 0)).toEqual([]);
  });
});

const unused = () => Promise.reject(new Error("only the machine's streams are followed here"));

/** A machine whose streams the test speaks on, by route. */
const fakeMachine = () => {
  const listeners = new Map<string, (data: unknown) => void>();
  const ends = new Map<string, () => void>();
  const subscribe: Machine["subscribe"] = (route, schema, onMessage, onEnd) => {
    const decode = Schema.decodeUnknownSync(schema);
    listeners.set(route, (data) => onMessage(decode(data)));
    if (onEnd !== undefined) ends.set(route, onEnd);
    return () => {
      listeners.delete(route);
      ends.get(route)?.();
      ends.delete(route);
    };
  };
  const machine: Machine = {
    key: pairingKeyOf({ url: "https://a.example", token: "t" }),
    connection: { url: "https://a.example", token: "t" },
    read: unused,
    write: unused,
    writeNoContent: unused,
    upload: () => ({ result: unused(), abort: () => undefined }),
    subscribe,
  };
  return {
    machine,
    say: (route: string, data: unknown) => listeners.get(route)?.(data),
    open: (route: string) => listeners.has(route),
  };
};

const conversation: AgentConversationDto = {
  turns: [
    {
      id: "turn-1",
      ordinal: 1,
      origin: "request",
      author: "dana",
      input: "hi",
      status: "running",
      error: null,
      createdAt: "2026-11-29T10:00:00.000Z",
    },
  ],
  items: [],
  requests: [],
};

const storedItem = (overrides: Record<string, unknown> = {}) => ({
  id: "item-1",
  sessionId: "s1",
  processId: "proc-1",
  turnId: "turn-1",
  seq: 3,
  providerItemId: "msg-1",
  kind: "assistant-message",
  status: "in-progress",
  title: null,
  text: "Hel",
  data: null,
  createdAt: "2026-11-29T10:00:01.000Z",
  updatedAt: "2026-11-29T10:00:01.000Z",
  ...overrides,
});

const decode = Schema.decodeUnknownSync(ConversationEvent);

describe("the phone's event stream", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("re-reads, once its stream is subscribed, only what it read before asking for it", async () => {
    const { machine, say } = fakeMachine();
    const client = new QueryClient();
    // Kept from the last launch, before the stream was asked for.
    client.setQueryData(["projects"], []);
    await vi.advanceTimersByTimeAsync(1_000);
    const stop = followMachineEvents(machine, client);
    await vi.advanceTimersByTimeAsync(20);
    // Read while the stream opened: after it was asked for, so nothing it missed.
    client.setQueryData(["project", "p1"], {});
    say("/events", { type: "opened" });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(client.getQueryState(["projects"])?.isInvalidated).toBe(true);
    expect(client.getQueryState(["project", "p1"])?.isInvalidated).toBe(false);
    stop();
  });

  it("gathers a burst of pointers into one read of each query, a busy record's more slowly", async () => {
    const { machine, say } = fakeMachine();
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stop = followMachineEvents(machine, client);
    const process: MendEvent = { type: "session-process", ...at };
    say("/events", process);
    say("/events", process);
    say("/events", { type: "session-progress", ...at, sequence: "1", line: "a" });
    say("/events", { type: "session-progress", ...at, sequence: "2", line: "b" });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      ["session", "s1"],
      ["project", "p1"],
    ]);
    await vi.advanceTimersByTimeAsync(RECORD_SETTLE_MS);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey).slice(2)).toEqual([
      ["transcript", "s1"],
    ]);
    stop();
  });

  it("lets a followed conversation's pointers wait, since its stream brought the words", async () => {
    const { machine, say } = fakeMachine();
    const client = new QueryClient();
    client.setQueryData(conversationKey("s1"), conversation);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stopEvents = followMachineEvents(machine, client);
    const stopConversation = followConversation(machine, client, "s1");
    say("/sessions/s1/stream", { type: "item.upsert", item: storedItem() });
    say("/events", { type: "agent-conversation", ...at });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FOLLOWED_SETTLE_MS);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // Once the stream stops, a pointer reads at once again.
    stopConversation();
    say("/events", { type: "agent-conversation", ...at });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stopEvents();
  });
});

describe("a conversation followed from its stream on the phone", () => {
  const held = () => {
    const client = new QueryClient();
    client.setQueryData(conversationKey("s1"), conversation);
    const items = () => client.getQueryData<AgentConversationDto>(conversationKey("s1"))?.items;
    return { client, items };
  };

  it("puts the words in the item as they are said, keeping them past a stored copy", () => {
    const { client, items } = held();
    applyStreamed(client, "s1", decode({ type: "item.upsert", item: storedItem() }));
    const delta = (offset: number, words: string) =>
      decode({
        type: "item.delta",
        processId: "proc-1",
        providerTurnId: "t",
        providerItemId: "msg-1",
        offset,
        delta: words,
      });
    applyStreamed(client, "s1", delta(3, "lo"));
    applyStreamed(client, "s1", delta(5, ", wor"));
    expect(items()?.[0]?.text).toBe("Hello, wor");
    applyStreamed(
      client,
      "s1",
      decode({ type: "item.upsert", item: storedItem({ seq: 4, text: "Hello" }) }),
    );
    expect(items()?.[0]?.text).toBe("Hello, wor");
    applyStreamed(
      client,
      "s1",
      decode({
        type: "item.completed",
        item: storedItem({ seq: 5, status: "completed", text: "Hello." }),
      }),
    );
    expect(items()?.[0]).toMatchObject({ text: "Hello.", status: "completed" });
  });

  it("reads the conversation again for a turn that moved, missed events, or an item of an unknown turn", () => {
    const { client, items } = held();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    // The resync every stream opens with: the conversation beside it is current.
    applyStreamed(client, "s1", decode({ type: "resync", reason: "subscribed" }));
    expect(invalidate).not.toHaveBeenCalled();
    applyStreamed(client, "s1", decode({ type: "resync", reason: "expired" }));
    applyStreamed(
      client,
      "s1",
      decode({ type: "turn.completed", processId: "proc-1", providerTurnId: "t" }),
    );
    applyStreamed(
      client,
      "s1",
      decode({ type: "item.upsert", item: storedItem({ turnId: "turn-9" }) }),
    );
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(items()).toEqual([]);
  });

  it("reads once more after a read under way when the stream says it missed something", async () => {
    const client = new QueryClient();
    const key = conversationKey("s1");
    const answers: Array<(conversation: AgentConversationDto) => void> = [];
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => new Promise<AgentConversationDto>((resolve) => void answers.push(resolve)),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    answers[0]?.(conversation);
    await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(conversation));
    // A read begins (a pointer), and before it is answered the stream says events were missed.
    void client.refetchQueries({ queryKey: key, exact: true });
    expect(answers).toHaveLength(2);
    applyStreamed(client, "s1", decode({ type: "resync", reason: "expired" }));
    answers[1]?.(conversation);
    // The read under way may have been answered before what was missed: it is read once more.
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    const later: AgentConversationDto = {
      ...conversation,
      turns: conversation.turns.map((turn) => ({ ...turn, status: "completed" })),
    };
    answers[2]?.(later);
    await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(later));
    unsubscribe();
  });
});
