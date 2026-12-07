import { describe, expect, it } from "vitest";

import { embedFrameAncestors, embedFrameOrigin, embedIdOfPath } from "./embed-framing.ts";

describe("embedFrameOrigin", () => {
  it("takes an exact http or https origin, with or without a port", () => {
    expect(embedFrameOrigin("http://127.0.0.1:38886")).toBe("http://127.0.0.1:38886");
    expect(embedFrameOrigin("https://abc.next.getbb.app")).toBe("https://abc.next.getbb.app");
    expect(embedFrameOrigin("http://[::1]:3000")).toBe("http://[::1]:3000");
  });

  // Anything here would let a minted row widen or split the page's frame-ancestors header.
  it.each([
    ["a path", "http://a.example/x"],
    ["a trailing slash", "http://a.example/"],
    ["userinfo", "http://user@a.example"],
    ["a space and a second source", "http://a.example https://evil.example"],
    ["a semicolon and another directive", "http://a.example;script-src *"],
    ["CR and LF", "http://a.example\r\nX-Injected: 1"],
    ["a query", "http://a.example?x=1"],
    ["upper case, which the browser would lower", "http://A.example"],
    ["a default port, which the browser would drop", "https://a.example:443"],
    ["null", "null"],
    ["a wildcard", "*"],
    ["another scheme", "file:///etc"],
    ["javascript", "javascript:alert(1)"],
    ["empty", ""],
  ])("refuses %s", (_name, value) => {
    expect(embedFrameOrigin(value)).toBeNull();
  });
});

describe("embedFrameAncestors", () => {
  it("names the row's origin, or nothing at all", () => {
    expect(embedFrameAncestors("http://127.0.0.1:38886")).toBe(
      "frame-ancestors http://127.0.0.1:38886",
    );
    expect(embedFrameAncestors(null)).toBe("frame-ancestors 'none'");
    // A stored value is checked again before it reaches a header.
    expect(embedFrameAncestors("http://a.example; script-src *")).toBe("frame-ancestors 'none'");
  });
});

describe("embedIdOfPath", () => {
  it("reads only /embed/<uuid>", () => {
    const id = "0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11";
    expect(embedIdOfPath(`/embed/${id}`)).toBe(id);
    expect(embedIdOfPath(`/embed/${id}/x`)).toBeNull();
    expect(embedIdOfPath("/embed/not-an-id")).toBeNull();
    expect(embedIdOfPath(`/sessions/${id}`)).toBeNull();
  });
});
