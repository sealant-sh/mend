import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";

import { connectByHarness } from "./harness-connection";

/** A promise the test settles itself (the plugin's lib has no `Promise.withResolvers`). */
const deferred = <T>() => {
  const settle: { resolve: (value: T) => void } = { resolve: () => undefined };
  const promise = new Promise<T>((resolve) => {
    settle.resolve = resolve;
  });
  return { promise, resolve: (value: T) => settle.resolve(value) };
};

/** A kit connection that records what it was sent and can emit events. */
const fakeConnection = (harness: string) => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closed = false;
  const connection: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message"],
    async send(input) {
      sent.push(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closed = true;
    },
  };
  return {
    harness,
    connection,
    sent,
    emit: (event: ProviderEvent) => listeners.forEach((listener) => listener(event)),
    isClosed: () => closed,
  };
};

const setup = async () => {
  let setting: string = "claude";
  const made = new Map<string, ReturnType<typeof fakeConnection>>();
  const connection = await connectByHarness({
    harnessOf: async () => setting,
    connect: async (harness) => {
      const fake = fakeConnection(harness);
      made.set(harness, fake);
      return fake.connection;
    },
  });
  return { connection, made, choose: (harness: string) => (setting = harness) };
};

const open = (sessionId: string): ProviderInput => ({
  type: "session.open",
  requestId: `open-${sessionId}`,
  sessionId,
  config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
  history: "skip",
});
const prompt = (sessionId: string): ProviderInput => ({
  type: "session.prompt",
  sessionId,
  prompt: { clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [] } },
});

describe("connectByHarness", () => {
  it("starts a new session with the agent the setting names when it opens", async () => {
    const { connection, made, choose } = await setup();
    await connection.send(open("a"));
    choose("codex");
    await connection.send(open("b"));
    expect(made.get("claude")?.sent.map((input) => input.type)).toEqual(["session.open"]);
    expect(made.get("codex")?.sent.map((input) => input.type)).toEqual(["session.open"]);
  });

  it("keeps a session on the connection it opened on after the setting changes", async () => {
    const { connection, made, choose } = await setup();
    await connection.send(open("a"));
    choose("codex");
    await connection.send(prompt("a"));
    expect(made.get("claude")?.sent.map((input) => input.type)).toEqual([
      "session.open",
      "session.prompt",
    ]);
    expect(made.get("codex")).toBeUndefined();
  });

  it("reads the catalog of the agent the setting names, and cancels where it asked", async () => {
    const { connection, made, choose } = await setup();
    choose("codex");
    await connection.send({ type: "catalog", requestId: "c1" });
    await connection.send({ type: "request.cancel", requestId: "c1" });
    expect(made.get("codex")?.sent.map((input) => input.type)).toEqual([
      "catalog",
      "request.cancel",
    ]);
  });

  it("starts no connection once close has begun, even when the setting was read before it", async () => {
    const made: string[] = [];
    const second = deferred<string>();
    let reads = 0;
    const connection = await connectByHarness({
      // The first read answers at once; the next waits until the test releases it.
      harnessOf: () => (reads++ === 0 ? Promise.resolve("claude") : second.promise),
      connect: async (harness) => {
        made.push(harness);
        return fakeConnection(harness).connection;
      },
    });
    const opening = connection.send(open("b"));
    await connection.close();
    second.resolve("codex");
    await expect(opening).rejects.toThrow("closed");
    expect(made).toEqual(["claude"]);
  });

  it("passes on the events of every connection and closes them all", async () => {
    const { connection, made, choose } = await setup();
    const seen: string[] = [];
    connection.onEvent((event) => seen.push(event.type));
    choose("codex");
    await connection.send(open("b"));
    made.get("claude")?.emit({ type: "session.ready", requestId: "r1", sessionId: "a" });
    made.get("codex")?.emit({ type: "session.ready", requestId: "r2", sessionId: "b" });
    expect(seen).toEqual(["session.ready", "session.ready"]);
    await connection.close();
    expect([...made.values()].every((fake) => fake.isClosed())).toBe(true);
  });
});
