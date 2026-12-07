import { describe, expect, it } from "vitest";

import { frameSignalOf, inBbPhoneApp, outsideReason } from "../src/frame.ts";

describe("frameSignalOf", () => {
  const frameWindow = { name: "the frame" };
  const frame = { window: frameWindow, origin: "http://mend.test" };
  const from = (fields: { source?: unknown; origin?: string; data?: unknown }) => ({
    source: frameWindow,
    origin: "http://mend.test",
    data: "mend:embed-expired",
    ...fields,
  });

  it("acts on the page's two words from its own frame and origin", () => {
    expect(frameSignalOf(from({}), frame)).toBe("expired");
    expect(frameSignalOf(from({ data: "mend:embed-ready" }), frame)).toBe("ready");
  });

  it.each([
    ["another window", from({ source: { name: "elsewhere" } })],
    ["the right window on another origin", from({ origin: "http://evil.test" })],
    ["a word it does not know", from({ data: "mend:embed-anything" })],
    ["an inherited property name", from({ data: "constructor" })],
    ["an object carrying the word", from({ data: { type: "mend:embed-expired" } })],
  ])("ignores a message from %s", (_name, event) => {
    expect(frameSignalOf(event, frame)).toBeNull();
  });

  it("ignores everything before the frame has a window", () => {
    expect(
      frameSignalOf(from({ source: null }), { window: null, origin: "http://mend.test" }),
    ).toBeNull();
  });
});

describe("outsideReason", () => {
  it.each([
    ["http bb, http Mend", "http:", "http://mend.test/s/1", false, null],
    ["https bb, https Mend", "https:", "https://mend.test/s/1", false, null],
    ["https bb, http Mend", "https:", "http://mend.test/s/1", false, "mixed-content"],
    ["bb's phone app", "http:", "http://mend.test/s/1", true, "mobile"],
  ] as const)("%s", (_name, pageProtocol, mendUrl, phoneApp, expected) => {
    expect(outsideReason({ pageProtocol, mendUrl, phoneApp })).toBe(expected);
  });
});

describe("inBbPhoneApp", () => {
  it("reads bb's native bridge object", () => {
    expect(inBbPhoneApp({ bb: { native: { post: () => undefined } } })).toBe(true);
  });

  it.each([
    ["no bb global", {}],
    ["bb without a bridge", { bb: {} }],
    ["a bridge that is not an object", { bb: { native: "yes" } }],
  ])("is false with %s", (_name, scope) => {
    expect(inBbPhoneApp(scope)).toBe(false);
  });

  it("is false when reading the global throws", () => {
    const scope = {
      get bb(): unknown {
        throw new Error("blocked");
      },
    };
    expect(inBbPhoneApp(scope)).toBe(false);
  });
});
