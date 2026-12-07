import { runInNewContext } from "node:vm";

import { EmbedGrant, OrganizationView } from "@mend/api-contracts";
import { OrganizationId, SessionId } from "@mend/domain";
import { Organization } from "@mend/domain/workbench";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  EMBED_LINK_SCRIPT,
  embedAuthorization,
  holdEmbedGrant,
  takeEmbedLink,
  withEmbedGrant,
} from "./embed-grant.ts";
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
const mend = (answers: { readonly frame?: number; readonly redeem?: number }) => {
  const sent: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    sent.push({ url, init });
    const status = url.endsWith("/redeem") ? (answers.redeem ?? 200) : (answers.frame ?? 200);
    const body = url.endsWith("/redeem") ? grantBody : { frameOrigin: FRAME };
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

  it("trades the link where the browser cannot name the parent, as Firefox cannot", async () => {
    expect((await open(mend({}), { ancestor: undefined })).kind).toBe("ready");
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
  it("rides every request as its bearer, with the cookie left out, once held", () => {
    holdEmbedGrant(null);
    expect(withEmbedGrant({ headers: { "x-a": "1" } })).toEqual({ headers: { "x-a": "1" } });
    expect(embedAuthorization()).toEqual({});
    holdEmbedGrant("meg_grant");
    const init: RequestInit | undefined = withEmbedGrant<RequestInit>({
      headers: { "x-a": "1", authorization: "Bearer other" },
    });
    expect(init?.credentials).toBe("omit");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer meg_grant");
    expect(new Headers(init?.headers).get("x-a")).toBe("1");
    expect(embedAuthorization()).toEqual({ authorization: "Bearer meg_grant" });
    holdEmbedGrant(null);
  });
});

/** Runs the head script as the page does, with `window` and its globals in its scope. */
const run = (href: string) => {
  const url = new URL(href);
  const scope: Record<string, unknown> = {};
  const replaced: Array<string> = [];
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
  const history = { replaceState: (_s: unknown, _t: string, to: string) => replaced.push(to) };
  const objectWithDefine = {
    defineProperty: (target: object, key: string, descriptor: PropertyDescriptor) =>
      Object.defineProperty(target === scope ? scope : target, key, descriptor),
  };
  // The script as the page runs it, with `window` and its globals in its scope.
  runInNewContext(EMBED_LINK_SCRIPT, {
    window: scope,
    location,
    history,
    Object: { ...Object, ...objectWithDefine },
  });
  return { scope, replaced };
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
});
