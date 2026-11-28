import { describe, expect, it } from "vitest";

import { actionFetch, actionHeaders, callContext, liveUpdate } from "./telemetry.ts";

describe("a call's action, between the tRPC link and the request", () => {
  it("names the first action any call of a batch was made in", () => {
    expect(actionHeaders([{}, { mendAction: "a1" }, { mendAction: "a2" }])).toEqual({
      "x-mend-action": "a1",
    });
    expect(actionHeaders([{}, { mendAction: 7 }])).toEqual({});
  });

  it("marks a request whose every call is a live update, and only that one", () => {
    expect(actionHeaders([{ mendLive: true }, { mendLive: true }])).toEqual({ "x-mend-live": "1" });
    expect(actionHeaders([{ mendLive: true }, {}])).toEqual({});
    expect(actionHeaders([{ mendLive: true }, { mendAction: "a1" }])).toEqual({
      "x-mend-action": "a1",
    });
    expect(actionHeaders([])).toEqual({});
  });

  it("runs a live update as it would run, and stays out of a call made after it", () => {
    expect(liveUpdate(() => "read")).toBe("read");
    expect(() =>
      liveUpdate(() => {
        throw new Error("refused");
      }),
    ).toThrow("refused");
    // With no Sentry client loaded nothing is stamped, live or not.
    expect(liveUpdate(() => callContext({ type: "query", path: "a.b", input: {} }))).toEqual({});
  });

  it("never lets the action's name leave the browser, and keeps every other header", async () => {
    const seen: Array<Headers> = [];
    const fetch = actionFetch((_url: string, init?: { readonly headers?: HeadersInit }) => {
      seen.push(new Headers(init?.headers));
      return Promise.resolve("answered");
    });
    await expect(
      fetch("/trpc/sessions.sendMessage", {
        headers: { "x-mend-action": "a1", "content-type": "application/json" },
      }),
    ).resolves.toBe("answered");
    await fetch("/trpc/sessions.detail", { headers: { "x-mend-live": "1" } });
    expect(seen[0]?.has("x-mend-action")).toBe(false);
    expect(seen[0]?.get("content-type")).toBe("application/json");
    expect(seen[1]?.has("x-mend-live")).toBe(false);
  });
});
