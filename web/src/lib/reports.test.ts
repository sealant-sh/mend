import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { OperatorReports } from "#/api/generated.ts";

import { ago, codedParts, countsLine, keptOffSaid, dialogWords, failureOfCode, machinesLine, memberLine, reportsRefusal, reportsState } from "./reports.ts";

const view = (over: Partial<OperatorReports> = {}): OperatorReports => ({ to: "off", found: "own", host: "sentry.acme.dev", why_off: "never_on", revision: 0, ...over });
const refused = (status: number, code: string): Failure => ({ kind: "refused", status, code, message: "", retryAfter: null });

describe("the error reports section, in each state", () => {
  it("says where reports would go before they are on, and offers to turn them on", () => {
    const s = reportsState(view());
    expect(s.label).toBe("Error reports are off.");
    expect(s.detail).toBe("If you turn them on, this server and its machines send a report of each error to your Sentry at sentry.acme.dev.");
    expect(s.action).toBe("on");
    expect(reportsState(view({ found: "makers", host: "" })).detail).toContain("the people who make Mend, so they can find and fix what goes wrong");
  });

  it("says when there is nowhere to send them, and how to name a Sentry, with nothing to press", () => {
    const s = reportsState(view({ found: "off", host: "", why_off: "none_found" }));
    expect(s.detail).toBe("This server has no Sentry to send them to. To use your own, start the server with SENTRY_DSN set to its DSN, or with --sentry-dsn-file FILE.");
    expect(s.action).toBeNull();
  });

  it("says who turned them off and when, not that they never were", () => {
    const s = reportsState(view({ why_off: "switched_off", revision: 2, changed_by: "Ada Lovelace (ada)", changed_secs: 7_200 }));
    expect(s.detail).toBe("Ada Lovelace (ada) turned them off 2 hours ago. If you turn them on again, this server and its machines send a report of each error to your Sentry at sentry.acme.dev.");
    expect(s.action).toBe("on");
  });

  it("says a yes was for another destination, with the one the server would use now, or none", () => {
    const moved = reportsState(view({ found: "makers", host: "", agreed: "own", why_off: "changed_destination", revision: 3, changed_by: "Ada Lovelace (ada)" }));
    expect(moved.detail).toBe("Ada Lovelace (ada) said yes to sending them to your own Sentry, but this server would now send them to the people who make Mend, so they can find and fix what goes wrong. Turn them on again if that is where they should go, or keep them off, and the yes is taken back.");
    expect(moved.action).toBe("on");
    expect(moved.keepOff).toBe(true);
    const gone = reportsState(view({ found: "off", host: "", agreed: "makers", why_off: "changed_destination", revision: 3, changed_by: "Ada Lovelace (ada)" }));
    expect(gone.detail).toBe("Ada Lovelace (ada) said yes to sending them to the people who make Mend, but this server has no Sentry to send them to now. To use your own, start the server with SENTRY_DSN set to its DSN, or with --sentry-dsn-file FILE. Or keep them off, and the yes is taken back.");
    expect(gone.action).toBeNull();
    expect(gone.keepOff).toBe(true);
    // No other state offers to keep them off: there is no yes to take back.
    for (const why of ["never_on", "switched_off", "none_found", "unread"]) expect(reportsState(view({ why_off: why })).keepOff ?? false).toBe(false);
    expect(keptOffSaid("own")).toBe("Error reports are off, and the yes to sending them to your own Sentry is taken back.");
  });

  it("says a setting that couldn't be read, with nothing to press", () => {
    const s = reportsState(view({ why_off: "unread" }));
    expect(s.detail).toBe("The server couldn't read this setting when it started. Its log says why. Restart it to try again.");
    expect(s.action).toBeNull();
  });

  it("says where they go while on, who turned them on and when, and offers to turn them off", () => {
    const s = reportsState(view({ to: "own", why_off: "", revision: 1, changed_by: "Ada Lovelace (ada)", changed_secs: 30 }));
    expect(s.label).toBe("Error reports are on.");
    expect(s.detail).toBe("This server and its machines send a report of each error to your Sentry at sentry.acme.dev. Ada Lovelace (ada) turned them on just now.");
    expect(s.action).toBe("off");
  });
});

describe("the dialog before turning them on", () => {
  it("says what a report to the operator's own Sentry holds, ids among it", () => {
    const d = dialogWords(view());
    expect(d.title).toBe("Send error reports to sentry.acme.dev?");
    expect(d.lines).toContain("It never holds a message's words, a name, a repository, a path, a prompt, code or a secret.");
    expect(d.lines).toContain("It also holds ids, such as the session's, that mean something only inside this server.");
    expect(d.lines.join(" ")).not.toContain("a project");
    expect(d.lines.at(-1)).toBe("Sentry also sees the network address each report comes from.");
  });

  it("says what a report to Mend's makers leaves out, and how a machine's owner says no", () => {
    const d = dialogWords(view({ found: "makers", host: "" }));
    expect(d.title).toBe("Send error reports to the people who make Mend?");
    expect(d.lines).toContain("Reports to the people who make Mend also leave out ids, ports and process ids.");
    expect(d.lines).toContain("A machine's owner can say no for it with mend node install -- --no-error-reports.");
    expect(d.lines.join(" ")).not.toContain("It also holds ids");
  });
});

describe("the counts, the machines, and what everyone reads", () => {
  it("says the counts since the server started, with the last failure in words, or nothing before any", () => {
    expect(countsLine(view())).toBeNull();
    expect(countsLine(view({ sent: 12, failed: 2, withheld: 5, last_failure: "sentry:status_503" }))).toBe("12 sent, 2 failed, 5 not sent because reports were off. The last failure was HTTP 503.");
    expect(countsLine(view({ failed: 1, last_failure: "makers:connect" }))).toBe("0 sent, 1 failed, 0 not sent because reports were off. The last failure was a connection that could not be made.");
    expect(failureOfCode("")).toBe("");
  });

  it("names the machines that send nothing, for both reasons, or nothing when all send", () => {
    expect(machinesLine(view())).toBeNull();
    expect(machinesLine(view({ nodes_without: ["attic", "tower"] }))).toBe("attic, tower. Their owner said no for them, or they have no Sentry of their own named.");
  });

  it("tells everyone where reports go, and a machine's owner how to say no", () => {
    expect(memberLine("off")).toEqual({ title: "Error reports are off.", detail: "", command: "" });
    expect(memberLine("own").detail).toBe("This server sends a report of each error to its operator's Sentry. If you run a machine of your own here, you can keep it from sending any by running this on it:");
    expect(memberLine("own").command).toBe("mend node install -- --no-error-reports");
    expect(memberLine("makers").detail).toContain("to the people who make Mend.");
  });

  it("says times ago in words", () => {
    expect(ago(5)).toBe("just now");
    expect(ago(60)).toBe("a minute ago");
    expect(ago(3_600)).toBe("an hour ago");
    expect(ago(3 * 86_400)).toBe("3 days ago");
  });

  it("words each refusal of a change", () => {
    expect(reportsRefusal(refused(409, "changed")).title).toBe("The setting changed since you opened this page.");
    expect(reportsRefusal(refused(409, "no_sentry")).title).toBe("This server has no Sentry to send reports to.");
    expect(reportsRefusal(refused(503, "not_in_effect")).title).toBe("The setting is saved, but the server hasn't put it in effect yet.");
  });
});

describe("commands and names set apart", () => {
  it("cuts the words around each command and name, in order", () => {
    expect(codedParts("start it with SENTRY_DSN set, or with --sentry-dsn-file FILE.")).toEqual([
      { text: "start it with ", code: false },
      { text: "SENTRY_DSN", code: true },
      { text: " set, or with ", code: false },
      { text: "--sentry-dsn-file FILE", code: true },
      { text: ".", code: false },
    ]);
    expect(codedParts("no command here")).toEqual([{ text: "no command here", code: false }]);
  });
});
