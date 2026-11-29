import { describe, expect, it } from "vitest";

import {
  applyItemDelta,
  formatConversationCursor,
  newerItemCopy,
  parseConversationCursor,
  withItemDelta,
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

const item = (overrides: Partial<{ seq: number; status: string; text: string | null }> = {}) => ({
  id: "i1",
  seq: 3,
  status: "in-progress",
  text: "Hel",
  processId: "proc-1",
  providerItemId: "msg-1",
  ...overrides,
});

describe("a delta in the items a client holds", () => {
  const at = { processId: "proc-1", providerItemId: "msg-1" };

  it("lands in the item its harness id names", () => {
    const other = { ...item(), id: "i2", providerItemId: "msg-2", text: "x" };
    expect(withItemDelta([other, item()], { ...at, offset: 3, delta: "lo" })).toEqual([
      other,
      item({ text: "Hello" }),
    ]);
  });

  it("changes nothing for an item not held yet, a gap, or words already held", () => {
    expect(withItemDelta([item()], { ...at, providerItemId: "msg-9", offset: 0, delta: "a" })).toBe(
      null,
    );
    expect(withItemDelta([item()], { ...at, offset: 9, delta: "lo" })).toBeNull();
    expect(withItemDelta([item({ text: "Hello" })], { ...at, offset: 3, delta: "lo" })).toBeNull();
  });
});

describe("which copy of an item a client keeps", () => {
  it("keeps the words deltas added after a streaming item was stored", () => {
    expect(newerItemCopy(item({ text: "Hello, wor" }), item({ seq: 4, text: "Hello" }))).toEqual(
      item({ seq: 4, text: "Hello, wor" }),
    );
  });

  it("takes the stored copy once the item finished, or when it no longer extends what is held", () => {
    const done = item({ seq: 5, status: "completed", text: "Hello" });
    expect(newerItemCopy(item({ text: "Hello, wor" }), done)).toBe(done);
    const rewritten = item({ seq: 5, text: "Goodbye" });
    expect(newerItemCopy(item({ text: "Hello, wor" }), rewritten)).toBe(rewritten);
  });

  it("never lets an older copy replace a newer one", () => {
    const held = item({ seq: 7, text: "Hello" });
    expect(newerItemCopy(held, item({ seq: 6, text: "Hel" }))).toBe(held);
  });
});
