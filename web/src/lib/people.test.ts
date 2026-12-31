import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";

import { leavingWords, peopleRefusal, removalWords, who } from "./people.ts";

const refused = (code: string, message = "m"): Failure => ({ kind: "refused", status: 409, code, message, retryAfter: null });

describe("the organization's people, in words", () => {
  it("says a person with their login, since two may share a name", () => {
    expect(who({ name: "Ada Lovelace", login: "ada2" })).toBe("Ada Lovelace (ada2)");
    expect(who({ name: "Ada Lovelace" })).toBe("Ada Lovelace");
  });

  it("says what removing someone does to their sessions, projects, machines, logins and keys, and what comes back", () => {
    const w = removalWords("Acme").join(" ");
    expect(w).toContain("saved and stopped now, never discarded");
    expect(w).toContain("an owner can take one over");
    expect(w).toContain("cut off in an hour");
    expect(w).toContain("Their logins in running workspaces end at once");
    expect(w).toContain("access keys for Acme are revoked");
    expect(w).toContain("They can be invited again");
    expect(leavingWords("Acme").join(" ")).toContain("To come back, you need a new invitation.");
  });

  it("tells the last owner to make someone else an owner first, with the way to it", () => {
    expect(peopleRefusal(refused("last_owner"), "Leaving")).toMatchObject({ detail: "Make someone else an owner first.", fix: "owner" });
    expect(peopleRefusal(refused("only_organization"), "Leaving").title).toBe("This is your only organization.");
  });
});
