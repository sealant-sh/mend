import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { QueryClient } from "@tanstack/react-query";
import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import { readConversation } from "@/data/agent-conversation";
import { applyStreamed, conversationKey } from "@/data/conversation-stream";
import type { Machine } from "@/data/machine";
import { pairingKeyOf } from "@/data/pairing-key";

vi.mock("@react-native-async-storage/async-storage", async () => ({
  default: (await import("@/test/memory-storage")).storage,
}));
vi.mock("expo-secure-store", async () => (await import("@/test/memory-storage")).secureStore);
vi.mock("expo-notifications", () => ({}));

const at = "2026-12-02T10:00:00.000Z";
const turn = {
  id: "turn-1",
  ordinal: 1,
  input: "make the page",
  status: "running",
  error: null,
  createdAt: at,
};
const item = (seq: number, kind = "assistant-message") => ({
  id: `item-${seq}`,
  sessionId: "s1",
  processId: "proc-1",
  providerItemId: `provider-${seq}`,
  seq,
  turnId: "turn-1",
  kind,
  status: "completed",
  title: null,
  text: `item ${seq}`,
  data: null,
  createdAt: at,
  updatedAt: at,
});

/** A machine whose items are `stored`, noting where each read of them started. */
const machineWith = (stored: Array<ReturnType<typeof item>>) => {
  const readsAfter: Array<number> = [];
  const refused = () => Promise.reject(new Error("only reads are made here"));
  const machine: Machine = {
    key: pairingKeyOf({ url: "https://a.example", token: "t" }),
    connection: { url: "https://a.example", token: "t" },
    read: <T>(route: string): Promise<T> => {
      const url = new URL(route, "https://a.example");
      let answer: unknown = [];
      if (url.pathname.endsWith("/turns")) answer = [turn];
      if (url.pathname.endsWith("/items")) {
        const after = Number(url.searchParams.get("after"));
        readsAfter.push(after);
        answer = stored.filter((each) => each.seq > after);
      }
      // The fake answers what the real machine would; the caller parses it.
      return Promise.resolve(answer as T);
    },
    write: refused,
    writeNoContent: refused,
    upload: () => ({ result: refused(), abort: () => undefined }),
    subscribe: () => () => undefined,
  };
  return { machine, readsAfter };
};

describe("the phone's read of a conversation", () => {
  it("reads on from the last item a read took, not past an item only the stream brought", async () => {
    const stored = [item(1), item(2)];
    const { machine, readsAfter } = machineWith(stored);
    const client = new QueryClient();
    const key = conversationKey("s1");
    client.setQueryData(key, await readConversation(machine, client, "s1"));

    // The stream brings item 4 as the agent stores it; item 3, a page published from outside
    // the agent, is stored too but never streamed.
    stored.push(item(3, "page"), item(4));
    applyStreamed(
      client,
      "s1",
      Schema.decodeUnknownSync(ConversationEvent)({ type: "item.upsert", item: item(4) }),
    );
    client.setQueryData(key, await readConversation(machine, client, "s1"));

    expect(readsAfter).toEqual([0, 2]);
    expect(
      client
        .getQueryData<{ readonly items: ReadonlyArray<{ readonly seq: number }> }>(key)
        ?.items.map((each) => each.seq)
        .toSorted((a, b) => a - b),
    ).toEqual([1, 2, 3, 4]);
  });
});
