import { setTimeout as wait } from "node:timers/promises";

import { MendEvent } from "@mend/api-contracts/events";
import { subscribeSse } from "@mend/api-contracts/sse";
import * as vscode from "vscode";

import {
  isRecord,
  stringField,
  parseProject,
  parseSession,
  parseArray,
  parseHarnessModelCatalog,
  parseProjectDetail,
  parseSessionProcess,
  parsePendingRequests,
  parseLanding,
  pointerOf,
  parseSessionDetail,
  type PendingRequest,
  type StreamSignal,
} from "./client-data.js";
import type { ConnectionStore, HeldConnection, MendConnection } from "./config.js";
import { BoundClient } from "./handoff-client.js";
import { MendApiError, requestMend } from "./mend-http.js";
import {
  parseMembers,
  parseRetirement,
  parseWaitLine,
  type MemberName,
  type RetirementView,
} from "./session-lines.js";
import type { LandingFact } from "./session-model.js";
import type {
  Project,
  ProjectDetail,
  Session,
  SessionDetail,
  SessionProcess,
  HarnessModelCatalog,
  WorkspaceSshView,
} from "./types.js";
export type { PendingRequest, StreamSignal, EventPointer } from "./client-data.js";
export { MendApiError } from "./mend-http.js";

/**
 * The event stream sends a comment heartbeat every 25 seconds (apps/api/src/routes/events.ts); a
 * stream silent for longer than two of them is treated as gone and opened again.
 */
export const EVENT_STREAM_STALL_MS = 60_000;

/** Small authenticated client for the extension's project and session jobs. */
export class MendClient {
  readonly #accounts = new Map<string, string>();

  constructor(private readonly connections: Pick<ConnectionStore, "get" | "refused" | "held">) {}

  async connection(): Promise<MendConnection> {
    return this.connections.get();
  }

  held(): Promise<HeldConnection> {
    return this.connections.held();
  }

  /** The same client, each request made on the connection `connect` gives when it starts. */
  pinned(connect: () => Promise<MendConnection>): MendClient {
    return new MendClient({
      get: connect,
      refused: (connection) => this.connections.refused(connection),
      held: () => this.connections.held(),
    });
  }

  async bind(): Promise<BoundClient> {
    return new BoundClient(
      await this.held(),
      () => this.connection(),
      (connection) => this.refused(connection),
    );
  }

  /** A refused token is dropped wherever it was met, before its caller says so. */
  private async request(path: string, init?: RequestInit): Promise<unknown> {
    const connection = await this.connections.get();
    try {
      return await requestMend(connection, path, init);
    } catch (cause) {
      if (cause instanceof MendApiError && cause.status === 401) this.refused(connection);
      throw cause;
    }
  }

  /** Mend refused this connection's token: it is dropped, as every reader of Mend drops it. */
  refused({ url, token }: MendConnection): void {
    if (token !== null) void this.connections.refused({ url, token });
  }

  private post(path: string, payload: unknown): Promise<unknown> {
    return this.request(path, { method: "POST", body: JSON.stringify(payload) });
  }

  async listProjects(): Promise<ReadonlyArray<Project>> {
    return parseArray(await this.request("/projects"), parseProject, "projects");
  }

  /** The server-owned model catalog (docs/models-audit.md): what the new-session picks offer. */
  async harnessModels(): Promise<ReadonlyArray<HarnessModelCatalog>> {
    return parseArray(
      await this.request("/harnesses/models"),
      parseHarnessModelCatalog,
      "model catalogs",
    );
  }

  async projectDetail(id: string): Promise<ProjectDetail> {
    return parseProjectDetail(await this.request(`/projects/${encodeURIComponent(id)}`));
  }

  /** The signed-in account's id; null from a server before organizations. */
  async viewerId(): Promise<string | null> {
    try {
      const view = await this.request("/organization");
      return isRecord(view) && typeof view["userId"] === "string" ? view["userId"] : null;
    } catch {
      return null;
    }
  }

  /**
   * The account `connection`'s token belongs to, read through that connection; null when Mend
   * could not say. A token never changes account, so an answer is kept per server and token. Mend's
   * refusal of the token (401) is thrown, the token dropped first: VS Code is signed out.
   */
  async accountOf(connection: MendConnection): Promise<string | null> {
    const key = JSON.stringify([connection.url, connection.token]);
    const known = this.#accounts.get(key);
    if (known !== undefined) return known;
    try {
      const view = await requestMend(connection, "/organization");
      const account = isRecord(view) && typeof view["userId"] === "string" ? view["userId"] : null;
      if (account !== null) this.#accounts.set(key, account);
      return account;
    } catch (cause) {
      if (!(cause instanceof MendApiError && cause.status === 401)) return null;
      this.refused(connection);
      throw cause;
    }
  }

  /** The organization's roster by id and name; empty when the server cannot say. */
  async memberNames(): Promise<ReadonlyArray<MemberName>> {
    try {
      return parseMembers(await this.request("/organization/members"));
    } catch {
      return [];
    }
  }

  /** The waiting line while a turn waits for another person's work; null otherwise. */
  async waitLine(sessionId: string): Promise<string | null> {
    try {
      return parseWaitLine(
        await this.request(`/sessions/${encodeURIComponent(sessionId)}/waiting`),
      );
    } catch {
      return null;
    }
  }

  /** The session's executor waiting to be replaced (docs/adr/0016, decision 14); null otherwise. */
  async workspaceRetirement(sessionId: string): Promise<RetirementView | null> {
    try {
      return parseRetirement(
        await this.request(`/sessions/${encodeURIComponent(sessionId)}/workspace-retirement`),
      );
    } catch {
      return null;
    }
  }

  /** The session with every process it has held — agents, shells, Services. */
  async sessionDetail(sessionId: string): Promise<SessionDetail> {
    return parseSessionDetail(await this.request(`/sessions/${encodeURIComponent(sessionId)}`));
  }

  /**
   * Open a shell in the live workspace. Its process row holds the workspace lease, so the
   * workspace stays up while the shell runs.
   */
  async openShell(sessionId: string): Promise<SessionProcess> {
    return parseSessionProcess(
      await this.post(`/sessions/${encodeURIComponent(sessionId)}/shell`, {}),
    );
  }

  async stopSession(sessionId: string): Promise<Session> {
    return parseSession(await this.post(`/sessions/${encodeURIComponent(sessionId)}/stop`, {}));
  }

  /** Rejoin a settled session. `harness` "shell" opens the workbench without launching an agent. */
  async resumeSession(sessionId: string, harness: string | null): Promise<Session> {
    return parseSession(
      await this.post(`/sessions/${encodeURIComponent(sessionId)}/resume`, { harness }),
    );
  }

  /**
   * Mend's mode switch: the same conversation continues in a terminal (`pty`) or as a
   * conversation (`protocol`). A harness that cannot is refused with HTTP 422.
   */
  async switchMode(sessionId: string, to: "pty" | "protocol"): Promise<Session> {
    return parseSession(
      await this.post(`/sessions/${encodeURIComponent(sessionId)}/handoff`, { to }),
    );
  }

  /** The workspace SSH gateway plus the signed-in user's registered keys. */
  async workspaceSsh(): Promise<WorkspaceSshView> {
    const value = await this.request("/workspace-ssh");
    if (!isRecord(value)) throw new Error("Mend returned an invalid workspace-ssh view.");
    const gateway = value["gateway"];
    const keys = value["keys"];
    if (!Array.isArray(keys)) throw new Error("Mend returned invalid workspace SSH keys.");
    let parsedGateway: WorkspaceSshView["gateway"] = null;
    if (gateway !== null) {
      if (!isRecord(gateway)) {
        throw new Error("Mend returned invalid workspace SSH gateway metadata.");
      }
      const host = gateway["host"];
      const port = gateway["port"];
      const usernamePrefix = gateway["usernamePrefix"];
      if (
        typeof host !== "string" ||
        host === "" ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65_535 ||
        typeof usernamePrefix !== "string" ||
        !/^[a-zA-Z0-9._-]+$/.test(usernamePrefix)
      ) {
        throw new Error("Mend returned invalid workspace SSH gateway metadata.");
      }
      parsedGateway = { host, port, usernamePrefix };
    }
    return {
      gateway: parsedGateway,
      keys: keys.map((key) => {
        if (!isRecord(key)) throw new Error("Mend returned an invalid workspace SSH key.");
        return {
          sshKeyId: stringField(key, "sshKeyId"),
          name: stringField(key, "name"),
          fingerprint: stringField(key, "fingerprint"),
        };
      }),
    };
  }

  /** Offer this machine's SSH public key under the signed-in user; idempotent per owner. */
  async ensureWorkspaceSshKey(publicKey: string, name: string): Promise<void> {
    await this.post("/workspace-ssh/keys", { publicKey, name });
  }

  async adoptProject(name: string, source: string): Promise<Project> {
    return parseProject(await this.post("/projects", { name, source }));
  }

  /** A conversation's requests still waiting for an answer. */
  async pendingRequests(sessionId: string): Promise<ReadonlyArray<PendingRequest>> {
    // The server filters only on `pending=1`: any other value lists answered requests too.
    return parsePendingRequests(
      await this.request(`/sessions/${encodeURIComponent(sessionId)}/requests?pending=1`),
    );
  }

  /** The session's newest landing that reached origin; null when none did. */
  async landing(sessionId: string): Promise<LandingFact | null> {
    return parseLanding(await this.request(`/sessions/${encodeURIComponent(sessionId)}/landings`));
  }

  subscribe(onSignal: (signal: StreamSignal) => void): vscode.Disposable {
    const controller = new AbortController();
    void this.eventLoop(controller.signal, onSignal);
    return new vscode.Disposable(() => controller.abort());
  }

  /**
   * `/api/events` over the shared client (`@mend/api-contracts/sse`), which reconnects with
   * `Last-Event-ID` and drops a stream that goes quiet past two heartbeats (a Mac mini asleep, a
   * laptop that changed networks). A reconnect is told what it may have missed by the server's own
   * `resync`; only a subscription's first connection says `opened`. A refused one is subscribed
   * again after a wait, since a sign-in made elsewhere can make it good.
   */
  private async eventLoop(
    signal: AbortSignal,
    onSignal: (signal: StreamSignal) => void,
  ): Promise<void> {
    let delay = 1_000;
    while (!signal.aborted) {
      const connection = await this.connections.get().catch(() => null);
      if (connection !== null && !signal.aborted) {
        let fresh = true;
        const subscription = subscribeSse({
          url: `${connection.url}/api/events`,
          schema: MendEvent,
          headers: connection.token === null ? {} : { authorization: `Bearer ${connection.token}` },
          idleTimeout: `${EVENT_STREAM_STALL_MS} millis`,
          baseDelay: "1 second",
          signal,
          onConnection: (event) => {
            if (event._tag === "lost") onSignal({ kind: "lost" });
            else if (event._tag === "opened" && fresh) {
              fresh = false;
              delay = 1_000;
              onSignal({ kind: "opened" });
            } else onSignal({ kind: "heard" });
          },
          onMessage: (message) => onSignal({ kind: "event", event: pointerOf(message.data) }),
          // A refused token comes from Mend itself; any other refusal is tried again later.
          onError: (error) =>
            onSignal(
              error._tag === "SseRefusedError" && (error.status === 401 || error.status === 403)
                ? { kind: "refused" }
                : { kind: "lost" },
            ),
        });
        await subscription.done;
      } else if (!signal.aborted) onSignal({ kind: "lost" });
      if (signal.aborted) return;
      await wait(delay, undefined, { signal }).catch(() => undefined);
      delay = Math.min(delay * 2, 15_000);
    }
  }
}
