import { describe, expect, it } from "vitest";

import { repositoryNameIssue, repositoryNameOf } from "./project-repository.ts";

describe("repositoryNameOf", () => {
  // The database names a project's first repository by the same rule (migration 0259).
  it.each([
    ["git@github.com:acme/API Server.git/", "The API", "api-server"],
    ["https://gitlab.com/acme/payments-sdk", "x", "payments-sdk"],
    ["ssh://git@host.example/team/late", "x", "late"],
    ["git@host.example:_Tools.git", "x", "tools"],
    [null, "My notes", "my-notes"],
    [null, "Σ", "repository"],
  ])("names %s in %s as %s", (origin, project, name) => {
    expect(repositoryNameOf(origin, project)).toBe(name);
    expect(repositoryNameIssue(name, [])).toBeNull();
  });
});

describe("repositoryNameIssue", () => {
  it.each(["", "..", "-api", "API", "api/web", "a".repeat(65)])("refuses %j", (name) => {
    expect(repositoryNameIssue(name, [])).not.toBeNull();
  });

  it("refuses a name the project has", () => {
    expect(repositoryNameIssue("api", ["web", "api"])).toContain("api");
    expect(repositoryNameIssue("api", ["web"])).toBeNull();
  });
});
