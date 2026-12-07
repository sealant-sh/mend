import { describe, expect, it } from "vitest";

import { viewOfLink, viewOfSession } from "../src/views.ts";

const desktop = { pageProtocol: "http:", phoneApp: false };
const SESSION = "http://mend.test/sessions/s_1";

describe("viewOfSession", () => {
  it("asks for a link only where the page can be framed", () => {
    expect(viewOfSession({ _tag: "Session", sessionUrl: SESSION }, desktop)).toEqual({
      _tag: "Opening",
      sessionUrl: SESSION,
      again: false,
    });
  });

  it("opens outside on bb's phone app without asking for a link", () => {
    expect(
      viewOfSession({ _tag: "Session", sessionUrl: SESSION }, { ...desktop, phoneApp: true }),
    ).toEqual({ _tag: "Outside", sessionUrl: SESSION, reason: "mobile" });
  });

  it("opens outside when bb is on https and Mend on http", () => {
    expect(
      viewOfSession(
        { _tag: "Session", sessionUrl: SESSION },
        { ...desktop, pageProtocol: "https:" },
      ),
    ).toEqual({ _tag: "Outside", sessionUrl: SESSION, reason: "mixed-content" });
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

  it("frames the link on its own origin, not yet ready", () => {
    expect(
      viewOfLink({ _tag: "Link", url: "http://mend.test/embed#k", expiresAt: "x" }, SESSION, page),
    ).toEqual({
      _tag: "Shown",
      sessionUrl: SESSION,
      url: "http://mend.test/embed#k",
      origin: "http://mend.test",
      ready: false,
      shownAt: 1_000,
    });
  });

  it("never frames a link that is not http(s)", () => {
    expect(
      viewOfLink({ _tag: "Link", url: "javascript:alert(1)", expiresAt: "x" }, SESSION, page)._tag,
    ).toBe("Trouble");
  });

  it("opens outside when the link itself would be mixed content", () => {
    expect(
      viewOfLink({ _tag: "Link", url: "http://mend.test/embed", expiresAt: "x" }, SESSION, {
        ...page,
        pageProtocol: "https:",
      }),
    ).toEqual({ _tag: "Outside", sessionUrl: SESSION, reason: "mixed-content" });
  });
});
