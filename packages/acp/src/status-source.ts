import type { ChangeStats, SessionInboxRow, WorktreePreviews } from "@mend/api-contracts";
import type { ChangeId, SessionId, WorktreeId } from "@mend/domain";
import type { ReviewComment, ServiceView } from "@mend/domain/workbench";
import { Context, Effect, Layer } from "effect";
import type { HttpClient } from "effect/http";

import { makeMendCaller, type MendAuthRequired, type MendError } from "./mend-client.ts";
import { registryServerOf } from "./registry.ts";
import type { AcpLogin } from "./settings.ts";

/**
 * The reads behind `mend acp status`, each through the typed client of `@mend/api-contracts` with
 * this machine's login, so every answer is decoded by the contract. Every failure is one of
 * `MendError`: signed out, refused in Mend's words, or unreachable.
 */
export interface StatusSourceShape {
  /**
   * The login's server, without a user name, a password or a trailing slash: what registry rows
   * name, and where the session's pages are. Fails when there is no login to read Mend with.
   */
  readonly server: Effect.Effect<string, MendAuthRequired>;
  /** The session as the inbox lists it; `NotFound` when this login cannot see it. */
  readonly inboxRow: (sessionId: SessionId) => Effect.Effect<SessionInboxRow, MendError>;
  /** The change's size against its base. The server runs git for it on every read. */
  readonly changeStats: (changeId: ChangeId) => Effect.Effect<ChangeStats, MendError>;
  readonly comments: (changeId: ChangeId) => Effect.Effect<ReadonlyArray<ReviewComment>, MendError>;
  readonly previews: (worktreeId: WorktreeId) => Effect.Effect<WorktreePreviews, MendError>;
  /** Every running Service this login can see, across all sessions. */
  readonly services: Effect.Effect<ReadonlyArray<ServiceView>, MendError>;
}

const make: Effect.Effect<StatusSourceShape, never, AcpLogin | HttpClient.HttpClient> = Effect.gen(
  function* () {
    const { signedIn, call } = yield* makeMendCaller;
    return {
      server: Effect.map(signedIn, ({ login }) => registryServerOf(login.url)),
      inboxRow: Effect.fn("StatusSource.inboxRow")(function* (sessionId: SessionId) {
        return yield* call("session", (client) =>
          client.sessions.inboxRow({ params: { id: sessionId } }),
        );
      }),
      changeStats: Effect.fn("StatusSource.changeStats")(function* (changeId: ChangeId) {
        return yield* call("change stats", (client) =>
          client.sessionChanges.stats({ params: { id: changeId } }),
        );
      }),
      comments: Effect.fn("StatusSource.comments")(function* (changeId: ChangeId) {
        return yield* call("review comments", (client) =>
          client.sessionChanges.comments({ params: { id: changeId }, query: {} }),
        );
      }),
      previews: Effect.fn("StatusSource.previews")(function* (worktreeId: WorktreeId) {
        return yield* call("previews", (client) =>
          client.worktrees.previews({ params: { id: worktreeId } }),
        );
      }),
      services: call("services", (client) => client.sessions.listServices({ query: {} })),
    } satisfies StatusSourceShape;
  },
);

export class StatusSource extends Context.Service<StatusSource, StatusSourceShape>()(
  "@mend/acp/StatusSource",
) {
  static readonly layer: Layer.Layer<StatusSource, never, AcpLogin | HttpClient.HttpClient> =
    Layer.effect(StatusSource, make);
}
