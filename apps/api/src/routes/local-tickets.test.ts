import { AuthMiddleware, CurrentUser, localTicketsGroup, NotFound } from "@mend/api-contracts";
import {
  ProjectId,
  SealantRunId,
  SealantWorkspaceId,
  SequenceNumber,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { Session } from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import {
  LocalAttachTicketBadRequestError,
  LocalAttachTicketNotFoundError,
  LocalAttachTicketNotLocalError,
  LocalAttachTickets,
  LocalAttachTicketUnauthorizedError,
  LocalAttachTicketUnavailableError,
  WorkspaceCaller,
} from "@mend/sessions";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect, it } from "vitest";

import { ProjectAccess } from "../access.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { LocalTicketsHandlers } from "./local-tickets.ts";

const makeSessionRow = (id: string): Session =>
  new Session({
    id: SessionId.make(id),
    projectId: ProjectId.make("proj-1"),
    worktreeId: WorktreeId.make("wt-1"),
    harness: "claude",
    status: "running",
    label: null,
    worktree: "wt-1",
    branch: "mend/wt-1",
    baseSha: Sha.make("abc123"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: SealantRunId.make("run-1"),
    sealantWorkspaceId: SealantWorkspaceId.make("ws-1"),
    sealantSessionId: "slnt-pty-1",
    executorNodeId: "node-1",
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    providerSessionId: null,
    model: null,
    effort: null,
    ownerUserId: "alice",
    origin: "mend",
    autoLand: null,
    purpose: null,
    createdAt: new Date("2026-12-08T00:00:00Z"),
    updatedAt: new Date("2026-12-08T00:00:00Z"),
    startedAt: new Date("2026-12-08T00:00:00Z"),
    settledAt: null,
    summary: null,
    hasTranscript: false,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
  });

const makeTestHandler = (
  impl: Partial<LocalAttachTickets["Service"]>,
  options?: { readonly canSeeSession?: boolean; readonly mayAct?: boolean },
) => {
  const authLayer = Layer.succeed(AuthMiddleware, (httpEffect) =>
    httpEffect.pipe(
      Effect.provideService(CurrentUser, {
        user: { id: "alice", email: "alice@example.com", name: "Alice" },
        expiresAt: new Date("2030-01-01T00:00:00Z"),
        credential: "session:sess-auth",
      }),
    ),
  );
  const accessLayer = Layer.mock(ProjectAccess, {
    session: (id) =>
      options?.canSeeSession === false
        ? Effect.fail(new NotFound({ id }))
        : Effect.succeed(makeSessionRow(id)),
  });
  const workspaceCallerLayer = Layer.mock(WorkspaceCaller, {
    observe: () => (effect) => effect,
    observeStream: () => (stream) => stream,
    act: () => (effect) => effect,
    observeRun: () => (effect) => effect,
    observeRunStream: () => (stream) => stream,
    mayAct: () =>
      options?.mayAct === false
        ? Effect.fail(
            new SealantPlatformError({
              code: "forbidden",
              status: 403,
              message: "read-only access",
              cause: null,
            }),
          )
        : Effect.void,
  });
  const ticketsLayer = Layer.succeed(LocalAttachTickets, {
    issue: impl.issue ?? (() => Effect.die("unused")),
    renew: impl.renew ?? (() => Effect.die("unused")),
    revokeBySshKey: impl.revokeBySshKey ?? (() => Effect.void),
    revokeForSession: impl.revokeForSession ?? (() => Effect.void),
    revokeAllForUser: impl.revokeAllForUser ?? (() => Effect.void),
  });
  const api = HttpApiBuilder.layer(HttpApi.make("mend").add(localTicketsGroup).prefix("/api")).pipe(
    Layer.provide(LocalTicketsHandlers),
    Layer.provide(authLayer),
    Layer.provide(RemovalFenceLayer),
    Layer.provideMerge(Layer.mergeAll(accessLayer, workspaceCallerLayer, ticketsLayer)),
    Layer.provide(HttpServer.layerServices),
  );
  return HttpRouter.toWebHandler(api);
};

describe("LocalTicketsHandlers HTTP status mapping", () => {
  it("returns 200 with issued ticket and 200 on renew", async () => {
    const { handler, dispose } = makeTestHandler({
      issue: (input) =>
        Effect.succeed({
          ticketId: "mltid_1",
          ticket: "mlt_secret_once",
          nodeId: "node-1",
          sessionId: input.sessionId,
          workspaceId: "ws-1",
          kind: input.kind,
          target: "ssh",
          expiresAt: "2026-12-08T05:00:30.000Z",
          leaseExpiresAt: "2026-12-08T05:01:00.000Z",
        }),
      renew: (input) =>
        Effect.succeed({
          renewed: true,
          ticketId: input.ticketId,
          leaseExpiresAt: "2026-12-08T05:02:00.000Z",
        }),
    });
    try {
      const issueRes = await handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "ssh" }),
        }),
      );
      expect(issueRes.status).toBe(200);
      expect(await issueRes.json()).toMatchObject({
        ticketId: "mltid_1",
        ticket: "mlt_secret_once",
        kind: "ssh",
      });

      const renewRes = await handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket/renew", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketId: "mltid_1" }),
        }),
      );
      expect(renewRes.status).toBe(200);
      expect(await renewRes.json()).toMatchObject({
        renewed: true,
        ticketId: "mltid_1",
      });
    } finally {
      await dispose();
    }
  });

  it("refuses read-only callers (403) and unseen sessions (404) on both issue and renew", async () => {
    const readOnly = makeTestHandler({}, { mayAct: false });
    try {
      const issueRes = await readOnly.handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "tty" }),
        }),
      );
      expect(issueRes.status).toBe(403);

      const renewRes = await readOnly.handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket/renew", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketId: "mltid_1" }),
        }),
      );
      expect(renewRes.status).toBe(403);
    } finally {
      await readOnly.dispose();
    }

    const unseen = makeTestHandler({}, { canSeeSession: false });
    try {
      const issueRes = await unseen.handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "tty" }),
        }),
      );
      expect(issueRes.status).toBe(404);

      const renewRes = await unseen.handler(
        new Request("http://localhost/api/sessions/sess-1/local-ticket/renew", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticketId: "mltid_1" }),
        }),
      );
      expect(renewRes.status).toBe(404);
    } finally {
      await unseen.dispose();
    }
  });

  it("maps typed domain errors to 400 / 403 / 404 / 409 / 502", async () => {
    const cases = [
      {
        error: new LocalAttachTicketBadRequestError({ message: "bad" }),
        expectedStatus: 400,
      },
      {
        error: new LocalAttachTicketUnauthorizedError({ message: "forbidden" }),
        expectedStatus: 403,
      },
      {
        error: new LocalAttachTicketNotFoundError({ message: "missing" }),
        expectedStatus: 404,
      },
      {
        error: new LocalAttachTicketNotLocalError({ message: "not local" }),
        expectedStatus: 409,
      },
      {
        error: new LocalAttachTicketUnavailableError({ code: "offline", message: "down" }),
        expectedStatus: 502,
      },
    ] as const;

    for (const item of cases) {
      const { handler, dispose } = makeTestHandler({
        issue: () => Effect.fail(item.error),
      });
      try {
        const res = await handler(
          new Request("http://localhost/api/sessions/sess-1/local-ticket", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "tty" }),
          }),
        );
        expect(res.status).toBe(item.expectedStatus);
      } finally {
        await dispose();
      }
    }
  });
});
