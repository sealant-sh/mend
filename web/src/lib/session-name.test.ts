import { describe, expect, it } from "vitest";

import { checkName, NAME_BYTES, renamedWords, renameSessionRefusal } from "./session-name.ts";

describe("a session's rename", () => {
  it("sends a name trimmed, and says why not for none, the same one, or one too long", () => {
    expect(checkName("  Fix the login redirect  ", "Untitled")).toEqual({ kind: "send", name: "Fix the login redirect" });
    expect(checkName("   ", "x").kind).toBe("refused");
    expect(checkName(" x ", "x")).toEqual({ kind: "same" });
    // Bytes, as the server counts: 50 four-byte characters are 200, 51 are too many.
    expect(checkName("😀".repeat(50), "x").kind).toBe("send");
    const long = checkName("😀".repeat(51), "x");
    expect(long.kind).toBe("refused");
    if (long.kind === "refused") expect(long.words.detail).toBe(`A name is at most ${NAME_BYTES} bytes. Its name is as it was.`);
  });

  it("says the server's refusals in its words, and who may rename it", () => {
    expect(renameSessionRefusal({ kind: "refused", status: 400, code: "invalid", message: "name is longer than 200 bytes", retryAfter: null })).toEqual({ title: "That name can't be used.", detail: "Name is longer than 200 bytes." });
    expect(renameSessionRefusal({ kind: "refused", status: 403, code: "forbidden", message: "", retryAfter: null }).title).toBe("Only the session's owner renames it.");
    expect(renameSessionRefusal({ kind: "refused", status: 404, code: "not_found", message: "", retryAfter: null }).title).toBe("Only the session's owner renames it.");
    expect(renameSessionRefusal({ kind: "unreachable" }).title).not.toBe("");
    expect(renamedWords("web work")).toBe("Renamed to web work.");
  });
});
