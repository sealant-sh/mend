import { describe, expect, it } from "vitest";

import { accountProblems, loginProblem, newPasswordProblems } from "./accounts.ts";
import { takeFragmentSecret } from "./fragment.ts";
import { safeNext } from "./next.ts";
import { buildOfPage, isLoadFailure } from "./updated.ts";
import { failureWords, sentence, waitWords } from "./words.ts";
import { signInWords } from "#/pages/sign-in.tsx";
import { article, spentWords } from "#/pages/join.tsx";

const TOKEN = "a".repeat(64);

describe("a handed link's secret", () => {
  const at = (href: string) => {
    const url = new URL(href);
    const replaced: string[] = [];
    const location = { hash: url.hash, pathname: url.pathname, search: url.search } as Location;
    const history = { state: null, replaceState: (_s: unknown, _t: string, u: string) => replaced.push(u) } as unknown as History;
    return { secret: takeFragmentSecret(location, history), replaced };
  };

  it("is read once and taken out of the address bar", () => {
    const { secret, replaced } = at(`https://mend.example/join#${TOKEN}`);
    expect(secret).toBe(TOKEN);
    expect(replaced).toEqual(["/join"]);
  });

  it("is null with no fragment, and empty for one that is no token of Mend's", () => {
    expect(at("https://mend.example/join").secret).toBeNull();
    expect(at("https://mend.example/join#nope").secret).toBe("");
    expect(at(`https://mend.example/join#${TOKEN.toUpperCase()}`).secret).toBe("");
    // A malformed one is still taken out of the address bar.
    expect(at("https://mend.example/join#nope").replaced).toEqual(["/join"]);
  });
});

describe("where a sign-in goes after", () => {
  it("is a page of the console", () => {
    expect(safeNext("/settings/account")).toBe("/settings/account");
    expect(safeNext("/s/123?turn=2")).toBe("/s/123?turn=2");
    expect(safeNext("/")).toBe("/");
  });

  it("is home for anything else", () => {
    for (const bad of ["https://evil.example/", "//evil.example/", "/\\evil.example", "javascript:alert(1)", "/sessions/1", "/settings\u0000", 42, undefined]) {
      expect(safeNext(bad)).toBe("/");
    }
  });
});

describe("a page's build", () => {
  it("is read from its meta tag, and a page not built yet has none", () => {
    expect(buildOfPage('<meta name="mend-build" content="8c9be96f" />')).toBe("8c9be96f");
    expect(buildOfPage('<meta name="mend-build" content="%MEND_BUILD%" />')).toBeNull();
    expect(buildOfPage("<p>The web console isn't available</p>")).toBeNull();
  });

  it("knows a file that failed to load from any other failure", () => {
    expect(isLoadFailure(new TypeError("Failed to fetch dynamically imported module: /assets/x.js"))).toBe(true);
    expect(isLoadFailure(new TypeError("error loading dynamically imported module"))).toBe(true);
    expect(isLoadFailure(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isLoadFailure(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isLoadFailure("a string")).toBe(false);
  });
});

describe("a failure in words", () => {
  const refused = (status: number, code: string, message: string, retryAfter: number | null = null) => ({ kind: "refused" as const, status, code, message, retryAfter });

  it("never shows an exception, and always says what to do", () => {
    for (const f of [{ kind: "unreachable" as const }, { kind: "unreadable" as const, status: 200 }, refused(500, "internal", ""), refused(418, "", "")]) {
      const w = failureWords(f, "It");
      expect(w.title).toMatch(/\.$/);
      expect(w.detail).toMatch(/[Tt]ry again|Reload/);
    }
  });

  it("takes the server's words as a sentence", () => {
    expect(sentence("the body is not UTF-8")).toBe("The body is not UTF-8.");
    expect(sentence("done!")).toBe("Done!");
    expect(failureWords(refused(400, "invalid", "give your name"), "Joining").detail).toBe("Give your name.");
  });

  it("says how long a busy server asked to wait", () => {
    expect(waitWords(1)).toBe("a second");
    expect(waitWords(30)).toBe("30 seconds");
    expect(waitWords(900)).toBe("15 minutes");
    expect(failureWords(refused(503, "busy", "try again in a second", 1), "It").detail).toContain("Try again in a second.");
  });

  it("says each refused sign-in in the console's own words", () => {
    expect(signInWords(refused(401, "wrong", "wrong login or password")).title).toBe("Wrong login or password.");
    expect(signInWords(refused(429, "slowed", "too many failed sign-ins; try again in 120 s", 120)).detail).toContain("Try again in 2 minutes.");
    expect(signInWords(refused(403, "no_organization", "this account belongs to no organization")).title).toBe("Your account isn't in an organization.");
    expect(signInWords({ kind: "unreachable" }).title).toBe("Mend's server didn't answer.");
  });
});

describe("a new account's fields", () => {
  it("are checked as the server checks them", () => {
    expect(loginProblem("ada")).toBeUndefined();
    expect(loginProblem("Ada.L")).toBeUndefined();
    expect(loginProblem("-ada")).toBeDefined();
    expect(loginProblem("a".repeat(65))).toBeDefined();
    expect(loginProblem("")).toBeDefined();
    expect(newPasswordProblems({ password: "short", confirm: "short" }).password).toBeDefined();
    expect(newPasswordProblems({ password: "long enough!", confirm: "long enough?" }).confirm).toBeDefined();
    expect(accountProblems({ name: "Bea", login: "bea", password: "long enough!", confirm: "long enough!" })).toEqual({});
    expect(Object.keys(accountProblems({ name: " ", login: "", password: "", confirm: "x" }))).toEqual(["name", "login", "password", "confirm"]);
  });
});

describe("an invitation's words", () => {
  it("name its role and why it can't be used", () => {
    expect(article("owner")).toBe("an owner");
    expect(article("member")).toBe("a member");
    expect(spentWords("revoked")).toBe("An owner revoked it.");
    expect(spentWords("frozen")).toBe("It is frozen.");
  });
});
