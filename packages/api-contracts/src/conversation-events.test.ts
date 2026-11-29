import { describe, expect, it } from "vitest";

import {
  applyItemDelta,
  formatConversationCursor,
  parseConversationCursor,
} from "./conversation-events.ts";

describe("conversation stream cursors", () => {
  it("read back what they wrote, and nothing that is not one", () => {
    const cursor = { epoch: "mabc12-9z", seq: 42 };
    expect(parseConversationCursor(formatConversationCursor(cursor))).toEqual(cursor);
    for (const text of [
      "",
      "42",
      "-42",
      "epoch-",
      "epoch-4.2",
      "epoch-1e3",
      "epoch-9999999999999999",
    ])
      expect(parseConversationCursor(text)).toBeNull();
  });
});

describe("applying an item's delta", () => {
  it("appends at its offset, again changes nothing, and a gap waits for the stored item", () => {
    expect(applyItemDelta(null, { offset: 0, delta: "Hel" })).toBe("Hel");
    expect(applyItemDelta("Hel", { offset: 3, delta: "lo" })).toBe("Hello");
    // Seen twice, or already in a stored copy that is further along.
    expect(applyItemDelta("Hello", { offset: 3, delta: "lo" })).toBe("Hello");
    expect(applyItemDelta("Hello, world", { offset: 3, delta: "lo" })).toBe("Hello, world");
    // Text between what the client holds and the delta is missing.
    expect(applyItemDelta("He", { offset: 3, delta: "lo" })).toBeNull();
  });
});
