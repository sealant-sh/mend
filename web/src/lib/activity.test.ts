import { describe, expect, it } from "vitest";

import { AUDIT_ACTIONS } from "#/api/generated.ts";

import { activityWords, type AuditEvent, hasWords } from "./activity.ts";

const ADA = "00000000-0000-4000-8000-0000000000a1";
const BEA = "00000000-0000-4000-8000-0000000000b2";

/** A row as the server gives it: the actor by name and login, the subject's name read beside it. */
const row = (action: string, detail: Record<string, unknown> = {}, over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: 1,
  at: "2027-01-01T09:00:00Z",
  actor: ADA,
  actor_name: "Ada Lovelace",
  actor_login: "ada",
  action,
  subject: BEA,
  subject_name: "Bea Example (bea)",
  detail: JSON.stringify(detail),
  ...over,
});

describe("the organization's activity in words", () => {
  it("has words for every code the API document lists, and none of them is the code itself or an id", () => {
    expect(AUDIT_ACTIONS.length).toBeGreaterThan(20);
    for (const code of AUDIT_ACTIONS) {
      expect(hasWords(code), code).toBe(true);
      const w = activityWords(row(code, { name: "laptop", role: "owner", days: 30, mode: "restricted", hosts: 2 }, { subject_name: code.startsWith("project.") ? "checkout" : code.startsWith("machine.") ? "studio" : "Bea Example (bea)" }));
      expect(w, code).not.toContain(code);
      expect(w, code).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(w, code).toMatch(/^Ada Lovelace \(ada\) .+\.$/);
    }
  });

  it("shows a code it has no words for as it is", () => {
    expect(hasWords("member.teleported")).toBe(false);
    expect(activityWords(row("member.teleported"))).toBe("Ada Lovelace (ada): member.teleported");
  });

  it("names whom a change was about as the server reads them now, a removed member too, and the server when no one acted", () => {
    expect(activityWords(row("member.role_changed", { role: "owner", was: "member" }))).toBe("Ada Lovelace (ada) made Bea Example (bea) an owner.");
    expect(activityWords(row("member.removed", { role: "member", keys_revoked: 2 }))).toBe("Ada Lovelace (ada) removed Bea Example (bea) from the organization, and their 2 access keys were revoked.");
    expect(activityWords(row("machine.removed", {}, { subject_name: "studio" }))).toBe("Ada Lovelace (ada) removed the machine studio: drained, its workspaces removed, then cut off.");
    expect(activityWords(row("member.left", {}, { actor: BEA, actor_name: "Bea Example", actor_login: "bea" }))).toBe("Bea Example (bea) left the organization.");
    // A stop is asked when its owner loses access: whether its save then worked isn't this row's to say.
    expect(activityWords(row("session.stopped_no_access", {}, { actor: "", actor_name: "the server", actor_login: "" }))).toBe("The server stopped a session of Bea Example (bea), who no longer has access to it.");
  });

  it("says another member's private project as a private project, never by its name or id", () => {
    expect(activityWords(row("project.visibility_changed", { shared: false }, { subject_name: "" }))).toBe("Ada Lovelace (ada) made a project private.");
    expect(activityWords(row("project.visibility_changed", { shared: true }, { subject_name: "checkout" }))).toBe("Ada Lovelace (ada) shared the project checkout with the organization.");
    expect(activityWords(row("project.network_changed", { mode: "restricted", hosts: 1 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) changed the network policy of a private project to Restricted, with 1 host.");
    expect(activityWords(row("project.env_changed", { name: "STRIPE_KEY", lane: "secret", change: "added", from: 1, revision: 2 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) added the secret STRIPE_KEY to a private project.");
    expect(activityWords(row("project.env_changed", { name: "PORT", lane: "variable", change: "removed", from: 2, revision: 3 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) removed the variable PORT from a private project.");
    expect(activityWords(row("project.env_changed", { name: "DATABASE_URL", lane: "secret", change: "moved", from: 3, revision: 4 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) moved the variable DATABASE_URL of a private project to its secrets.");
    // A rename names neither name, whoever reads it.
    expect(activityWords(row("project.renamed", {}, { subject_name: "checkout" }))).toBe("Ada Lovelace (ada) renamed a project.");
    expect(activityWords(row("project.deleted", { sessions: 2, discarded_unsaved: 0 }, { subject_name: "checkout" }))).toBe("Ada Lovelace (ada) deleted the project checkout and its 2 sessions.");
    expect(activityWords(row("project.deleted", { sessions: 0, discarded_unsaved: 0 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) deleted a private project.");
    expect(activityWords(row("project.repository_changed", { repository: 1, host_changed: true }, { subject_name: "checkout" }))).toBe("Ada Lovelace (ada) gave the repository of the project checkout a new address, on another host.");
    expect(activityWords(row("project.repository_changed", { repository: 1, host_changed: false }, { subject_name: "" }))).toBe("Ada Lovelace (ada) gave the repository of a private project a new address.");
  });

  it("says what each change did from its details", () => {
    expect(activityWords(row("access_key.created", { name: "laptop", days: 0 }))).toBe("Ada Lovelace (ada) made the access key “laptop”, which never expires.");
    expect(activityWords(row("access_key.created", { name: "ci", days: 90, by: "approval" }))).toBe("Ada Lovelace (ada) made the access key “ci” by approving mend login, for 90 days.");
    expect(activityWords(row("access_key.revoked", {}, { subject_name: "laptop" }))).toBe("Ada Lovelace (ada) revoked the access key “laptop”.");
    expect(activityWords(row("invitation.created", { role: "member", days: 7 }, { subject_name: "" }))).toBe("Ada Lovelace (ada) made an invitation to join as a member, for 7 days.");
    expect(activityWords(row("account.password_changed", { why: "reset link", sign_ins_ended: 2 }, { actor: BEA, actor_name: "Bea Example", actor_login: "bea", subject: BEA }))).toBe("Bea Example (bea) changed their password with a reset link; 2 other sign-ins ended.");
    expect(activityWords(row("machine.forgotten", { workspaces_lost: 1 }, { subject_name: "studio" }))).toBe("Ada Lovelace (ada) wrote off the machine studio; what 1 workspace on it hadn't saved is lost.");
  });

  it("reads details that aren't JSON as none, never as an error", () => {
    expect(activityWords({ ...row("invitation.revoked"), detail: "not json" })).toBe("Ada Lovelace (ada) revoked an invitation.");
  });
});
