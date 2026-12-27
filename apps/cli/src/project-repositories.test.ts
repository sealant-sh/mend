import { describe, expect, it } from "vitest";

import {
  parseProjectRepoArgs,
  projectRepoJson,
  type ProjectRepoArgs,
  ProjectRepoRefused,
  runProjectRepo,
} from "./project-repositories.ts";
import { MendRequestError } from "./server-request.ts";

const at = "2026-12-27T09:00:00.000Z";
const entry = (id: string, name: string, position: number) => ({
  id,
  projectId: "p-checkout",
  name,
  originUrl: `git@github.com:acme/${name}.git`,
  defaultBranch: "main",
  adoptedSha: null,
  gitAuthMode: "mend-key",
  installCommand: null,
  detectedInstallCommand: "pnpm install",
  position,
  worktrees: position === 0 ? 2 : 0,
  sessions: position === 0 ? 3 : 0,
  createdAt: at,
  updatedAt: at,
});
const unlanded = {
  _tag: "Unlanded",
  worktreeId: "wt-1",
  worktreeName: "fix-login",
  owner: null,
  standing: { _tag: "never-landed", files: [{ path: "a.ts", additions: 2, deletions: 1 }] },
};

const project = async (explicit: string | null) =>
  explicit === "checkout-admin"
    ? { id: "p-admin", name: "checkout-admin" }
    : { id: "p-checkout", name: "checkout" };

/** A server with the projects checkout (api, web) and admin (admin), keeping what it was asked. */
const server = (remove: () => unknown = () => null) => {
  const calls: Array<{ readonly call: string; readonly body?: unknown }> = [];
  const api = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    calls.push({ call: `${method} ${route}`, ...(body === undefined ? {} : { body }) });
    const answer =
      method === "DELETE"
        ? remove()
        : method === "POST"
          ? entry("r-admin", "admin", 2)
          : route.includes("p-admin")
            ? [entry("p-admin", "admin", 0)]
            : [entry("p-checkout", "api", 0), entry("r-web", "web", 1)];
    return JSON.parse(JSON.stringify(answer));
  };
  return { calls, deps: { api, project } };
};
const parsed = (...words: ReadonlyArray<string>): ProjectRepoArgs => {
  const result = parseProjectRepoArgs(["repo", ...words]);
  if ("error" in result) throw new Error(result.error);
  return result.args;
};

describe("mend project repo", () => {
  it("sends a Git URL with the name and Git access it was given", async () => {
    const { calls, deps } = server();
    await runProjectRepo(
      deps,
      parsed("add", "git@github.com:acme/admin.git", "--name", "admin", "--auth", "bridge"),
    );
    expect(calls[0]).toEqual({
      call: "POST /projects/p-checkout/repositories",
      body: {
        source: { from: "url", url: "git@github.com:acme/admin.git", gitAuthMode: "bridge" },
        name: "admin",
      },
    });
  });

  it("copies the named repository of another project", async () => {
    const { calls, deps } = server();
    await runProjectRepo(
      deps,
      parsed("add", "--from-project", "checkout-admin", "--repository", "admin"),
    );
    expect(calls.find(({ call }) => call.startsWith("POST"))?.body).toEqual({
      source: { from: "project", projectId: "p-admin", repositoryId: "p-admin" },
    });
  });

  it("removes by name, forces only when asked, and names each change it dropped", async () => {
    const { calls, deps } = server(() => ({
      removed: true,
      name: "api",
      worktrees: 1,
      dropped: [unlanded],
      leftover: null,
      resourceStatusLines: [],
    }));
    const { lines } = await runProjectRepo(deps, parsed("remove", "api", "--force"));
    expect(calls.at(-1)?.call).toBe(
      "DELETE /projects/p-checkout/repositories/p-checkout?force=true",
    );
    expect(lines).toEqual([
      "dropped · fix-login · 1 file · +2 −1 · a.ts +2 −1",
      "removed · api · 1 worktree and its sessions went with it",
    ]);
  });

  it("says how to force a refusal only when force lifts it", async () => {
    const refusing = (forceWouldLift: boolean) =>
      server(() => {
        throw new MendRequestError("http", "not removed · fix-login holds a change", 409, {
          call: "DELETE",
          tag: "RemovalRefused",
          body: { _tag: "RemovalRefused", blockers: [unlanded], forceWouldLift },
        });
      }).deps;
    await expect(runProjectRepo(refusing(true), parsed("remove", "api"))).rejects.toThrow(
      "mend project repo remove api --force",
    );
    const kept = await runProjectRepo(refusing(false), parsed("remove", "api")).catch(String);
    expect(kept).not.toContain("--force");
  });

  it("names the repositories a project has when asked to remove another", async () => {
    const { calls, deps } = server();
    await expect(runProjectRepo(deps, parsed("remove", "nope"))).rejects.toThrow(
      ProjectRepoRefused,
    );
    expect(calls.map(({ call }) => call)).toEqual(["GET /projects/p-checkout/repositories"]);
    expect(await projectRepoJson(deps, ["repo", "remove", "nope"])).toMatchObject({
      status: "failed",
      error: { code: "repository_refused" },
    });
  });

  it.each([
    [["add"]],
    [["add", "git@github.com:a/b.git", "--from-project", "x"]],
    [["add", "/srv/repos/web"]],
    [["add", "--from-project", "x", "--auth", "bridge"]],
    [["add", "git@github.com:a/b.git", "--repository", "web"]],
    [["add", "git@github.com:a/b.git", "--auth", "ambient"]],
    [["remove"]],
    [["remove", "api", "web"]],
    [["list", "--force"]],
    [["move"]],
  ])("refuses %j before asking the server", (words) => {
    expect(parseProjectRepoArgs(["repo", ...words])).toHaveProperty("error");
  });
});
