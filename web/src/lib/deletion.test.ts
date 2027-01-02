import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { AccountDeletion, OrgDeletion } from "#/api/generated.ts";

import { accountBlockers, accountConfirmTarget, accountDeletedWords, accountDeletionRefusal, accountImpacts, orgBlockers, orgDeletedWords, orgDeletionRefusal, orgImpacts } from "./deletion.ts";

const acct = (over: Partial<AccountDeletion> = {}): AccountDeletion => ({
  person: "p1",
  name: "Bea Example",
  login: "bea",
  organizations: 1,
  private_projects: 0,
  private_sessions: 0,
  shared_sessions: 0,
  personal_machines: 0,
  lost: "account",
  code: "abc123",
  ...over,
});

const org = (over: Partial<OrgDeletion> = {}): OrgDeletion => ({
  id: "o1",
  name: "Northwind",
  projects: 0,
  sessions: 0,
  live_sessions: 0,
  machines: 0,
  members: 1,
  lost: "org",
  code: "def456",
  ...over,
});

const refused = (status: number, code: string, message = "m"): Failure => ({ kind: "refused", status, code, message, retryAfter: null });

describe("account deletion preview, blockers, and refusals", () => {
  it("lists last_operator, sole_owner, and busy blockers in action order", () => {
    expect(accountBlockers(acct(), true)).toEqual([]);
    const blocked = accountBlockers(
      acct({
        last_operator: true,
        sole_owner_orgs: [{ id: "o1", name: "Acme" }, { id: "o2", name: "Northwind" }],
        busy: "this is the server's last enabled operator account",
      }),
      true,
    );
    expect(blocked.map((b) => b.kind)).toEqual(["last_operator", "sole_owner"]);
    expect(blocked[1]?.detail).toBe("Add another owner to Acme and Northwind, or delete them first.");
    const busyOnly = accountBlockers(acct({ busy: "Fix total: a turn is running (mend stop)" }), true);
    expect(busyOnly).toEqual([{ kind: "busy", title: "It can't be deleted now.", detail: "Fix total: a turn is running." }]);
  });

  it("summarizes private projects, shared sessions, personal machines, and confirmation target", () => {
    expect(accountConfirmTarget(acct())).toBe("bea");
    expect(accountConfirmTarget(acct({ login: "" }))).toBe("Bea Example");
    const lines = accountImpacts(acct({ private_projects: 2, private_sessions: 3, shared_sessions: 1, personal_machines: 1 }), true);
    expect(lines[0]).toContain("2 private projects and 3 private sessions are deleted permanently");
    expect(lines[1]).toContain("1 session in shared projects is stopped and saved");
    expect(lines[2]).toContain("1 personal machine is drained and removed");
    expect(lines[3]).toContain("Your memberships");
  });

  it("explains wrong_password, changed, sole_owner, last_operator, operator, and deleted summary", () => {
    expect(accountDeletionRefusal(refused(403, "wrong_password"), true)).toMatchObject({ wrongPassword: true, changed: false });
    expect(accountDeletionRefusal(refused(409, "changed"), true)).toMatchObject({ changed: true, wrongPassword: false });
    expect(accountDeletionRefusal(refused(409, "sole_owner", "sole owner (`mend org delete`)"), true).detail).toBe("Sole owner.");
    expect(accountDeletionRefusal(refused(409, "last_operator"), true).changed).toBe(true);
    expect(accountDeletionRefusal(refused(409, "operator"), false).title).toBe("An operator's account can't be deleted here.");
    expect(accountDeletedWords("Bea Example (bea)", { private_projects: 1, private_sessions: 2, shared_sessions_stopped: 0, personal_machines: 0 })).toBe("Deleted Bea Example (bea) (1 private project, 2 private sessions).");
  });
});

describe("organization deletion preview, blockers, and refusals", () => {
  it("lists last_organization and busy blockers and summarizes impacts", () => {
    expect(orgBlockers(org())).toEqual([]);
    expect(orgBlockers(org({ last_organization: true, busy: "this is the server's only remaining organization" })).map((b) => b.kind)).toEqual(["last_organization"]);
    expect(orgBlockers(org({ busy: "Session 1 is landing (mend land)" }))).toEqual([{ kind: "busy", title: "It can't be deleted now.", detail: "Session 1 is landing." }]);
    const lines = orgImpacts(org({ projects: 2, sessions: 4, machines: 1, members: 3 }));
    expect(lines[0]).toContain("2 projects and 4 sessions are deleted permanently");
    expect(lines[1]).toContain("1 machine is drained and removed");
    expect(lines[2]).toContain("3 members lose access to it");
    expect(lines[3]).toContain("Repositories on Git hosts aren't touched");
  });

  it("explains wrong_password, last_organization, changed, and deleted summary", () => {
    expect(orgDeletionRefusal(refused(403, "wrong_password"), false)).toMatchObject({ wrongPassword: true, changed: false });
    expect(orgDeletionRefusal(refused(409, "last_organization"), false).changed).toBe(true);
    expect(orgDeletionRefusal(refused(409, "changed"), true).changed).toBe(true);
    expect(orgDeletedWords("Northwind", { projects: 0, sessions: 0, machines: 0, members_removed: 2 })).toBe("Deleted Northwind.");
    expect(orgDeletedWords("Northwind", { projects: 2, sessions: 3, machines: 1, members_removed: 2 })).toBe("Deleted Northwind (2 projects, 3 sessions).");
  });
});
