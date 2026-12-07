import { describe, expect, it } from "vitest";

import { apiTargetOf, devProxyRoutes, forwardHeaders, gzipsPage } from "./proxy-headers.ts";

describe("forwardHeaders", () => {
  it("preserves the configured same-origin Host but strips address inference headers", () => {
    expect(
      forwardHeaders({
        headers: {
          host: "mac-mini.local:3105",
          forwarded: "host=evil.invalid;proto=https",
          "x-forwarded-host": "evil.invalid",
          "x-forwarded-proto": "https",
        },
        remoteAddress: "192.168.1.20",
      }),
    ).toEqual({
      host: "mac-mini.local:3105",
      "x-forwarded-for": "192.168.1.20",
    });
  });

  it("appends its observed peer after the untrusted forwarded-for prefix", () => {
    expect(
      forwardHeaders({
        headers: { "x-forwarded-for": "203.0.113.9" },
        remoteAddress: "100.84.1.2",
      })["x-forwarded-for"],
    ).toBe("203.0.113.9, 100.84.1.2");
  });
});

describe("forwardHeaders for an embed's request", () => {
  it.each([
    `Bearer meg_${"A".repeat(43)}`,
    `Bearer\tmeg_${"A".repeat(43)}`,
    `Bearer  meg_${"A".repeat(43)}`,
    `bearer meg_${"A".repeat(43)}`,
    "Bearer meg_expired",
  ])("never forwards the cookie beside %j", (authorization) => {
    const forwarded = forwardHeaders({
      headers: { authorization, cookie: "__Host-better-auth.session_token=s" },
      remoteAddress: "192.168.1.20",
    });
    expect(forwarded["cookie"]).toBeUndefined();
    expect(forwarded["authorization"]).toBe(authorization);
  });

  it("never forwards the cookie of the embed page's own document", () => {
    expect(
      forwardHeaders({
        headers: { cookie: "__Host-better-auth.session_token=s", "sec-fetch-dest": "iframe" },
        remoteAddress: undefined,
        embedDocument: true,
      })["cookie"],
    ).toBeUndefined();
  });

  it("forwards the cookie of a request with no grant", () => {
    expect(
      forwardHeaders({
        headers: { authorization: "Bearer mdt_x", cookie: "a=b" },
        remoteAddress: undefined,
      })["cookie"],
    ).toBe("a=b");
  });
});

describe("apiTargetOf", () => {
  it("relays the API and the preview sign-in, and leaves every other path to the app", () => {
    expect(apiTargetOf("/api/upgrade-tickets")).toBe("/api/upgrade-tickets");
    expect(apiTargetOf("/preview-auth?preview=pv-1&path=%2Fpricing")).toBe(
      "/api/preview-auth?preview=pv-1&path=%2Fpricing",
    );
    expect(apiTargetOf("/preview-auth")).toBe("/api/preview-auth");
    for (const url of ["/", "/preview-authorize", "/preview-auth/x", "/apix", "/login"]) {
      expect(apiTargetOf(url)).toBeNull();
    }
  });
});

const upstreamOf = (url: string) => {
  const routes = devProxyRoutes("http://localhost:3101");
  const pathname = url.split("?")[0] ?? url;
  const matched = Object.entries(routes).find(([route]) =>
    route.endsWith("/**") ? pathname.startsWith(route.slice(0, -2)) : pathname === route,
  );
  if (matched === undefined) return null;
  const prefix = new URL(matched[1].target).pathname.replace(/\/$/, "");
  return `${prefix}${url}`;
};

describe("devProxyRoutes", () => {
  it("relays in development exactly what the production front relays", () => {
    for (const url of [
      "/api/upgrade-tickets",
      "/api/auth/get-session",
      "/preview-auth?preview=pv-1&path=%2Fpricing",
      "/preview-auth",
      "/preview-authorize",
      "/preview-auth/x",
      "/login",
      "/",
    ]) {
      expect(upstreamOf(url), url).toBe(apiTargetOf(url));
    }
  });
});

describe("the front gzips a rendered page", () => {
  const page = { acceptEncoding: "gzip, deflate, br", contentType: "text/html; charset=utf-8" };

  it("for a browser that takes gzip, when nothing encoded it yet", () => {
    expect(gzipsPage({ ...page, contentEncoding: undefined })).toBe(true);
  });

  it("never twice, never for a browser that cannot read it, never anything but a page", () => {
    expect(gzipsPage({ ...page, contentEncoding: "br" })).toBe(false);
    expect(gzipsPage({ ...page, acceptEncoding: "identity", contentEncoding: undefined })).toBe(
      false,
    );
    expect(gzipsPage({ ...page, acceptEncoding: undefined, contentEncoding: undefined })).toBe(
      false,
    );
    for (const contentType of ["text/event-stream", "application/json", "image/png", undefined])
      expect(gzipsPage({ ...page, contentType, contentEncoding: undefined }), contentType).toBe(
        false,
      );
  });
});
