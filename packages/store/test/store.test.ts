import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { SessionId } from "@mend/domain";
import {
  RepositoryCloneUrl,
  type RepositoryCloneUrl as RepositoryCloneUrlValue,
} from "@mend/domain/workbench";
import { StoreServicesLayer, type StoreServices } from "@mend/store";
import { testStore } from "@mend/store/test-store";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Result } from "effect";

import { remoteCredentialFindings } from "../src/remote-credentials.ts";
import {
  GRAFTED_REPOSITORY_REASON,
  SHALLOW_REPOSITORY_REASON,
  StoreConfig,
  unsupportedRepositoryReason,
} from "../src/store.ts";
import { NO_CREDENTIAL_GIT_ENV, serveGitOverHttp } from "./git-http-fixture.ts";

const sessionId = SessionId.make("01TEST");
/** Worktree identity as the engine derives it for unnamed worktrees. */
const wtIdentity = (id: string) => ({ directory: `wt-${id}`, branch: `mend/wt/${id}` });

/** True when the mode carries the shared-group contract: setgid + group rwx. */
const setgidGroupWrite = (target: string) => {
  const mode = fs.statSync(target).mode & 0o7777;
  return (mode & 0o2070) === 0o2070;
};

/** A throwaway origin repo with one commit — what a user would adopt. */
const makeOrigin = (dir: string) => {
  const run = (...args: ReadonlyArray<string>) =>
    execFileSync("git", [...args], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "origin",
        GIT_AUTHOR_EMAIL: "origin@localhost",
        GIT_COMMITTER_NAME: "origin",
        GIT_COMMITTER_EMAIL: "origin@localhost",
      },
    });
  fs.mkdirSync(dir, { recursive: true });
  run("init", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const answer = 41\n");
  run("add", "-A");
  run("commit", "-m", "initial");
};

/**
 * The git:// server, run in its own process because tests clone from it synchronously. It listens
 * on a port the kernel picks, serves each connection with `git daemon --inetd` on that socket, and
 * prints the port only once it is listening.
 */
const gitServerSource = `
const net = require("node:net");
const { spawn } = require("node:child_process");
const root = process.argv[1];
const server = net.createServer({ pauseOnConnect: true }, (socket) => {
  const child = spawn("git", ["daemon", "--inetd", "--export-all", "--base-path=" + root, root], {
    stdio: [socket, socket, "ignore"],
  });
  child.once("exit", () => socket.destroy());
});
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));
`;

/**
 * Serves `root` over git:// and resolves once the server is listening. Nothing reserves a port
 * ahead of time or polls for a daemon to bind one (SLNT-990).
 */
const serveGit = async (root: string) => {
  const server = spawn(process.execPath, ["-e", gitServerSource, root], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(server, "exit");
  const [line]: ReadonlyArray<unknown> = await Promise.race([
    once(server.stdout, "data"),
    exited.then(([code]) => {
      throw new Error(`Git test server exited with ${code} before it listened.`);
    }),
  ]);
  return {
    port: Number(String(line).trim()),
    close: async () => {
      if (server.exitCode === null && server.signalCode === null) {
        server.kill();
        await exited;
      }
    },
  };
};

const withStore = async <A, E>(
  work: (
    tmp: string,
    origin: string,
    source: RepositoryCloneUrlValue,
  ) => Effect.Effect<A, E, StoreServices>,
): Promise<A> => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mend-store-test-"));
  const origin = path.join(tmp, "origin");
  makeOrigin(origin);
  const daemon = await serveGit(tmp);
  try {
    const source = RepositoryCloneUrl.make(`git://127.0.0.1:${daemon.port}/origin`);
    const storeLayer = StoreServicesLayer.pipe(
      Layer.provide(StoreConfig.layerFor(path.join(tmp, "store"))),
    );
    return await Effect.runPromise(
      work(tmp, origin, source).pipe(Effect.provide(storeLayer), Effect.orDie),
    );
  } finally {
    await daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

describe("Store", () => {
  it("starts Local on an adopted store's actual default branch and preserves edits on retry", async () => {
    await withStore((_tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("local", source, { GIT_TERMINAL_PROMPT: "0" });
        const bare = execFileSync("git", ["rev-parse", "--is-bare-repository"], {
          cwd: adopted.storePath,
          encoding: "utf8",
        }).trim();
        expect(bare).toBe("true");
        const local = yield* store.createLocalWorktree(adopted.storePath, "local", "main");
        expect(local.branch).toBe("main");
        expect(local.baseSha).toBe(adopted.headSha);
        expect(
          execFileSync("git", ["branch", "--show-current"], {
            cwd: local.path,
            encoding: "utf8",
          }).trim(),
        ).toBe("main");
        fs.writeFileSync(path.join(local.path, "app.ts"), "edited locally\n");
        fs.writeFileSync(path.join(local.path, "new.txt"), "keep me\n");
        const retry = yield* store.createLocalWorktree(adopted.storePath, "local", "main");
        expect(retry.path).toBe(local.path);
        expect(fs.readFileSync(path.join(local.path, "app.ts"), "utf8")).toBe("edited locally\n");
        expect(fs.readFileSync(path.join(local.path, "new.txt"), "utf8")).toBe("keep me\n");
      }),
    );
  });

  it("refuses Local when another checkout holds the default branch, leaving that checkout intact", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("occupied", source, { GIT_TERMINAL_PROMPT: "0" });
        const held = path.join(tmp, "held");
        execFileSync("git", ["worktree", "add", held, "main"], { cwd: adopted.storePath });
        fs.writeFileSync(path.join(held, "app.ts"), "unsaved work\n");
        const result = yield* store
          .createLocalWorktree(adopted.storePath, "local", "main")
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.stderr).toContain(held);
          expect(result.failure.stderr).toContain("already checked out");
        }
        expect(fs.readFileSync(path.join(held, "app.ts"), "utf8")).toBe("unsaved work\n");
        expect(
          execFileSync("git", ["branch", "--show-current"], { cwd: held, encoding: "utf8" }).trim(),
        ).toBe("main");
      }),
    );
  });

  it("lists a tree's root entries, a directory with a trailing slash, under a cap", async () => {
    await withStore((tmp) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const repo = path.join(tmp, "nested");
        makeOrigin(repo);
        fs.mkdirSync(path.join(repo, "src", "lib"), { recursive: true });
        fs.writeFileSync(path.join(repo, "src", "lib", "retry.ts"), "export {}\n");
        execFileSync("git", ["add", "-A"], { cwd: repo });
        execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-m", "src"],
          { cwd: repo },
        );

        expect(yield* store.listTopLevel(repo, "main", 10)).toEqual({
          files: ["README.md", "app.ts", "src/"],
          truncated: false,
        });
        expect(yield* store.listTopLevel(repo, "main", 2)).toEqual({
          files: ["README.md", "app.ts"],
          truncated: true,
        });
      }),
    );
  });

  it("terminates clone options for actual network adoption and reference clones", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const trace = path.join(tmp, "clone.trace");
        const env = { GIT_TERMINAL_PROMPT: "0", GIT_TRACE: trace };
        const heard: Array<string> = [];
        const adopted = yield* store.adopt("args", source, env, (progress) =>
          heard.push(progress._tag === "Cloning" ? (progress.git?.step ?? "Cloning") : "Checking"),
        );
        // The clone first, with git's own steps as it reports them, then the checks.
        expect(heard[0]).toBe("Cloning");
        expect(heard).toContain("Receiving objects");
        expect(heard.at(-1)).toBe("Checking");
        const reference = yield* store.cloneReference("_references/args", source, "main", env);
        expect(reference.headSha).toBe(adopted.headSha);
        expect(fs.readFileSync(path.join(reference.path, "README.md"), "utf8")).toBe("# fixture\n");
        const commands = fs.readFileSync(trace, "utf8");
        expect(commands).toContain(`clone --bare --progress -- ${source} ${adopted.storePath}`);
        expect(commands).toContain(`clone --depth 1 --branch main -- ${source} ${reference.path}`);
      }),
    );
  });

  it("refuses to adopt a SHA-256 repository, and leaves nothing behind", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        // A SHA-256 origin, served beside the fixture's.
        const sha256 = path.join(tmp, "sha256");
        fs.mkdirSync(sha256);
        execFileSync("git", ["init", "-q", "-b", "main", "--object-format=sha256"], {
          cwd: sha256,
        });
        fs.writeFileSync(path.join(sha256, "README.md"), "# sha256\n");
        execFileSync("git", ["add", "-A"], { cwd: sha256 });
        execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "one"],
          { cwd: sha256 },
        );
        const refusedSha256 = yield* store
          .adopt("sha256", RepositoryCloneUrl.make(source.replace(/origin$/, "sha256")), {
            GIT_TERMINAL_PROMPT: "0",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(refusedSha256)).toBe(true);
        if (Result.isFailure(refusedSha256)) {
          expect(refusedSha256.failure.cause.stderr).toBe(
            "Mend doesn't support SHA-256 repositories yet.",
          );
        }
        expect(fs.existsSync(path.join(tmp, "store/sha256"))).toBe(false);
        // A SHA-1 origin adopts as before.
        const adopted = yield* store.adopt("files", source, { GIT_TERMINAL_PROMPT: "0" });
        expect(adopted.defaultBranch).toBe("main");
      }),
    );
  });

  // Verify proof run 9 (2026-10-10): a project adopted from a shallow repository never saved a
  // Stop — the base pack stops at the shallow boundary, and the capture's closure walk reads the
  // boundary's parents. A full clone of a shallow source is shallow too, so adoption refuses it.
  it("refuses to adopt a shallow repository, and leaves nothing behind", async () => {
    await withStore((tmp, origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const commit = (message: string) => {
          fs.appendFileSync(path.join(origin, "app.ts"), `// ${message}\n`);
          execFileSync("git", ["add", "-A"], { cwd: origin });
          execFileSync(
            "git",
            ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", message],
            { cwd: origin },
          );
        };
        commit("two");
        commit("three");
        // A shallow repository served beside the origin (a `--depth` mirror, a CI checkout).
        execFileSync("git", [
          "clone",
          "-q",
          "--bare",
          "--depth",
          "1",
          `file://${origin}`,
          path.join(tmp, "shallow"),
        ]);
        const refused = yield* store
          .adopt("shallow", RepositoryCloneUrl.make(source.replace(/origin$/, "shallow")), {
            GIT_TERMINAL_PROMPT: "0",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(refused)).toBe(true);
        if (Result.isFailure(refused)) {
          expect(refused.failure.cause.stderr).toBe(SHALLOW_REPOSITORY_REASON);
        }
        expect(fs.existsSync(path.join(tmp, "store/shallow"))).toBe(false);

        // A shallow local checkout adopts through its origin (the CLI sends `git remote get-url
        // origin`; local paths are refused): the store is the origin's full history.
        const checkout = path.join(tmp, "checkout");
        execFileSync("git", ["clone", "-q", "--depth", "1", source, checkout]);
        expect(
          execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: checkout })
            .toString()
            .trim(),
        ).toBe("true");
        const originOfCheckout = execFileSync("git", ["remote", "get-url", "origin"], {
          cwd: checkout,
        })
          .toString()
          .trim();
        const adopted = yield* store.adopt("checkout", RepositoryCloneUrl.make(originOfCheckout), {
          GIT_TERMINAL_PROMPT: "0",
        });
        expect(
          execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: adopted.storePath })
            .toString()
            .trim(),
        ).toBe("false");
        expect(
          execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: adopted.storePath })
            .toString()
            .trim(),
        ).toBe("3");
      }),
    );
  });

  // Astra review of mend#654: `info/grafts` cuts the base pack as a shallow boundary does, while
  // git calls the repository complete. A clone never copies grafts, so only a store edited on the
  // host has them; a session start refuses it. Replace refs do not cut the pack (`pack-objects`
  // ignores them) and are not refused.
  it("refuses a repository whose grafts cut its history, and not one with only replace refs", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("grafted", source, { GIT_TERMINAL_PROMPT: "0" });
        const repo = adopted.storePath;
        const head = adopted.headSha;
        const second = execFileSync(
          "git",
          [
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@localhost",
            "commit-tree",
            `${head}^{tree}`,
            "-p",
            head,
            "-m",
            "second",
          ],
          { cwd: repo },
        )
          .toString()
          .trim();
        execFileSync("git", ["update-ref", "refs/heads/main", second], { cwd: repo });
        expect(yield* unsupportedRepositoryReason(repo)).toBeNull();
        const grafts = path.join(repo, "info", "grafts");
        // Only comments: no commit is grafted.
        fs.writeFileSync(grafts, "# no grafts\n\n");
        expect(yield* unsupportedRepositoryReason(repo)).toBeNull();
        fs.writeFileSync(grafts, `${second}\n`);
        expect(
          execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: repo })
            .toString()
            .trim(),
        ).toBe("false");
        expect(yield* unsupportedRepositoryReason(repo)).toBe(GRAFTED_REPOSITORY_REASON);
        fs.rmSync(grafts);
        execFileSync("git", ["replace", "--graft", second], { cwd: repo });
        expect(yield* unsupportedRepositoryReason(repo)).toBeNull();
      }),
    );
  });

  it("reports actual Git clone transport failures with positional sources", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const missing = RepositoryCloneUrl.make(`${source}-missing`);
        const adopted = yield* store
          .adopt("missing", missing, { GIT_TERMINAL_PROMPT: "0" })
          .pipe(Effect.result);
        expect(Result.isFailure(adopted)).toBe(true);
        if (Result.isFailure(adopted)) {
          expect(adopted.failure._tag).toBe("AdoptError");
          expect(adopted.failure.cause.args).toEqual([
            "clone",
            "--bare",
            "--progress",
            "--",
            missing,
            path.join(tmp, "store/missing/repo.git"),
          ]);
          expect(adopted.failure.cause.exitCode).toBe(128);
          expect(adopted.failure.cause.stderr).toContain(
            "access denied or repository not exported",
          );
        }
        expect(fs.existsSync(path.join(tmp, "store/missing/repo.git"))).toBe(false);

        const reference = yield* store
          .cloneReference("_references/missing", missing, null, {})
          .pipe(Effect.result);
        expect(Result.isFailure(reference)).toBe(true);
        if (Result.isFailure(reference)) {
          expect(reference.failure._tag).toBe("ReferenceCloneError");
          expect(reference.failure.cause.args).toEqual([
            "clone",
            "--depth",
            "1",
            "--",
            missing,
            path.join(tmp, "store/_references/missing"),
          ]);
          expect(reference.failure.cause.exitCode).toBe(128);
          expect(reference.failure.cause.stderr).toContain(
            "access denied or repository not exported",
          );
        }
      }),
    );
  });

  it("keeps a credential out of a failed git run's error: args, stderr and the source", async () => {
    await withStore(() =>
      Effect.gen(function* () {
        const store = yield* testStore;
        // Port 1 refuses: the clone fails before any credential could be offered.
        const reference = yield* store
          .cloneReference(
            "_references/token",
            "https://oauth2:TOKEN-SECRET@127.0.0.1:1/org/repo.git",
            null,
            { GIT_TERMINAL_PROMPT: "0" },
          )
          .pipe(Effect.result);
        expect(Result.isFailure(reference)).toBe(true);
        if (Result.isFailure(reference)) {
          expect(JSON.stringify(reference.failure)).not.toContain("TOKEN-SECRET");
          expect(reference.failure.source).toBe("https://127.0.0.1:1/org/repo.git");
          expect(reference.failure.cause.args).toContain("https://127.0.0.1:1/org/repo.git");
        }
      }),
    );
  });

  // What a server before 0.36, or a person, may have left in a store's config.
  const gatedConfigCases = [
    {
      name: "an origin push URL with a login",
      what: "remote.origin.pushurl",
      key: "remote.origin.pushurl",
      value: "https://user:TOKEN-SECRET@example.invalid/o/r.git",
      unset: ["--unset-all", "remote.origin.pushurl"],
    },
    {
      name: "a mirror URL with a quoted password",
      what: "remote.mirror.url",
      key: "remote.mirror.url",
      value: "http://user:se'TOKEN-SECRET@example.invalid/o/r.git",
      unset: ["--remove-section", "remote.mirror"],
    },
    {
      // A value with a newline in it is one value (review 2 of mend#640, N2).
      name: "a multiline push URL",
      what: "remote.multi.pushurl",
      key: "remote.multi.pushurl",
      value: "https://user:LINE\nTOKEN-SECRET@example.invalid/o/r.git",
      unset: ["--remove-section", "remote.multi"],
    },
    {
      // Named with its base redacted: Mend never prints the address that holds the login.
      name: "a URL rewrite with a token",
      what: "a url rewrite (insteadOf)",
      key: "url.https://ghp_TOKEN-SECRET@example.invalid/.insteadOf",
      value: "https://example.invalid/",
      unset: ["--remove-section", "url.https://ghp_TOKEN-SECRET@example.invalid/"],
    },
    {
      // Any include, clean or not, conditional or not: Mend never writes one (R3-2).
      name: "an include",
      what: "include.path",
      key: "include.path",
      value: (included: string) => included,
      unset: ["--unset-all", "include.path"],
    },
    {
      name: "a conditional include",
      what: "an includeIf condition",
      key: "includeIf.onbranch:mend/**.path",
      value: (included: string) => included,
      unset: ["--remove-section", "includeIf.onbranch:mend/**"],
    },
    {
      // A condition can hold a URL with a password: named by its kind, never its text (R5-2).
      name: "a conditional include with a password",
      what: "an includeIf condition",
      key: 'includeIf.hasconfig:remote.*.url:https://u:p"SECRET-TAIL@github.com/review/*.path',
      value: (included: string) => included,
      unset: [
        "--remove-section",
        'includeIf.hasconfig:remote.*.url:https://u:p"SECRET-TAIL@github.com/review/*',
      ],
    },
    {
      // A remote whose name is a URL: its kind, and an edit, not its name.
      name: "a remote named with a credential URL",
      what: "a remote's url",
      key: "remote.https://u:TOKEN-SECRET@example.invalid/x.url",
      value: "https://user:TOKEN-SECRET@example.invalid/o/r.git",
      unset: ["--remove-section", "remote.https://u:TOKEN-SECRET@example.invalid/x"],
    },
    {
      // A name git would read as an option gets an edit, never `remote set-url -odd`.
      name: "a remote named like an option",
      what: "a remote's pushurl",
      key: "remote.-odd.pushurl",
      value: "https://user:TOKEN-SECRET@example.invalid/o/r.git",
      unset: ["--remove-section", "remote.-odd"],
    },
  ];

  it.each(gatedConfigCases)(
    "refuses every gated op for $name, redacts the finding and changes no config",
    async ({ what, key, value, unset }) => {
      await withStore((tmp, _origin, source) =>
        Effect.gen(function* () {
          const store = yield* testStore;
          const adopted = yield* store.adopt("refused", source, {});
          const configFile = path.join(adopted.storePath, "config");
          const config = (...args: ReadonlyArray<string>) =>
            execFileSync("git", ["config", ...args], { cwd: adopted.storePath, encoding: "utf8" });
          const included = path.join(tmp, "included.gitconfig");
          fs.writeFileSync(included, "[core]\n");
          config(key, typeof value === "string" ? value : value(included));
          const before = fs.readFileSync(configFile, "utf8");
          const findings = yield* remoteCredentialFindings(adopted.storePath);
          expect(findings.map((finding) => finding.what)).toEqual([what]);
          const refusals = [
            yield* store.refreshFromOrigin(adopted.storePath, {}).pipe(Effect.flip),
            yield* store
              .createWorktree(adopted.storePath, wtIdentity("refused"), null, null)
              .pipe(Effect.flip),
          ];
          // What a person reads: the kind of thing found and who fixes it; no path, no command.
          for (const refusal of refusals) {
            expect(refusal.stderr).toContain(what);
            expect(refusal.stderr).toContain("mend keys");
            expect(refusal.stderr).toContain("the server log names the exact command");
            expect(refusal.stderr).not.toContain(configFile);
            expect(refusal.stderr).not.toContain("git --git-dir=");
            expect(JSON.stringify(refusal)).not.toContain("TOKEN-SECRET");
            expect(JSON.stringify(refusal)).not.toContain("SECRET-TAIL");
          }
          expect(JSON.stringify(findings)).not.toContain("TOKEN-SECRET");
          expect(JSON.stringify(findings)).not.toContain("SECRET-TAIL");
          // The server log has the file and the command, for the operator.
          expect(
            findings.every((finding) => finding.file === configFile || finding.file === included),
          ).toBe(true);
          expect(findings.every((finding) => finding.fix.startsWith("git --git-dir="))).toBe(true);
          // Read only: the config is exactly as it was.
          expect(fs.readFileSync(configFile, "utf8")).toBe(before);
          config(...unset);
          expect(yield* remoteCredentialFindings(adopted.storePath)).toEqual([]);
          yield* store.refreshFromOrigin(adopted.storePath, {});
        }),
      );
    },
  );

  it("runs gated operations with a clean SSH remote URL", async () => {
    await withStore((_tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("clean-ssh", source, {});
        execFileSync("git", ["config", "remote.ssh.url", "ssh://git@example.invalid/o/r.git"], {
          cwd: adopted.storePath,
        });
        expect(yield* remoteCredentialFindings(adopted.storePath)).toEqual([]);
        yield* store.refreshFromOrigin(adopted.storePath, {});
        yield* store.createWorktree(adopted.storePath, wtIdentity("clean-ssh"), null, null);
      }),
    );
  });

  it("names the command an operator can run, and the gate opens once it ran", async () => {
    await withStore((_tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("fixable", source, {});
        const config = (...args: ReadonlyArray<string>) =>
          execFileSync("git", ["config", ...args], { cwd: adopted.storePath, encoding: "utf8" });
        // The origin as an older server cloned it, with a login in it, and a push URL too.
        config("remote.origin.url", source.replace("git://", "git://user:TOKEN-SECRET@"));
        config("remote.origin.pushurl", "https://oauth2:TOKEN-SECRET@example.invalid/o/r.git");
        const findings = yield* remoteCredentialFindings(adopted.storePath);
        expect(findings.map((finding) => finding.fix)).toEqual([
          `git --git-dir=${adopted.storePath} remote set-url origin ${source}`,
          `git --git-dir=${adopted.storePath} remote set-url --push origin https://example.invalid/o/r.git`,
        ]);
        for (const finding of findings) execFileSync("sh", ["-c", finding.fix]);
        expect(yield* remoteCredentialFindings(adopted.storePath)).toEqual([]);
        yield* store.refreshFromOrigin(adopted.storePath, {});
      }),
    );
  });

  it("never consumes a reference source as a clone option", async () => {
    await withStore((tmp) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        // Reference sources also allow local paths. This option-shaped value must
        // be a positional source; disabling transports keeps the test offline.
        const source = "--upload-pack=foo@host:repo";
        const result = yield* store
          .cloneReference("_references/option", source, null, {
            GIT_ALLOW_PROTOCOL: "",
            GIT_TERMINAL_PROMPT: "0",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.cause.args).toEqual([
            "clone",
            "--depth",
            "1",
            "--",
            source,
            path.join(tmp, "store/_references/option"),
          ]);
          expect(result.failure.cause.stderr).toContain("transport 'ssh' not allowed");
          expect(result.failure.cause.stderr).not.toContain("usage: git clone");
        }
      }),
    );
  });

  // This journey exercises adoption, four checkpoints and review queries over real Git.
  // Its integration budget covers the complete sequence of process launches.
  it("adopts, worktrees, checkpoints, and slices", async () => {
    await withStore((tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;

        // Adopt: bare clone in the store, default branch discovered.
        const adopted = yield* store.adopt("fixture", source, { GIT_TERMINAL_PROMPT: "0" });
        expect(adopted.defaultBranch).toBe("main");
        expect(fs.existsSync(adopted.storePath)).toBe(true);

        // Session worktree on its own branch from the default branch.
        const wt = yield* store.createWorktree(
          adopted.storePath,
          wtIdentity(sessionId),
          null,
          null,
        );
        expect(wt.branch).toBe(`mend/wt/${sessionId}`);
        expect(wt.baseSha).toBe(adopted.headSha);
        expect(wt.baseRef).toBe("main");
        expect(fs.existsSync(path.join(wt.path, "app.ts"))).toBe(true);

        // "Agent" edits a tracked file and adds an untracked one.
        fs.writeFileSync(path.join(wt.path, "app.ts"), "export const answer = 42\n");
        const cp1 = yield* store.checkpoint(wt.path, sessionId, 1, null);

        fs.writeFileSync(path.join(wt.path, "extra.ts"), "export const extra = true\n");
        const cp2 = yield* store.checkpoint(wt.path, sessionId, 2, cp1.sha);

        // Checkpoints never touch the visible branch, HEAD, or the files.
        const head = yield* store.headSha(wt.path);
        expect(head).toBe(adopted.headSha);
        expect(fs.readFileSync(path.join(wt.path, "app.ts"), "utf8")).toContain("42");

        // The slice cp1..cp2 contains only the untracked-then-snapshotted file.
        const slice = yield* store.diffRange(wt.path, cp1.sha, cp2.sha);
        expect(slice).toContain("extra.ts");
        expect(slice).not.toContain("answer");

        // Full change: worktree vs base sees the tracked edit AND the untracked file.
        const full = yield* store.diffWorktree(wt.path, wt.baseSha);
        expect(full).toContain("-export const answer = 41");
        expect(full).toContain("+export const answer = 42");
        expect(full).toContain("extra.ts");
        const liveFiles = yield* store.changedFiles(wt.path, wt.baseSha, null);
        expect(liveFiles.map((f) => f.path).toSorted()).toEqual(["app.ts", "extra.ts"]);

        // Per-file counts across base → cp2 (includes the untracked file via the snapshot).
        const files = yield* store.changedFiles(wt.path, wt.baseSha, cp2.sha);
        const paths = files.map((f) => f.path).toSorted();
        expect(paths).toEqual(["app.ts", "extra.ts"]);
        expect(yield* store.worktreeMatchesCommit(wt.path, cp2.sha)).toBe(true);

        fs.renameSync(path.join(wt.path, "extra.ts"), path.join(wt.path, "renamed.ts"));
        fs.writeFileSync(path.join(wt.path, "asset.bin"), Buffer.from([0, 1, 2, 3]));
        expect(yield* store.worktreeMatchesCommit(wt.path, cp2.sha)).toBe(false);
        const cp3 = yield* store.checkpoint(wt.path, sessionId, 3, cp2.sha);
        execFileSync("git", ["config", "diff.renames", "false"], { cwd: wt.path });
        const renamePatch = yield* store.diffRange(wt.path, cp2.sha, cp3.sha);
        expect(renamePatch).toContain("rename from extra.ts");
        expect(yield* store.worktreeMatchesCommit(wt.path, cp3.sha)).toBe(true);
        const facts = yield* store.diffFileFacts(wt.path, cp2.sha, cp3.sha);
        expect(facts).toEqual([
          {
            oldPath: null,
            newPath: "asset.bin",
            status: "added",
            additions: 0,
            deletions: 0,
            binary: true,
          },
          {
            oldPath: "extra.ts",
            newPath: "renamed.ts",
            status: "renamed",
            additions: 0,
            deletions: 0,
            binary: false,
          },
        ]);

        // Review rendering options stay paired: a whitespace-only edit disappears
        // from both the patch and its file facts when whitespace is ignored.
        fs.writeFileSync(path.join(wt.path, "app.ts"), "export  const answer = 42\n");
        const cp4 = yield* store.checkpoint(wt.path, sessionId, 4, cp3.sha);
        expect(yield* store.diffRange(wt.path, cp3.sha, cp4.sha)).toContain("app.ts");
        expect(yield* store.diffRange(wt.path, cp3.sha, cp4.sha, { ignoreWhitespace: true })).toBe(
          "",
        );
        expect(yield* store.diffFileFacts(wt.path, cp3.sha, cp4.sha)).toHaveLength(1);
        expect(
          yield* store.diffFileFacts(wt.path, cp3.sha, cp4.sha, { ignoreWhitespace: true }),
        ).toEqual([]);
        const noContext = yield* store.diffRange(wt.path, cp3.sha, cp4.sha, { contextLines: 0 });
        expect(noContext).toContain("@@ -1 +1 @@");

        // Worktree removal leaves the checkpoint refs intact in the bare repo.
        yield* store.removeWorktree(adopted.storePath, wt.name);
        const survivingDiff = yield* store.diffRange(adopted.storePath, cp1.sha, cp2.sha);
        expect(survivingDiff).toContain("extra.ts");
      }),
    );
  }, 30_000);

  it("keeps the store group-writable so a root-side git cannot lock uid 1000 out", async () => {
    await withStore((_tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("fixture", source, { GIT_TERMINAL_PROMPT: "0" });

        const shared = () =>
          execFileSync("git", ["config", "--get", "core.sharedRepository"], {
            cwd: adopted.storePath,
          })
            .toString()
            .trim();

        // Adoption applies the policy: config + setgid group-writable directories, so files a
        // root-side `git gc` creates stay writable by this uid through the shared group.
        expect(shared()).toBe("group");
        expect(setgidGroupWrite(path.join(adopted.storePath, "refs"))).toBe(true);
        expect(setgidGroupWrite(path.join(adopted.storePath, "refs", "heads"))).toBe(true);

        // A store from before the policy heals on the next worktree create.
        execFileSync("git", ["config", "--unset", "core.sharedRepository"], {
          cwd: adopted.storePath,
        });
        fs.chmodSync(path.join(adopted.storePath, "refs"), 0o755);
        const wt = yield* store.createWorktree(
          adopted.storePath,
          wtIdentity(sessionId),
          null,
          null,
        );
        expect(shared()).toBe("group");
        expect(setgidGroupWrite(path.join(adopted.storePath, "refs"))).toBe(true);
        // The worktree's own gitdir metadata (where checkpoints write) is covered too.
        expect(setgidGroupWrite(path.join(adopted.storePath, "worktrees", wt.name))).toBe(true);
      }),
    );
  });

  it("fetches an unknown base with no signer through ssh that refuses, never the process's agent", async () => {
    const saved = { PATH: process.env["PATH"], SSH_AUTH_SOCK: process.env["SSH_AUTH_SOCK"] };
    try {
      await withStore((tmp, _origin, source) =>
        Effect.gen(function* () {
          const store = yield* testStore;
          const adopted = yield* store.adopt("fixture", source, { GIT_TERMINAL_PROMPT: "0" });
          // The origin is ssh now, and this process has an agent: the operator's, not the person's.
          execFileSync("git", ["remote", "set-url", "origin", "git@github.com:acme/api.git"], {
            cwd: adopted.storePath,
          });
          const bin = path.join(tmp, "bin");
          fs.mkdirSync(bin);
          fs.writeFileSync(
            path.join(bin, "ssh"),
            `#!/bin/sh\nprintf '%s\\n' "$@" > "${tmp}/ssh-args"\nprintf '%s' "$SSH_AUTH_SOCK" > "${tmp}/ssh-sock"\nexit 255\n`,
            { mode: 0o755 },
          );
          process.env["PATH"] = `${bin}:${saved.PATH ?? ""}`;
          process.env["SSH_AUTH_SOCK"] = "/run/operator/agent.sock";
          // No signer resolved (null): the base is unknown, so the store fetches once anyway.
          const refused = yield* store
            .resolveBase(adopted.storePath, "never-pushed", null)
            .pipe(Effect.flip);
          expect(refused.args).toEqual(["fetch", "origin"]);
          expect(refused.stderr).not.toContain("origin was fetched");
          expect(fs.readFileSync(path.join(tmp, "ssh-sock"), "utf8")).toBe("");
          const args = fs.readFileSync(path.join(tmp, "ssh-args"), "utf8").split("\n");
          expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"]);
          expect(args).toContain("IdentityAgent=none");
          expect(args).toContain("IdentityFile=none");
        }),
      );
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("freshens bases from origin, lists branches, and refreshes", async () => {
    await withStore((_tmp, origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const runOrigin = (...args: ReadonlyArray<string>) =>
          execFileSync("git", [...args], {
            cwd: origin,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "origin",
              GIT_AUTHOR_EMAIL: "origin@localhost",
              GIT_COMMITTER_NAME: "origin",
              GIT_COMMITTER_EMAIL: "origin@localhost",
            },
          });

        const adopted = yield* store.adopt("fixture", source, { GIT_TERMINAL_PROMPT: "0" });

        // Origin moves on after adoption: main advances, a feature branch appears.
        fs.writeFileSync(path.join(origin, "app.ts"), "export const answer = 42\n");
        runOrigin("commit", "-am", "advance main");
        const newMainSha = String(runOrigin("rev-parse", "HEAD")).trim();
        runOrigin("checkout", "-b", "feature/x");
        fs.writeFileSync(path.join(origin, "feature.ts"), "export const x = 1\n");
        runOrigin("add", "-A");
        runOrigin("commit", "-m", "feature work");
        const featureSha = String(runOrigin("rev-parse", "HEAD")).trim();
        runOrigin("checkout", "main");

        // A worktree with remoteEnv freshens: it bases on origin's CURRENT main,
        // not the store's adoption-time head.
        const fresh = yield* store.createWorktree(adopted.storePath, wtIdentity(sessionId), null, {
          GIT_TERMINAL_PROMPT: "0",
        });
        expect(fresh.baseRef).toBe("main");
        expect(fresh.baseSha).toBe(newMainSha);
        expect(fresh.baseSha).not.toBe(adopted.headSha);

        // A never-fetched branch resolves too, by name, at origin's tip.
        const onFeature = yield* store.createWorktree(
          adopted.storePath,
          wtIdentity("01TEST2"),
          "feature/x",
          { GIT_TERMINAL_PROMPT: "0" },
        );
        expect(onFeature.baseRef).toBe("feature/x");
        expect(onFeature.baseSha).toBe(featureSha);

        // Null remoteEnv skips the fetch — offline still provisions, on what the store has.
        const offline = yield* store.createWorktree(
          adopted.storePath,
          wtIdentity("01TEST3"),
          null,
          null,
        );
        expect(offline.baseSha).toBe(newMainSha); // already fetched above

        // Refresh pulls every head; the listing reads current, session branches never appear.
        yield* store.refreshFromOrigin(adopted.storePath, { GIT_TERMINAL_PROMPT: "0" });
        const branches = yield* store.listBranches(adopted.storePath);
        const names = branches.map((b) => b.name);
        expect(names).toContain("main");
        expect(names).toContain("feature/x");
        expect(names.some((n) => n.startsWith("mend/session/") || n.startsWith("mend/wt/"))).toBe(
          false,
        );
        expect(branches.find((b) => b.name === "main")?.isDefault).toBe(true);
        expect(branches.find((b) => b.name === "main")?.sha).toBe(newMainSha);
        expect(branches.find((b) => b.name === "feature/x")?.sha).toBe(featureSha);
      }),
    );
  });
});

const forkGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("fork worktree materialization", () => {
  it("restores a historical checkpoint unstaged on recorded HEAD and leaves later source state alone", async () => {
    await withStore((_tmp, _origin, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        const adopted = yield* store.adopt("fork-files", source, { GIT_TERMINAL_PROMPT: "0" });
        const parent = yield* store.createWorktree(
          adopted.storePath,
          wtIdentity("parent"),
          null,
          null,
        );
        fs.writeFileSync(path.join(parent.path, "app.ts"), "selected dirty files\n");
        fs.writeFileSync(path.join(parent.path, "tool.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        fs.symlinkSync("app.ts", path.join(parent.path, "selected-link"));
        const checkpoint = yield* store.checkpoint(parent.path, "parent", 0, null);
        const gitHead = yield* store.headSha(parent.path);
        fs.writeFileSync(path.join(parent.path, "app.ts"), "later staged source work\n");
        forkGit(parent.path, "add", "app.ts");
        fs.writeFileSync(path.join(parent.path, "later.txt"), "later source only\n");
        const before = {
          head: forkGit(parent.path, "rev-parse", "HEAD"),
          index: forkGit(parent.path, "write-tree"),
          status: forkGit(parent.path, "status", "--porcelain=v1"),
          branch: forkGit(parent.path, "symbolic-ref", "HEAD"),
        };
        const child = yield* store.forkWorktree(adopted.storePath, wtIdentity("child"), {
          gitHead,
          checkpointSha: checkpoint.sha,
          reviewBase: { sha: parent.baseSha, ref: parent.baseRef },
        });
        expect(yield* store.headSha(child.path)).toBe(gitHead);
        expect(yield* store.headSha(child.path)).not.toBe(checkpoint.sha);
        expect(fs.readFileSync(path.join(child.path, "app.ts"), "utf8")).toBe(
          "selected dirty files\n",
        );
        expect(fs.statSync(path.join(child.path, "tool.sh")).mode & 0o111).toBe(0o111);
        expect(fs.readlinkSync(path.join(child.path, "selected-link"))).toBe("app.ts");
        expect(fs.existsSync(path.join(child.path, "later.txt"))).toBe(false);
        expect(forkGit(child.path, "diff", "--cached", "--name-only")).toBe("");
        expect(forkGit(child.path, "diff", "--name-only")).toContain("app.ts");
        expect({
          head: forkGit(parent.path, "rev-parse", "HEAD"),
          index: forkGit(parent.path, "write-tree"),
          status: forkGit(parent.path, "status", "--porcelain=v1"),
          branch: forkGit(parent.path, "symbolic-ref", "HEAD"),
        }).toEqual(before);
        expect(fs.readFileSync(path.join(parent.path, "app.ts"), "utf8")).toBe(
          "later staged source work\n",
        );
        yield* store.removeWorktreeForce(adopted.storePath, parent.name);
        expect(fs.readFileSync(path.join(child.path, "app.ts"), "utf8")).toBe(
          "selected dirty files\n",
        );
        expect(forkGit(child.path, "cat-file", "-t", checkpoint.sha)).toBe("commit");
      }),
    );
  });
});

/**
 * Reads of a public repository the host stopped answering part-way (SLNT-1512): the ref listing
 * answered, the next request refused with a 401. A plain-HTTP server stands in for GitHub; over
 * plain HTTP every request is HTTP/1.1 already, so what this shows is when Mend reads once more.
 */
describe("a read the host stopped answering part-way", () => {
  const withHttpOrigin = async <A, E>(
    work: (
      server: Awaited<ReturnType<typeof serveGitOverHttp>>,
      source: RepositoryCloneUrlValue,
      tmp: string,
    ) => Effect.Effect<A, E, StoreServices>,
  ): Promise<A> => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mend-store-http-test-"));
    const origin = path.join(tmp, "origin");
    makeOrigin(origin);
    execFileSync("git", [
      "clone",
      "-q",
      "--bare",
      origin,
      path.join(tmp, "root", "acme", "api.git"),
    ]);
    const server = await serveGitOverHttp(path.join(tmp, "root"));
    try {
      const storeLayer = StoreServicesLayer.pipe(
        Layer.provide(StoreConfig.layerFor(path.join(tmp, "store"))),
      );
      return await Effect.runPromise(
        work(server, RepositoryCloneUrl.make(server.url("acme/api.git")), tmp).pipe(
          Effect.provide(storeLayer),
          Effect.orDie,
        ),
      );
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("adopts and clones a reference on the second try", async () => {
    await withHttpOrigin((server, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        server.refuse.posts = 1;
        const adopted = yield* store.adopt("public", source, NO_CREDENTIAL_GIT_ENV);
        expect(adopted.defaultBranch).toBe("main");
        expect(server.requests.slice(0, 3)).toEqual(["GET 200", "POST 401", "GET 200"]);

        server.requests.length = 0;
        server.refuse.posts = 1;
        const reference = yield* store.cloneReference(
          "_references/public",
          source,
          null,
          NO_CREDENTIAL_GIT_ENV,
        );
        expect(reference.headSha).toBe(adopted.headSha);
        expect(server.requests.slice(0, 3)).toEqual(["GET 200", "POST 401", "GET 200"]);

        server.requests.length = 0;
        server.refuse.posts = 1;
        const refreshed = yield* store.refreshReference(
          reference.path,
          null,
          NO_CREDENTIAL_GIT_ENV,
        );
        expect(refreshed.headSha).toBe(adopted.headSha);
        expect(server.requests.slice(0, 3)).toEqual(["GET 200", "POST 401", "GET 200"]);
      }),
    );
  });

  it("tries once more only, and fails with the first try's words", async () => {
    await withHttpOrigin((server, source, tmp) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        server.refuse.posts = 3;
        const adopted = yield* store
          .adopt("refused", source, NO_CREDENTIAL_GIT_ENV)
          .pipe(Effect.result);
        expect(server.requests).toEqual(["GET 200", "POST 401", "GET 200", "POST 401"]);
        expect(Result.isFailure(adopted)).toBe(true);
        if (Result.isFailure(adopted)) {
          expect(adopted.failure.cause.args[0]).toBe("clone");
          expect(adopted.failure.cause.stderr).toContain("could not read Username");
          expect(adopted.failure.cause.stderr).toContain("expected flush after ref listing");
        }
        expect(fs.existsSync(path.join(tmp, "store/refused/repo.git"))).toBe(false);
      }),
    );
  });

  it("never reads a repository refused at its first request again", async () => {
    await withHttpOrigin((server, source) =>
      Effect.gen(function* () {
        const store = yield* testStore;
        server.refuse.gets = 3;
        const adopted = yield* store
          .adopt("private", source, NO_CREDENTIAL_GIT_ENV)
          .pipe(Effect.result);
        expect(server.requests).toEqual(["GET 401"]);
        expect(Result.isFailure(adopted)).toBe(true);
        if (Result.isFailure(adopted)) {
          expect(adopted.failure.cause.stderr).toContain("could not read Username");
          expect(adopted.failure.cause.stderr).not.toContain("expected flush");
        }
      }),
    );
  });
});
