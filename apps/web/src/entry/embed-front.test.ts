import { createHash } from "node:crypto";

import { makePublicNetwork, PublicOrigin } from "@mend/network";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  embedLookalike,
  embedRefusal,
  embedRequestId,
  frameOriginOfAnswer,
  isFrameLoad,
} from "./embed-front.ts";
import { securityHeaders } from "./security-headers.ts";

/** The session page another tool frames (docs/adr/0031): the front's decisions and headers. */
const network = makePublicNetwork(
  Schema.decodeUnknownSync(PublicOrigin)("https://mend.example"),
  [],
);
const ID = "0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11";
const FRAME = "http://127.0.0.1:38886";
const headersAt = (target: string, embedFrame: string | null) =>
  securityHeaders({ target, network, previewFrames: null, embedFrame });
const directives = (headers: Readonly<Record<string, string>>) =>
  (headers["content-security-policy"] ?? "").split("; ");

describe("which requests are the embed page", () => {
  it("is a GET or HEAD of /embed/<id>, however the path is spelled", () => {
    expect(embedRequestId("GET", `/embed/${ID}`)).toBe(ID);
    expect(embedRequestId("HEAD", `//embed/${ID}?theme=dark`)).toBe(ID);
    expect(embedRequestId("POST", `/embed/${ID}`)).toBeNull();
    expect(embedRequestId("GET", "/embed/not-an-id")).toBeNull();
    expect(embedRequestId("GET", `/sessions/${ID}`)).toBeNull();
  });

  // A tool's shell that hands the link to the browser, or a person opening it in a tab, must
  // never run the bundle that spends it; a missing header counts as not a frame.
  it("runs the page only for a frame load", () => {
    expect(isFrameLoad("iframe")).toBe(true);
    expect(isFrameLoad("document")).toBe(false);
    expect(isFrameLoad("embed")).toBe(false);
    expect(isFrameLoad(undefined)).toBe(false);
  });
});

describe("the frame origin the API names", () => {
  it("is taken only from a live row's answer, and only when it is exactly an origin", () => {
    expect(frameOriginOfAnswer(200, JSON.stringify({ frameOrigin: FRAME }))).toBe(FRAME);
    expect(frameOriginOfAnswer(404, JSON.stringify({ frameOrigin: FRAME }))).toBeNull();
    expect(frameOriginOfAnswer(200, "not json")).toBeNull();
    expect(frameOriginOfAnswer(200, JSON.stringify({ frameOrigin: 1 }))).toBeNull();
    // A stored value that would split the header is dropped here too.
    expect(
      frameOriginOfAnswer(200, JSON.stringify({ frameOrigin: `${FRAME}; script-src *` })),
    ).toBeNull();
    expect(
      frameOriginOfAnswer(200, JSON.stringify({ frameOrigin: `${FRAME}\r\nX-Injected: 1` })),
    ).toBeNull();
  });
});

describe("the embed page's headers", () => {
  it("let the row's origin frame it, and nothing else, while the row is live", () => {
    const live = headersAt(`/embed/${ID}`, FRAME);
    expect(directives(live)).toContain(`frame-ancestors ${FRAME}`);
    expect(directives(live)).toContain("frame-src 'none'");
    expect(live["x-frame-options"]).toBeUndefined();
    expect(live["referrer-policy"]).toBe("no-referrer");
    expect(live["cache-control"]).toBe("no-store");
  });

  it("let nobody frame it once the row is unknown or ended", () => {
    const ended = headersAt(`/embed/${ID}`, null);
    expect(directives(ended)).toContain("frame-ancestors 'none'");
    expect(ended["x-frame-options"]).toBe("DENY");
  });

  it("never reach another page, whatever origin is passed", () => {
    for (const target of ["/", `/sessions/${ID}`, "/tty-embed", "/embedded", "/api/projects"]) {
      const headers = headersAt(target, FRAME);
      expect(directives(headers)).toContain("frame-ancestors 'none'");
      expect(headers["x-frame-options"]).toBe("DENY");
    }
  });
});

describe("the refusal a non-frame load gets", () => {
  const refusal = embedRefusal(headersAt(`/embed/${ID}`, FRAME));

  it("loads no script bundle and cannot be framed", () => {
    expect(refusal.body).not.toMatch(/<script[^>]*\bsrc=/);
    expect(refusal.body).not.toContain("/assets/");
    expect(directives(refusal.headers)).toContain("frame-ancestors 'none'");
    expect(directives(refusal.headers)).toContain("default-src 'none'");
    expect(refusal.headers["x-frame-options"]).toBe("DENY");
    expect(refusal.headers["cache-control"]).toBe("no-store");
    expect(refusal.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("runs only the one inline statement that drops the fragment", () => {
    const scripts = [...refusal.body.matchAll(/<script>([^<]*)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual([`history.replaceState(null,"",location.pathname)`]);
    const hash = createHash("sha256")
      .update(scripts[0] ?? "")
      .digest("base64");
    expect(directives(refusal.headers)).toContain(`script-src 'sha256-${hash}'`);
  });

  it("says what to do next in one sentence and names no error", () => {
    expect(refusal.body).toContain("This view opens inside a tool");
    expect(refusal.body).toContain('href="/"');
    expect(refusal.body).not.toMatch(/\b(?:403|401|error)\b/i);
  });
});

// Round 3, finding 4: the embed page has one spelling, and the front refuses every other.
describe("the embed page's one spelling", () => {
  const ID = "0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11";
  it("takes the canonical path, with or without a query", () => {
    expect(embedLookalike(`/embed/${ID}`)).toBe(false);
    expect(embedLookalike(`/embed/${ID}?x=1`)).toBe(false);
    expect(embedLookalike(`/embed/${ID}#mel_x`)).toBe(false);
  });

  it.each([
    `/Embed/${ID}`,
    `/EMBED/${ID}`,
    `/embed//${ID}`,
    `//embed/${ID}`,
    `/embed/${ID}/`,
    `/embed/${ID.toUpperCase()}`,
    `/%65mbed/${ID}`,
    `/embed/${ID.replace("0", "%30")}`,
    `/embed/${ID};x`,
    "/embed",
    "/embed/",
    "/embed/not-a-uuid",
  ])("refuses %s", (target) => {
    expect(embedLookalike(target)).toBe(true);
  });

  it("leaves every other page alone", () => {
    for (const target of ["/", "/sessions/x", "/embedding", "/api/embed-links/x", "/tty-embed"])
      expect(embedLookalike(target)).toBe(false);
  });
});
