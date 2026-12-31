import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { NetworkPolicy } from "#/api/generated.ts";

import { changedWords, drafted, droppedWords, hostLimits, modeWord, networkRefusal, portsWord, reachWords, rowsOf, settling } from "./network.ts";

const policy = (over: Partial<NetworkPolicy> = {}): NetworkPolicy => ({ project: "p1", mode: "restricted", hosts: [], revision: 3, workspaces: 0, current: 0, behind: [], asleep: 0, ...over });

const refused = (status: number, code: string, message: string): Failure => ({ kind: "refused", status, code, message, retryAfter: null });

describe("a project's network policy in words", () => {
  it("says each host with its ports, 443 when none, and the paths it is limited to", () => {
    expect(modeWord("standard")).toBe("Standard");
    expect(modeWord("restricted")).toBe("Restricted");
    expect(portsWord(undefined)).toBe("port 443");
    expect(portsWord([443, 8443])).toBe("ports 443, 8443");
    expect(hostLimits({ host: "files.example", ports: [443, 8443], paths: ["/dist/", "/v2/"] })).toBe("ports 443, 8443, only /dist/, /v2/");
  });

  it("says when it last changed, and by whom while they are in the organization, with their login", () => {
    const ada = { person: "u1", name: "Ada Lovelace", login: "ada" };
    expect(changedWords(policy({ revision: 0 }), [ada])).toBe("Never: it's the Standard every project starts with.");
    expect(changedWords(policy({ changed_by: "u1", changed_at: "2027-01-01T09:00:00Z" }), [ada])).toBe("1 Jan 2027, by Ada Lovelace (ada)");
    expect(changedWords(policy({ changed_by: "u2", changed_at: "2027-01-01T09:00:00Z" }), [ada])).toBe("1 Jan 2027");
  });

  it("says how far it has reached, and reads again only while a running workspace isn't on it", () => {
    expect(reachWords(policy())).toEqual(["No workspace of it runs now."]);
    expect(reachWords(policy({ workspaces: 1, current: 1, asleep: 1 }))).toEqual(["On it now: 1 of 1 running workspace.", "1 session asleep: it starts on it."]);
    expect(reachWords(policy({ workspaces: 4, current: 3, asleep: 2, more: true }))).toEqual(["On it now: 3 of 4 running workspaces.", "2 sessions asleep: each starts on it.", "More of its sessions are on machines than were counted."]);
    expect(settling(policy({ workspaces: 4, current: 3 }))).toBe(true);
    expect(settling(policy({ workspaces: 4, current: 4 }))).toBe(false);
    expect(settling(undefined)).toBe(false);
  });
});

describe("an owner's change, as the server takes it", () => {
  it("lists no hosts for Standard, and skips an empty row", () => {
    expect(drafted("standard", [{ host: "pypi.org", ports: "", paths: "" }], 3)).toEqual({ ok: true, draft: { mode: "standard", hosts: [], revision: 3 } });
    expect(drafted("restricted", [{ host: " pypi.org ", ports: "", paths: "" }, { host: "", ports: "", paths: "" }, { host: "files.example", ports: "443, 8443", paths: "/dist/ /v2/" }], 3)).toEqual({
      ok: true,
      draft: { mode: "restricted", hosts: [{ host: "pypi.org" }, { host: "files.example", ports: [443, 8443], paths: ["/dist/", "/v2/"] }], revision: 3 },
    });
  });

  it("says which row can't be read and why, before anything is sent", () => {
    expect(drafted("restricted", [{ host: "pypi.org", ports: "443", paths: "" }, { host: "", ports: "8443", paths: "" }], 3)).toEqual({ ok: false, row: 1, field: "host", words: "Name the host, or remove the row." });
    expect(drafted("restricted", [{ host: "pypi.org", ports: "443, https", paths: "" }], 3)).toMatchObject({ ok: false, row: 0, field: "ports", words: "https isn't a port: ports are numbers from 1 to 65535, with commas between." });
    expect(drafted("restricted", [{ host: "pypi.org", ports: "70000", paths: "" }], 3)).toMatchObject({ ok: false, field: "ports" });
  });

  it("says that choosing Standard drops a Restricted policy's hosts for good", () => {
    const saved = policy({ hosts: [{ host: "pypi.org" }, { host: "files.example" }] });
    expect(droppedWords(saved, "standard")).toBe("Its 2 hosts aren't kept: Restricted would start from an empty list.");
    expect(droppedWords(policy({ hosts: [{ host: "pypi.org" }] }), "standard")).toBe("Its 1 host isn't kept: Restricted would start from an empty list.");
    expect(droppedWords(saved, "restricted")).toBeNull();
    expect(droppedWords(policy({ hosts: [] }), "standard")).toBeNull();
    expect(droppedWords(policy({ mode: "standard" }), "standard")).toBeNull();
  });

  it("reads a policy back into the form as it was saved", () => {
    expect(rowsOf(policy({ hosts: [{ host: "files.example", ports: [443, 8443], paths: ["/dist/"] }, { host: "pypi.org" }] }))).toEqual([
      { host: "files.example", ports: "443, 8443", paths: "/dist/" },
      { host: "pypi.org", ports: "", paths: "" },
    ]);
  });

  it("says a refusal in the server's words, and a stale one as a read again", () => {
    expect(networkRefusal(refused(409, "stale", "the network policy changed since it was read: it is at revision 4 now; read it again, and decide again"))).toEqual({
      title: "Someone changed the policy while you were changing it.",
      detail: "Nothing of yours was saved. Read it again, and decide again.",
      stale: true,
    });
    expect(networkRefusal(refused(400, "invalid", "pypi.org is listed twice: list it once, with all its ports"))).toEqual({ title: "The policy wasn't saved.", detail: "pypi.org is listed twice: list it once, with all its ports.", stale: false });
    // A host keeps its own spelling at the start of the sentence.
    expect(networkRefusal(refused(400, "invalid", "*.pypi.org is a wildcard: name each host instead")).detail).toBe("*.pypi.org is a wildcard: name each host instead.");
    expect(networkRefusal(refused(403, "forbidden", "an access key cannot do this: sign in with your password")).title).toBe("Only the organization's owners change it, signed in with their password.");
    expect(networkRefusal({ kind: "unreachable" }).stale).toBe(false);
  });
});
