import { describe, expect, it } from "vitest";

import { accountProblems, loginProblem, newPasswordProblems } from "./accounts.ts";
import { nextAttempt } from "./attempt.ts";
import { takeFragmentSecret } from "./fragment.ts";
import { safeNext } from "./next.ts";
import { buildOfPage, isLoadFailure } from "./updated.ts";
import { failureWords, sentence, waitWords } from "./words.ts";
import { signInWords } from "#/pages/sign-in.tsx";
import { forgeAt, gitConnectWords, gitLoginLine } from "#/pages/git-logins.tsx";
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
    expect(sentence("done.")).toBe("Done.");
    // A branch, a host or a path keeps its own spelling.
    expect(sentence("mend/try-tax is protected on github.com")).toBe("mend/try-tax is protected on github.com.");
    expect(sentence("gitlab.com is not GitHub")).toBe("gitlab.com is not GitHub.");
    expect(sentence("/srv/repos/checkout is gone")).toBe("/srv/repos/checkout is gone.");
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

describe("a Git login's words", () => {
  const refusal = (status: number, code: string, message = "") => ({ kind: "refused" as const, status, code, message, retryAfter: null });
  const now = new Date("2026-12-31T12:00:00Z");
  const login = { forge: "github", host: "github.com", account: "octo-cat", hint: "1a2b", state: "ok", checked_at: "2026-12-31T11:59:50Z", connected_at: "2026-12-31T11:59:50Z" };

  it("names a forge's own host by the forge alone, and another with it", () => {
    expect(forgeAt("github", "github.com")).toBe("GitHub");
    expect(forgeAt("gitlab", "")).toBe("GitLab");
    expect(forgeAt("github", "git.example.com:8443")).toBe("GitHub at git.example.com:8443");
  });

  it("says whose a login is, and its expiry and scopes only when the forge said them", () => {
    expect(gitLoginLine(login, now)).toBe("octo-cat on github.com, a token ending 1a2b, connected just now.");
    expect(gitLoginLine({ ...login, expires_at: "2027-06-30T12:00:00Z", scopes: "repo, read:org" }, now)).toBe(
      "octo-cat on github.com, a token ending 1a2b, connected just now. It lapses on 30 Jun 2027. Its scopes: repo, read:org.",
    );
  });

  it("gives each of the server's codes words of its own", () => {
    expect(gitConnectWords(refusal(400, "refused"), "github", "").title).toBe("GitHub refused the token.");
    expect(gitConnectWords(refusal(400, "refused"), "gitlab", "git.example.com").title).toBe("GitLab at git.example.com refused the token.");
    expect(gitConnectWords(refusal(400, "sso"), "github", "").detail).toContain("choose Configure SSO");
    expect(gitConnectWords(refusal(502, "unchecked"), "github", "").title).toBe("Mend couldn't check the token with github.com.");
    expect(gitConnectWords(refusal(502, "unchecked"), "gitlab", "git.example.com").detail).toContain("Nothing there answered as GitLab does.");
    expect(gitConnectWords(refusal(503, "busy"), "github", "").title).toBe("Mend is checking another Git login.");
    expect(gitConnectWords(refusal(503, "no_logins"), "github", "").title).toBe("This server keeps no logins.");
    expect(gitConnectWords(refusal(400, "invalid", "'a/b' is not a host name: give the host alone, like github.com"), "github", "a/b")).toEqual({
      title: "Mend didn't take this login.",
      detail: "'a/b' is not a host name: give the host alone, like github.com.",
    });
  });

  it("leaves no answer of the server's to a refusal it does not know", () => {
    expect(gitConnectWords({ kind: "unreachable" }, "github", "").title).toBe("Mend's server didn't answer.");
  });
});

describe("a start's operation ids", () => {
  const ids = () => {
    let n = 0;
    return () => `op-${++n}`;
  };
  const input = { project: "p1", agent: "codex", model: "gpt-5.4", effort: "medium", text: "Fix the cart" };

  it("sends a try again unchanged under the same ids", () => {
    const id = ids();
    const first = nextAttempt(null, input, id);
    expect(first).toEqual({ create: "op-1", prompt: "op-2", session: null, made: input });
    expect(nextAttempt(first, input, id)).toBe(first);
    const made = { ...first, session: "s1" };
    expect(nextAttempt(made, input, id)).toBe(made);
  });

  it("gives a new session's ids when the text, project, agent, model or effort changed before it was made", () => {
    for (const changed of [{ text: "Fix the cart total" }, { project: "p2" }, { agent: "claude" }, { model: "gpt-5.4-mini" }, { effort: "high" }]) {
      const id = ids();
      const first = nextAttempt(null, input, id);
      const next = nextAttempt(first, { ...input, ...changed }, id);
      expect(next.create).toBe("op-3");
      expect(next.prompt).toBe("op-4");
      expect(next.session).toBeNull();
    }
  });

  it("keeps the session it made, and gives an edited prompt an id of its own", () => {
    const id = ids();
    const made = { ...nextAttempt(null, input, id), session: "s1" };
    const next = nextAttempt(made, { ...input, text: "Fix the cart total" }, id);
    expect(next).toEqual({ create: "op-1", prompt: "op-3", session: "s1", made: { ...input, text: "Fix the cart total" } });
  });
});
