import { AuthMiddleware, CurrentUser, localTicketsGroup } from "@mend/api-contracts";
import {
  LocalAttachTicketBadRequestError,
  LocalAttachTicketNotFoundError,
  LocalAttachTicketNotLocalError,
  LocalAttachTickets,
  LocalAttachTicketUnauthorizedError,
  LocalAttachTicketUnavailableError,
} from "@mend/sessions";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect, it } from "vitest";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { LocalTicketsHandlers } from "./local-tickets.ts";

const makeTestHandler = (impl: Partial<LocalAttachTickets["Service"]>) => {
  const authLayer = Layer.succeed(AuthMiddleware, (httpEffect) =>
    httpEffect.pipe(
      Effect.provideService(CurrentUser, {
        user: { id: "alice", email: "alice@example.com", name: "Alice" },
        expiresAt: new Date("2030-01-01T00:00:00Z"),
        credential: "session:sess-auth",
      }),
    ),
  );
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
    Layer.provideMerge(ticketsLayer),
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
