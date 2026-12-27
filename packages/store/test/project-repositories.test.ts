import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { ProjectId, ProjectRepositoryId } from "@mend/domain";
import { repositoryDirectoryOf, StoreServicesLayer } from "@mend/store";
import { testStore, type StoreShape } from "@mend/store/test-store";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { StoreConfig } from "../src/store.ts";

const API = ProjectId.make("proj-api");
const ADMIN = ProjectId.make("proj-admin");
const ADDED = ProjectRepositoryId.make("repo-admin");
const ORIGIN = "https://git.invalid/acme/admin.git";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.promise(async () =>
    (await promisify(execFile)("git", [...args], { cwd, encoding: "utf8" })).stdout.trim(),
  );
const refsOf = (repository: string) =>
  git(repository, "for-each-ref", "--format=%(refname) %(objectname)");
const inodesUnder = (directory: string) =>
  fs
    .readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((entry) => fs.statSync(path.join(directory, entry)))
    .filter((stat) => stat.isFile())
    .map((stat) => stat.ino);

/** Two projects' first repositories in a store of their own; ADMIN has work from a session. */
const withProjects = async (
  run: (world: {
    readonly store: StoreShape;
    readonly root: string;
    readonly api: string;
    readonly admin: string;
  }) => Effect.Effect<void, unknown>,
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-project-repositories-"));
  const first = {
    readme: "# admin\n",
    author: { name: "Anna Example", email: "anna@example.com" },
    at: new Date("2026-12-27T12:00:00Z"),
  };
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* testStore;
        const api = (yield* store.createRepository(API, first)).storePath;
        const admin = (yield* store.createRepository(ADMIN, first)).storePath;
        yield* git(admin, "update-ref", "refs/remotes/origin/main", "main");
        yield* git(admin, "update-ref", "refs/remotes/origin/release", "main");
        yield* git(admin, "update-ref", "refs/heads/mend/fix-login", "main");
        yield* git(admin, "tag", "v1", "main");
        yield* run({ store, root, api, admin });
      }).pipe(Effect.provide(StoreServicesLayer.pipe(Layer.provide(StoreConfig.layerFor(root))))),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

describe("a repository added to a project", () => {
  it("is copied from another project's store with its history and no session branches, sharing no file", async () =>
    withProjects(({ store, admin }) =>
      Effect.gen(function* () {
        const before = yield* refsOf(admin);
        // The origin cannot be reached: a copy that asked it anything would fail.
        const copied = yield* store.copyRepository(repositoryDirectoryOf(API, ADDED), {
          storePath: admin,
          originUrl: ORIGIN,
        });
        const head = yield* git(admin, "rev-parse", "main");
        expect(copied).toMatchObject({ defaultBranch: "main", headSha: head });
        expect((yield* refsOf(copied.storePath)).split("\n")).toEqual([
          `refs/heads/main ${head}`,
          `refs/remotes/origin/main ${head}`,
          `refs/remotes/origin/release ${head}`,
          `refs/tags/v1 ${head}`,
        ]);
        expect(yield* git(copied.storePath, "show", "main:README.md")).toBe("# admin");
        expect(yield* git(copied.storePath, "remote", "get-url", "origin")).toBe(ORIGIN);
        expect(yield* refsOf(admin)).toBe(before);
        const theirs = new Set(inodesUnder(admin));
        expect(inodesUnder(copied.storePath).filter((inode) => theirs.has(inode))).toEqual([]);
      }),
    ));

  it("leaves nothing in the store when the copy fails", async () =>
    withProjects(({ store, root }) =>
      Effect.gen(function* () {
        const directory = repositoryDirectoryOf(API, ADDED);
        yield* Effect.flip(
          store.copyRepository(directory, {
            storePath: path.join(root, "nowhere", "repo.git"),
            originUrl: null,
          }),
        );
        expect(fs.existsSync(path.join(root, directory))).toBe(false);
      }),
    ));

  it("starts from a branch only origin had once that is the default, and refuses one it lacks", async () =>
    withProjects(({ store, admin }) =>
      Effect.gen(function* () {
        yield* store.setDefaultBranch(admin, "release");
        const branches = yield* store.listBranches(admin);
        expect(branches.filter((branch) => branch.isDefault).map(({ name }) => name)).toEqual([
          "release",
        ]);
        expect(yield* git(admin, "rev-parse", "release")).toBe(
          yield* git(admin, "rev-parse", "main"),
        );
        for (const missing of ["nope", "--help", "a..b"])
          yield* Effect.flip(store.setDefaultBranch(admin, missing));
        expect(yield* git(admin, "symbolic-ref", "--short", "HEAD")).toBe("release");
      }),
    ));

  it("stays when the project's first repository is removed, and the project's directory goes last", async () =>
    withProjects(({ store, root, api, admin }) =>
      Effect.gen(function* () {
        const added = yield* store.copyRepository(repositoryDirectoryOf(API, ADDED), {
          storePath: admin,
          originUrl: null,
        });
        fs.mkdirSync(path.join(path.dirname(api), "worktrees", "work"), { recursive: true });
        // The first repository's directory holds the added one, which is counted once.
        expect(yield* store.projectDiskUsage([api, added.storePath])).toBe(
          yield* store.projectDiskUsage([api]),
        );

        expect(yield* store.removeRepository(api)).toEqual({ leftover: null });
        expect(fs.readdirSync(path.join(root, API))).toEqual(["repositories"]);
        expect(yield* git(added.storePath, "show", "main:README.md")).toBe("# admin");

        expect(yield* store.removeRepository(added.storePath)).toEqual({ leftover: null });
        expect(fs.existsSync(path.dirname(added.storePath))).toBe(false);
        expect(yield* store.removeProjectDirectory(API)).toEqual({ leftover: null });
        expect(fs.readdirSync(root)).toEqual([ADMIN]);
      }),
    ));
});
