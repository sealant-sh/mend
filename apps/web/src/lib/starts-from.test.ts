import { describe, expect, it } from "vitest";

import {
  type ProjectRepository,
  startedRepositories,
  startingBranches,
  type StartingRepository,
  startsFromParts,
} from "./starts-from.ts";

const repository = (
  name: string,
  defaultBranch: string,
  branches: ReadonlyArray<string> | null,
): StartingRepository => ({ name, defaultBranch, branches });

const said = (repositories: ReadonlyArray<StartingRepository>, start: string | null) =>
  startsFromParts(repositories, start)
    .map((part) => ("branch" in part ? `\`${part.branch}\`` : part.text))
    .join("");

const API = repository("api", "main", ["main", "feat/tax-lines"]);
const WEB = repository("web", "main", ["feat/tax-lines", "main"]);
const SDK = repository("sdk", "master", ["master"]);

describe("where a new worktree starts", () => {
  it("names each repository's own default branch until a branch is picked", () => {
    expect(said([API, WEB], null)).toBe("Starts from `main` in api and web.");
    expect(said([API, WEB, SDK], null)).toBe(
      "Starts from `main` in api and web, and from `master` in sdk.",
    );
  });

  it("says where the repositories without the picked branch start", () => {
    expect(said([API, WEB, SDK], "feat/tax-lines")).toBe(
      "Starts from `feat/tax-lines` in api and web, and from `master` in sdk, which has no such branch.",
    );
    expect(said([API, WEB], "feat/tax-lines")).toBe("Starts from `feat/tax-lines` in api and web.");
  });

  it("never says a repository lacks a branch it hasn't read", () => {
    expect(said([API, repository("sdk", "master", null)], "feat/tax-lines")).toBe(
      "Starts from `feat/tax-lines` in api. Mend checks sdk when the session starts.",
    );
  });

  it("offers each branch once, with who has it unless all do", () => {
    expect(startingBranches([API, WEB, SDK])).toEqual([
      { name: "main", only: ["api", "web"] },
      { name: "feat/tax-lines", only: ["api", "web"] },
      { name: "master", only: ["sdk"] },
    ]);
    expect(startingBranches([API, WEB])[0]).toEqual({ name: "main", only: [] });
  });
});

const read = (each: StartingRepository): ProjectRepository => ({
  ...each,
  id: `r-${each.name}`,
  heads: (each.branches ?? []).map((name) => ({ name, sha: `${each.name}@${name}` })),
});

describe("what each repository starts at", () => {
  it("follows the sentence: the picked branch where there is one, else the default", () => {
    expect(startedRepositories([API, SDK].map(read), "feat/tax-lines")).toEqual([
      { id: "r-api", name: "api", branch: "feat/tax-lines", commit: "api@feat/tax-lines" },
      { id: "r-sdk", name: "sdk", branch: "master", commit: "sdk@master" },
    ]);
  });

  it("claims no commit for a repository whose branches weren't read", () => {
    const unread = read(repository("sdk", "master", null));
    expect(startedRepositories([unread], null)).toMatchObject([{ branch: "master", commit: null }]);
    expect(startedRepositories([unread], "feat/x")[0]?.commit).toBeNull();
  });
});
