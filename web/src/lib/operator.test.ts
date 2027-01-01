import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";

import { type Account, accountLine, accountName, accountsMatching, folded, invitationDays, limitOf, type OperatorOrg, operatorRefusal, orgLine } from "./operator.ts";

const org = (over: Partial<OperatorOrg> = {}): OperatorOrg => ({ id: "o1", name: "Acme", members: 4, owners: 1, open_sessions: 2, max_open_sessions: -1, created_at: "2027-01-01T09:00:00Z", ...over });
const account = (over: Partial<Account> = {}): Account => ({ id: "p1", name: "Ada Lovelace", login: "ada", organizations: 2, operator: false, disabled: false, ...over });
const refused = (status: number, code: string, message: string): Failure => ({ kind: "refused", status, code, message, retryAfter: null });

describe("what the operator manages, in words", () => {
  it("says an organization's people and open sessions, with its limit or none", () => {
    expect(orgLine(org())).toBe("4 members, 1 owner · 2 sessions open, no limit");
    expect(orgLine(org({ members: 1, owners: 1, open_sessions: 1, max_open_sessions: 10 }))).toBe("1 member, 1 owner · 1 session open, of at most 10");
  });

  it("names an account with its login, and says where it is and what it is", () => {
    expect(accountName(account())).toBe("Ada Lovelace (ada)");
    expect(accountLine(account({ operator: true }))).toBe("In 2 organizations · this server's operator");
    expect(accountLine(account({ organizations: 0, disabled: true }))).toBe("In no organization · disabled");
  });

  it("reads a limit as a whole number, empty as none, and anything else as unreadable", () => {
    expect(limitOf("")).toBe(-1);
    expect(limitOf(" 12 ")).toBe(12);
    expect(limitOf("ten")).toBeNull();
    expect(limitOf("-3")).toBeNull();
  });

  it("finds an account by its name or login, whatever the case", () => {
    const all = [account(), account({ id: "p2", name: "Bea Example", login: "bea" }), account({ id: "p3", name: "Søren Haddad", login: "soren" })];
    expect(accountsMatching(all, "").length).toBe(3);
    expect(accountsMatching(all, " EXAMPLE ").map((a) => a.id)).toEqual(["p2"]);
    expect(accountsMatching(all, "søren").map((a) => a.id)).toEqual(["p3"]);
    expect(accountsMatching(all, "sor").map((a) => a.id)).toEqual(["p3"]);
    expect(accountsMatching(all, "nobody")).toEqual([]);
  });

  it("searches without accents, and with the letters that don't come apart typed plainly", () => {
    expect(folded("Ólafsdóttir")).toBe("olafsdottir");
    expect(folded("Søren")).toBe("soren");
    expect(folded("Łukasz")).toBe("lukasz");
    expect(folded("Straße")).toBe("strasse");
    expect(folded("Ærøskøbing")).toBe("aeroskobing");
    expect(folded("Fernández-Castillo")).toBe("fernandez-castillo");
    const all = [account({ id: "p1", name: "Farah Ólafsdóttir", login: "farah" }), account({ id: "p2", name: "Søren Haddad", login: "sh" }), account({ id: "p3", name: "Łukasz Kowalczyk", login: "lk" })];
    expect(accountsMatching(all, "olaf").map((a) => a.id)).toEqual(["p1"]);
    expect(accountsMatching(all, "soren").map((a) => a.id)).toEqual(["p2"]);
    expect(accountsMatching(all, "Lukasz").map((a) => a.id)).toEqual(["p3"]);
    // And the other way round: typed with the accent, it finds the same.
    expect(accountsMatching(all, "ÓLAF").map((a) => a.id)).toEqual(["p1"]);
  });

  it("keeps an invitation's days as the server does, 1 to 30", () => {
    expect(invitationDays("7")).toBe(7);
    expect(invitationDays("50")).toBe(30);
    expect(invitationDays("")).toBe(1);
  });

  it("says the operator's own account can't be disabled, and why", () => {
    expect(operatorRefusal(refused(409, "operator", "the operator cannot be disabled"), "Disabling")).toEqual({ title: "The operator's own account can't be disabled.", detail: "No one could then run the server." });
    expect(operatorRefusal(refused(409, "not_disabled", "the account is not disabled"), "Enabling").title).toBe("That account isn't disabled.");
  });
});
