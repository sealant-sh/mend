import { describe, expect, it } from "vitest";

import { asksFirst, meantUrl, rememberAdded, schemeProblem, takeAdded } from "./address.ts";

// The same cases as pkg/api's test of `meant_url` and `scheme_problem`.
describe("an address copied without its scheme", () => {
  it("is the https address meant", () => {
    for (const [bare, meant] of [
      ["github.com/acme/shop", "https://github.com/acme/shop"],
      ["gitlab.example.org/group/sub/app.git", "https://gitlab.example.org/group/sub/app.git"],
      [" github.com/acme/shop ", "https://github.com/acme/shop"],
    ] as const) {
      expect(meantUrl(bare)).toBe(meant);
      expect(schemeProblem(bare)).toEqual({ words: "Give the address with its scheme.", meant });
    }
  });
  it("a relative path is never right, and means nothing", () => {
    for (const relative of ["shop", "./shop", "../shop", "~/src/shop", "acme/shop", "C:\\work\\repo", "github.com", "github.com/", ".hidden/x", "a b.com/x/y"]) {
      expect(meantUrl(relative)).toBe("");
      expect(schemeProblem(relative)?.meant).toBe("");
      expect(schemeProblem(relative)?.words).toContain("absolute path");
    }
  });
  it("leaves what has a scheme, git's host:path and an absolute path to the server", () => {
    for (const ok of ["https://github.com/acme/shop", "http://git.example/o/r", "/srv/repos/app", "file:///srv/repo.git", "git@github.com:o/r.git", "forge.test:8443/private/app.git"]) {
      expect(schemeProblem(ok)).toBeNull();
      // git's host:path reads as a bare address to `meantUrl` alone: the SSH rule answers it first.
      if (!ok.includes("@") && !ok.startsWith("forge.test:")) expect(meantUrl(ok)).toBe("");
    }
  });
});

describe("what a look before adding means", () => {
  it("asks first when nothing is there or nothing answered, and notes a login needed or a look that couldn't tell, once", () => {
    expect(asksFirst({ reach: "not_found" })).toBe(true);
    expect(asksFirst({ reach: "unreachable" })).toBe(true);
    for (const reach of ["readable", "private", "login_refused", "unclear", "local", "unchecked"]) expect(asksFirst({ reach })).toBe(false);
    rememberAdded("p3", { reach: "login_refused", host: "github.com" });
    expect(takeAdded("p3")?.reach).toBe("login_refused");
    rememberAdded("p1", { reach: "private", host: "forge.test" });
    rememberAdded("p2", { reach: "readable" });
    expect(takeAdded("p1")?.host).toBe("forge.test");
    expect(takeAdded("p1")).toBeUndefined();
    expect(takeAdded("p2")).toBeUndefined();
  });
});
