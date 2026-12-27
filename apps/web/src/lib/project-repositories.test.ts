import { ProjectRepositoryId } from "@mend/domain";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";

import { changeOf, removalWords, repositoryRefusalOf } from "./project-repositories.ts";

const api = {
  id: ProjectRepositoryId.make("r-api"),
  name: "api",
  originUrl: "git@github.com:northwind/checkout-api.git",
  defaultBranch: "main",
  gitAuthMode: "mend-key" as const,
  installCommand: null,
  worktrees: 2,
  sessions: 5,
};
const web = { id: ProjectRepositoryId.make("r-web"), name: "web" };

describe("changeOf", () => {
  const same = {
    name: "api",
    defaultBranch: "main",
    gitAuthMode: "mend-key" as const,
    installCommand: "",
  };

  it("sends only what changed, and nothing when nothing did", () => {
    expect(changeOf(api, same)).toBeNull();
    expect(changeOf(api, { ...same, defaultBranch: "next" })).toEqual({ defaultBranch: "next" });
  });

  it("goes back to the lockfile's command when the field is emptied", () => {
    const saved = { ...api, installCommand: "make deps" };
    expect(changeOf(saved, { ...same, installCommand: " " })).toEqual({ installCommand: null });
    expect(changeOf(saved, { ...same, installCommand: " make deps " })).toBeNull();
  });
});

describe("removalWords", () => {
  it("counts what goes and names where sessions work next", () => {
    expect(removalWords(api, [api, web])).toBe(
      "Mend deletes its copy of github.com/northwind/checkout-api. This also deletes its checkout in 2 worktrees, and 5 sessions with no other checkout, history included. From then on, sessions work in web. The repository on the Git host doesn't change. You can't undo this.",
    );
    const unused = { ...api, worktrees: 0, sessions: 0 };
    expect(removalWords(unused, [web, unused])).toBe(
      "Mend deletes its copy of github.com/northwind/checkout-api. From then on, sessions work in web. The repository on the Git host doesn't change. You can't undo this.",
    );
  });
});

const refused = (scope: string, forceWouldLift: boolean, blockers: ReadonlyArray<unknown>) =>
  new TRPCClientError("not removed", {
    result: {
      error: {
        data: { tag: "RemovalRefused", removal: { scope, blockers, forceWouldLift } },
      },
    },
  });
const unlanded = (worktreeName: string, owner: string) => ({
  _tag: "Unlanded",
  worktreeId: `wt-${worktreeName}`,
  worktreeName,
  owner: { userId: owner, name: owner === "ada" ? "Ada" : "Grace" },
  standing: { _tag: "never-landed", files: [{ path: "a.ts", additions: 2, deletions: 1 }] },
});

describe("repositoryRefusalOf", () => {
  it("names each change by worktree and whose it is, and counts what force drops", () => {
    const refusal = repositoryRefusalOf(
      refused("repository", true, [unlanded("fix-login", "ada"), unlanded("docs", "grace")]),
      "ada",
    );
    expect(refusal).toMatchObject({
      forceable: true,
      dropped: 2,
      blockers: [
        {
          worktree: "fix-login",
          line: "Your change hasn't been landed: 1 file, +2 −1 (a.ts).",
        },
        { worktree: "docs", line: expect.stringContaining("Grace's change") },
      ],
    });
  });

  it("says a running session once, without its own workspace, which ends with it", () => {
    const at = { worktreeId: "wt-live", worktreeName: "live" };
    const running = {
      _tag: "SessionLive",
      ...at,
      sessionId: "s-1",
      owner: null,
      role: "inhabitant",
      activity: "live",
    };
    const saving = (kind: string) => ({
      _tag: "Saving",
      ...at,
      holds: [{ sessionId: "s-1", kind, via: "own" }],
    });
    const lines = (kind: string) =>
      repositoryRefusalOf(refused("repository", false, [running, saving(kind)]), "ada")?.blockers
        .length;
    expect([lines("executor"), lines("not-saved")]).toEqual([1, 2]);
  });

  it("leaves any other failure to its own words", () => {
    expect(
      repositoryRefusalOf(refused("project", false, [unlanded("x", "ada")]), "ada"),
    ).toBeNull();
    expect(repositoryRefusalOf(new Error("offline"), "ada")).toBeNull();
  });
});
