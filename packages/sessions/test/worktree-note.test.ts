import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { oneCheckout } from "@mend/db/testing";
import { ProjectId, Sha, WorktreeId } from "@mend/domain";
import { ProjectRepository, Worktree } from "@mend/domain/workbench";
import { describe, expect, it } from "vitest";

import { worktreeNote, worktreeNoteExec } from "../src/worktree-note.ts";

const checkout = (name: string, branch: string, baseRef: string) => {
  const worktree = new Worktree({
    id: WorktreeId.make(`wt-${name}`),
    projectId: ProjectId.make("shop"),
    name: "checkout",
    directory: `wt-${name}`,
    branch,
    baseRef,
    baseSha: Sha.make("a".repeat(40)),
    handoff: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const [one] = oneCheckout(worktree).checkouts;
  if (one === undefined) throw new Error("no checkout");
  return { worktree, repository: new ProjectRepository({ ...one.repository, name }) };
};

const written = (root: string, body: string) => {
  // The note's own paths, inside a folder of this test's.
  const argv = worktreeNoteExec(body).map((word) => word.replaceAll("/workspace/repo", root));
  const result = spawnSync(argv[0] ?? "sh", argv.slice(1), { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
};

describe("the note in the folder around a worktree's repositories", () => {
  it("lists them, and keeps what someone adds around it when a repository joins", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-worktree-note-"));
    try {
      const api = checkout("api", "mend/checkout", "main");
      const first = written(root, worktreeNote("shop", [api]));
      expect(first).toContain("This folder holds the repository of shop. ");
      expect(first).toContain("`api/` · branch `mend/checkout` · from `main`");
      expect(fs.readlinkSync(path.join(root, "CLAUDE.md"))).toBe("AGENTS.md");

      fs.appendFileSync(path.join(root, "AGENTS.md"), "\nDeploy the API first.\n");
      const web = checkout("web", "mend/checkout", "trunk");
      const second = written(root, worktreeNote("shop", [api, web]));
      expect(second).toContain("`web/` · branch `mend/checkout` · from `trunk`");
      expect(second).toContain("This folder holds the 2 repositories of shop, side by side. ");
      expect(second).toContain("Deploy the API first.");
      expect(second.match(/^# shop$/gm)).toHaveLength(1);
    } finally {
      fs.readdirSync(root);
      fs.rmSync(root, { recursive: true });
    }
  });

  it("leaves a CLAUDE.md that is there", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-worktree-note-"));
    try {
      fs.writeFileSync(path.join(root, "CLAUDE.md"), "mine\n");
      written(root, "note\n");
      expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("mine\n");
    } finally {
      fs.readdirSync(root);
      fs.rmSync(root, { recursive: true });
    }
  });
});
