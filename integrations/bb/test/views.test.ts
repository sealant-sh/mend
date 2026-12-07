import { describe, expect, it } from "vitest";

import { type Target, viewOfLink, viewOfSession } from "../src/views.ts";

const desktop = { pageProtocol: "http:", phoneApp: false };
const MEND = "https://mend.example";
const SESSION = `${MEND}/sessions/s_1`;
const target: Target = { sessionUrl: SESSION, mendOrigin: MEND };
const session = { _tag: "Session", sessionUrl: SESSION, mendOrigin: MEND } as const;

describe("viewOfSession", () => {
  it("asks for a link only where the page can be framed", () => {
    expect(viewOfSession(session, desktop)).toEqual({ _tag: "Opening", target, again: false });
  });

  it("opens outside on bb's phone app without asking for a link", () => {
    expect(viewOfSession(session, { ...desktop, phoneApp: true })).toEqual({
      _tag: "Outside",
      target,
      reason: "mobile",
    });
  });

  it("opens outside when bb is on https and Mend on http", () => {
    const http = {
      _tag: "Session",
      sessionUrl: "http://mend.test/sessions/s_1",
      mendOrigin: "http://mend.test",
    } as const;
    expect(viewOfSession(http, { ...desktop, pageProtocol: "https:" })).toMatchObject({
      _tag: "Outside",
      reason: "mixed-content",
    });
  });

  it.each([
    ["on another server", "https://elsewhere.example/sessions/s_1"],
    ["that is not http(s)", "javascript:alert(1)"],
  ])("offers no Open in Mend for a session page %s", (_name, sessionUrl) => {
    expect(viewOfSession({ ...session, sessionUrl }, desktop)._tag).toBe("Trouble");
  });

  it("waits for the first prompt while the thread has no session or machine", () => {
    expect(viewOfSession({ _tag: "NoSession" }, desktop)).toEqual({ _tag: "NoSession" });
    expect(viewOfSession({ _tag: "NoMachine" }, desktop)).toEqual({ _tag: "NoSession" });
  });

  it("shows the CLI's trouble", () => {
    expect(viewOfSession({ _tag: "SignedOut" }, desktop)).toEqual({
      _tag: "Trouble",
      trouble: { _tag: "SignedOut" },
    });
  });
});

describe("viewOfLink", () => {
  const page = { ...desktop, now: 1_000 };

  it("frames a link on the CLI's server, not yet ready", () => {
    expect(
      viewOfLink({ _tag: "Link", url: `${MEND}/embed/e1#mel_k`, expiresAt: "x" }, target, page),
    ).toEqual({
      _tag: "Shown",
      target,
      url: `${MEND}/embed/e1#mel_k`,
      ready: false,
      shownAt: 1_000,
    });
  });

  it("never frames a link to another https server, and offers Open in Mend at the CLI's address", () => {
    const view = viewOfLink(
      { _tag: "Link", url: "https://attacker.example/embed/e1#mel_k", expiresAt: "x" },
      target,
      page,
    );
    expect(view).toEqual({ _tag: "Outside", target, reason: "other-server" });
    expect(JSON.stringify(view)).not.toContain("attacker.example");
  });

  it("offers Open in Mend at the CLI's address when the host refused a link to another server", () => {
    expect(viewOfLink({ _tag: "OtherServer" }, target, page)).toEqual({
      _tag: "Outside",
      target,
      reason: "other-server",
    });
  });

  it("never frames a link that is not http(s)", () => {
    expect(
      viewOfLink({ _tag: "Link", url: "javascript:alert(1)", expiresAt: "x" }, target, page),
    ).toEqual({ _tag: "Outside", target, reason: "other-server" });
  });

  it("opens outside when the link itself would be mixed content", () => {
    const http: Target = {
      sessionUrl: "http://mend.test/sessions/s_1",
      mendOrigin: "http://mend.test",
    };
    expect(
      viewOfLink({ _tag: "Link", url: "http://mend.test/embed/e1", expiresAt: "x" }, http, {
        ...page,
        pageProtocol: "https:",
      }),
    ).toEqual({ _tag: "Outside", target: http, reason: "mixed-content" });
  });
});
