import { runInNewContext } from "node:vm";

import { EmbedGrant, OrganizationView } from "@mend/api-contracts";
import { OrganizationId, SessionId } from "@mend/domain";
import { Organization } from "@mend/domain/workbench";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  EmbedEndedError,
  embedAuthorization,
  embedEnded,
  embedFetch,
  embedGrantHeld,
  endEmbedGrant,
  holdEmbedGrant,
  takeEmbedLink,
  withEmbedGrant,
} from "./embed-grant.ts";
import { EMBED_LINK_SCRIPT, inEmbedMode } from "./embed-mode.ts";
import { openEmbed } from "./embed-open.ts";

/** The session page another tool frames (docs/adr/0031): how it opens, and what it carries. */
const FRAME = "http://127.0.0.1:38886";
const ID = "0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11";
const LINK = `mel_${"A".repeat(43)}`;

/** A grant as the API sends it: built from the contract and encoded by its wire codec. */
const grantBody = Schema.encodeSync(Schema.toCodecJson(EmbedGrant))(
  new EmbedGrant({
    grant: `meg_${"B".repeat(43)}`,
    expiresAt: new Date("2026-12-07T20:00:00.000Z"),
    sessionId: SessionId.make("session-1"),
    frameOrigin: FRAME,
    projectName: "checkout-api",
    viewer: new OrganizationView({
      organization: new Organization({
        id: OrganizationId.make("org-1"),
        name: "Acme",
        createdByUserId: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
      userId: "alice",
      role: "owner",
      memberCount: 3,
      operator: false,
      tenancy: "single",
      mountDelivery: "bind",
    }),
  }),
);

/** A fake Mend: the frame lookup and the trade, recording every request it was sent. */
const mend = (answers: {
  readonly frame?: number;
  readonly redeem?: number;
  /** The row's frame origin; FRAME, a plain-http tool's, unless set. */
  readonly frameOrigin?: string;
}) => {
  const sent: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    sent.push({ url, init });
    const status = url.endsWith("/redeem") ? (answers.redeem ?? 200) : (answers.frame ?? 200);
    const body = url.endsWith("/redeem")
      ? grantBody
      : { frameOrigin: answers.frameOrigin ?? FRAME };
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { sent, fetch };
};

const open = (
  on: ReturnType<typeof mend>,
  overrides: Partial<Parameters<typeof openEmbed>[0]> = {},
) =>
  openEmbed({
    embedId: ID,
    link: LINK,
    framed: true,
    ancestor: FRAME,
    fetch: on.fetch,
    ...overrides,
  });

describe("opening the embed page", () => {
  it("trades the link once, in a body, with no cookie, and answers the grant", async () => {
    const on = mend({});
    const opened = await open(on);
    expect(opened.kind).toBe("ready");
    expect(on.sent.map((each) => each.url)).toEqual([
      `/api/embed-links/${ID}`,
      "/api/embed-links/redeem",
    ]);
    const trade = on.sent[1];
    expect(trade?.init?.credentials).toBe("omit");
    expect(trade?.init?.referrerPolicy).toBe("no-referrer");
    const body = trade?.init?.body;
    expect(typeof body === "string" ? JSON.parse(body) : null).toEqual({ embedId: ID, link: LINK });
    expect(trade?.url).not.toContain(LINK);
  });

  // A link handed to the system browser, or opened in a tab, must never be spent.
  it("refuses outside a frame without asking Mend anything", async () => {
    const on = mend({});
    expect(await open(on, { framed: false })).toEqual({ kind: "not-framed" });
    expect(on.sent).toEqual([]);
  });

  // Threat: a page the link was not minted for frames it (in a browser that names the parent).
  it("never trades the link under a parent the row does not name, and tells that parent nothing", async () => {
    const on = mend({});
    expect(await open(on, { ancestor: "https://evil.example" })).toEqual({
      kind: "refused",
      frameOrigin: null,
    });
    expect(on.sent.map((each) => each.url)).toEqual([`/api/embed-links/${ID}`]);
  });

  // Round 3, finding 5: `frame-ancestors http://host` also admits `https://host`, so a link bound
  // to plain http trades only when the browser names the parent, and names it exactly.
  it("never trades a plain-http tool's link where the browser cannot name the parent", async () => {
    const on = mend({});
    expect(await open(on, { ancestor: undefined })).toEqual({ kind: "unverified" });
    expect(on.sent.map((each) => each.url)).toEqual([`/api/embed-links/${ID}`]);
  });

  it("never trades a plain-http tool's link under the https page of the same host", async () => {
    const on = mend({});
    expect(await open(on, { ancestor: FRAME.replace("http:", "https:") })).toEqual({
      kind: "refused",
      frameOrigin: null,
    });
    expect(on.sent.map((each) => each.url)).toEqual([`/api/embed-links/${ID}`]);
  });

  it("trades an https tool's link where the browser cannot name the parent, as Firefox cannot", async () => {
    const opened = await open(mend({ frameOrigin: "https://tool.example" }), {
      ancestor: undefined,
    });
    expect(opened.kind).toBe("ready");
  });

  // A reload of a frame whose link was already traded: the address no longer holds the secret,
  // and the tool must hear that its view ended so it can ask for another link.
  it("says which tool to tell when a reload finds no link", async () => {
    const on = mend({});
    expect(await open(on, { link: null })).toEqual({ kind: "no-link", frameOrigin: FRAME });
    expect(on.sent.map((each) => each.url)).toEqual([`/api/embed-links/${ID}`]);
  });

  it("reads a used or expired link the same way, whichever step refused it", async () => {
    expect(await open(mend({ frame: 404 }))).toEqual({ kind: "refused", frameOrigin: null });
    expect(await open(mend({ redeem: 401 }))).toEqual({ kind: "refused", frameOrigin: FRAME });
    expect(await open(mend({ frame: 404 }), { link: null })).toEqual({
      kind: "no-link",
      frameOrigin: null,
    });
  });
});

describe("the grant the page holds", () => {
  // The page's address, as `inEmbedMode` reads it (Node has no `window` of its own).
  const page = { location: { pathname: "/" } };
  beforeAll(() => vi.stubGlobal("window", page));
  afterAll(() => vi.unstubAllGlobals());

  it("leaves a request outside the embed page as it was", () => {
    expect(inEmbedMode()).toBe(false);
    expect(withEmbedGrant({ headers: { "x-a": "1" } })).toEqual({ headers: { "x-a": "1" } });
  });

  it("omits cookies on the embed page from the first request, with or without a grant", () => {
    page.location.pathname = `/embed/${ID}`;
    expect(inEmbedMode()).toBe(true);
    const before: RequestInit | undefined = withEmbedGrant<RequestInit>({
      headers: { authorization: "Bearer other" },
    });
    expect(before?.credentials).toBe("omit");
    expect(new Headers(before?.headers).get("authorization")).toBeNull();
    expect(embedAuthorization()).toEqual({});

    holdEmbedGrant("meg_grant");
    const init: RequestInit | undefined = withEmbedGrant<RequestInit>({
      headers: { "x-a": "1", authorization: "Bearer other" },
    });
    expect(init?.credentials).toBe("omit");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer meg_grant");
    expect(new Headers(init?.headers).get("x-a")).toBe("1");
    expect(embedAuthorization()).toEqual({ authorization: "Bearer meg_grant" });

    // A navigation inside the frame leaves embed mode on: it is the document's, not the route's.
    page.location.pathname = "/sessions/other";
    expect(withEmbedGrant<RequestInit>({})?.credentials).toBe("omit");
  });

  it("ends for good: no grant is held again, and no request leaves", async () => {
    const sent: Array<RequestInit | undefined> = [];
    const send = embedFetch((_input, init) => {
      sent.push(init);
      return Promise.resolve(new Response("{}"));
    });
    await send("/trpc/sessions.detail", {});
    expect(new Headers(sent[0]?.headers).get("authorization")).toBe("Bearer meg_grant");

    endEmbedGrant();
    expect(embedEnded()).toBe(true);
    // The head script's document-wide fetch reads the same end.
    expect(Reflect.get(page, "__mendEmbedEnded")).toBe(true);
    holdEmbedGrant("meg_again");
    expect(embedGrantHeld()).toBe(false);
    // A refetch on focus or reconnect, with or without the cookie, never leaves the page.
    await expect(send("/trpc/sessions.detail", {})).rejects.toBeInstanceOf(EmbedEndedError);
    await expect(send("/trpc/sessions.detail", { credentials: "include" })).rejects.toBeInstanceOf(
      EmbedEndedError,
    );
    expect(sent).toHaveLength(1);
  });
});

/** Runs the head script as the page does, with `window` and its globals in its scope. */
const run = (href: string) => {
  const url = new URL(href);
  const fetched: Array<RequestInit | undefined> = [];
  class Socket {
    readonly kind = "socket";
  }
  const scope: Record<string, unknown> = {
    fetch: (_input: unknown, init?: RequestInit) => {
      fetched.push(init);
      return "sent";
    },
    WebSocket: Socket,
    EventSource: Socket,
    XMLHttpRequest: Socket,
    navigator: { sendBeacon: () => true },
  };
  const replaced: Array<string> = [];
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
  const history = { replaceState: (_s: unknown, _t: string, to: string) => replaced.push(to) };
  // The script as the page runs it, with `window` and its globals in its scope.
  runInNewContext(EMBED_LINK_SCRIPT, { window: scope, location, history, Object, Error });
  return { scope, replaced, fetched, Socket };
};

/** Calls one of the scope's globals the way the page would, through `Reflect`. */
const call = (scope: Record<string, unknown>, name: string, ...args: Array<unknown>): unknown => {
  const target: unknown = scope[name];
  if (typeof target !== "function") throw new Error(`${name} is not a function`);
  return Reflect.apply(target, scope, args);
};

const construct = (scope: Record<string, unknown>, name: string): unknown => {
  const target: unknown = scope[name];
  if (typeof target !== "function") throw new Error(`${name} is not a function`);
  return Reflect.construct(target, ["/api/events"]);
};

describe("the head script that takes the link", () => {
  it("takes the secret and removes it from the address, on the embed page only", () => {
    const embed = run(`https://mend.example/embed/${ID}#${LINK}`);
    expect(embed.replaced).toEqual([`/embed/${ID}`]);
    expect(takeEmbedLink(embed.scope)).toBe(LINK);
    // Taken once: a second read finds nothing.
    expect(takeEmbedLink(embed.scope)).toBeNull();

    const other = run(`https://mend.example/sessions/s#checkpoint-3`);
    expect(other.replaced).toEqual([]);
    expect(takeEmbedLink(other.scope)).toBeNull();
  });

  it("puts the embed page's every request in embed mode, and leaves other pages alone", async () => {
    const embed = run(`https://mend.example/embed/${ID}`);
    expect(call(embed.scope, "fetch", "/trpc/a", { credentials: "include" })).toBe("sent");
    expect(call(embed.scope, "fetch", "/trpc/b")).toBe("sent");
    expect(embed.fetched.map((init) => init?.credentials)).toEqual(["omit", "omit"]);
    for (const name of ["WebSocket", "EventSource", "XMLHttpRequest"])
      expect(() => construct(embed.scope, name)).toThrow("Not in this view.");
    const navigator: unknown = embed.scope["navigator"];
    expect(
      typeof navigator === "object" && navigator !== null
        ? Reflect.apply(Reflect.get(navigator, "sendBeacon"), navigator, ["/x"])
        : null,
    ).toBe(false);

    // Once the view ended, the document-wide fetch sends nothing at all (round 3, finding 4).
    embed.scope["__mendEmbedEnded"] = true;
    // The script's promise is the vm's own, so it is adopted before it is read.
    await expect(Promise.resolve(call(embed.scope, "fetch", "/trpc/c"))).rejects.toThrow(
      "This view ended.",
    );
    expect(embed.fetched).toHaveLength(2);

    const other = run(`https://mend.example/sessions/s`);
    expect(call(other.scope, "fetch", "/trpc/a", { credentials: "include" })).toBe("sent");
    expect(other.fetched[0]?.credentials).toBe("include");
    expect(other.scope["WebSocket"]).toBe(other.Socket);
  });
});
