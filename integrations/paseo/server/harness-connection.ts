import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";

const closed = () => new Error("The Mend provider connection is closed");

/**
 * One provider connection over one ACP kit connection per agent (`mend acp --with <harness>`).
 * Paseo keeps a provider's connection for as long as the daemon runs, and the kit starts every
 * session with the launch it connected with, so a connection made before the Agent setting changed
 * would start every later session with the old agent. Here each new session and each catalog read
 * goes to the connection for the agent the setting names when it arrives; everything after that
 * follows its session. Events of every connection reach Paseo as one stream.
 */
export async function connectByHarness(input: {
  readonly harnessOf: () => Promise<string>;
  readonly connect: (harness: string) => Promise<ProviderConnection>;
}): Promise<ProviderConnection> {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const connections = new Map<string, Promise<ProviderConnection>>();
  /** The connection each open session and each pending request went to. */
  const bySession = new Map<string, ProviderConnection>();
  const byRequest = new Map<string, ProviderConnection>();
  /** Set by `close()` before it gathers the connections: nothing starts after it. */
  let closing = false;

  const connectionFor = (harness: string): Promise<ProviderConnection> => {
    const held = connections.get(harness);
    if (held !== undefined) return held;
    if (closing) return Promise.reject(closed());
    const made = input.connect(harness).then(async (connection) => {
      // A connection that lands after `close()` began is closed at once, never left running.
      if (closing) {
        await connection.close();
        throw closed();
      }
      connection.onEvent((event) => {
        if ("requestId" in event && typeof event.requestId === "string")
          byRequest.delete(event.requestId);
        for (const listener of listeners) listener(event);
      });
      return connection;
    });
    // A connection that failed to start is tried again next time, not kept failed.
    made.catch(() => connections.delete(harness));
    connections.set(harness, made);
    return made;
  };
  const current = async () => {
    const harness = await input.harnessOf();
    // The setting is read across an await: `close()` may have run meanwhile.
    if (closing) throw closed();
    return connectionFor(harness);
  };

  const first = await current();

  const routeOf = async (message: ProviderInput): Promise<ProviderConnection> => {
    if (message.type === "request.cancel") return byRequest.get(message.requestId) ?? first;
    if ("sessionId" in message && message.type !== "session.open") {
      const held = bySession.get(message.sessionId);
      if (held !== undefined) return held;
    }
    return current();
  };

  return {
    version: first.version,
    capabilities: first.capabilities,
    async send(message) {
      const connection = await routeOf(message);
      if (message.type === "session.open") bySession.set(message.sessionId, connection);
      if (message.type === "session.close") bySession.delete(message.sessionId);
      if ("requestId" in message && message.type !== "request.cancel")
        byRequest.set(message.requestId, connection);
      await connection.send(message);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closing = true;
      const all = await Promise.allSettled(connections.values());
      await Promise.all(
        all.flatMap((settled) => (settled.status === "fulfilled" ? [settled.value.close()] : [])),
      );
    },
  };
}
