import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadStreamItem,
  ThreadId,
  WS_METHODS,
} from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { entriesOf, listEntries, matchScore, searchEntries } from "../src/files.ts";
import { highlightLines } from "../src/highlight.ts";
import { GatewayWorkers } from "../src/workers.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";

/**
 * `@`-mentions and the file tree (ADR 0012, phase 2): `projects.searchEntries` and
 * `projects.listEntries` over Mend's `GET /api/projects/:id/files`, read as the person.
 */

const withGateway = <A, E, R>(test: (mend: FakeMend) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
  });

const FILES = ["README.md", "src/parser.ts", "src/lexer.ts", "src/deep/parse-tree.ts", "logo.png"];
const STORE = "/var/lib/mend/store/project-1/repo.git";
const WORKTREE = "/var/lib/mend/store/project-1/worktrees/wt-session-1";

const fileReads = (mend: FakeMend) =>
  mend.workbench.calls.filter((call) => call.method === "GET" && call.path.endsWith("/files"));

describe("editing worktree files", () => {
  it.live("saves an edited Markdown task and a new plan through the worktree write route", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        const { rpc } = yield* pairAndConnect(mend, "WRITE");
        const edited = yield* rpc[WS_METHODS.projectsWriteFile]({
          cwd: WORKTREE,
          relativePath: "README.md",
          contents: "- [x] Read the change\n",
        });
        assert.deepStrictEqual(edited, { relativePath: "README.md" });
        yield* rpc[WS_METHODS.projectsWriteFile]({
          cwd: WORKTREE,
          relativePath: "docs/plan.md",
          contents: "# Plan\n\nKeep evidence beside the change.\n",
        });
        const saved = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: WORKTREE,
          relativePath: "docs/plan.md",
        });
        assert.strictEqual(saved.contents, "# Plan\n\nKeep evidence beside the change.\n");
        assert.strictEqual(
          mend.workbench.calls.filter(
            (call) => call.method === "PUT" && call.path.endsWith("/contents"),
          ).length,
          2,
        );
      }),
    ),
  );
});

describe("project files for the composer", () => {
  it.live("searches the thread's worktree, reading Mend once while the listing is fresh", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.files.set("session-1", FILES);
        mend.workbench.files.set("project-1", ["README.md"]);
        const { rpc } = yield* pairAndConnect(mend, "FILES");

        const found = yield* rpc[WS_METHODS.projectsSearchEntries]({
          cwd: WORKTREE,
          query: "pars",
          limit: 80,
        });
        assert.deepStrictEqual(
          found.entries.map((entry) => entry.path),
          ["src/parser.ts", "src/deep/parse-tree.ts"],
        );
        yield* rpc[WS_METHODS.projectsSearchEntries]({ cwd: WORKTREE, query: "parse", limit: 80 });
        assert.strictEqual(fileReads(mend).length, 1);
        assert.strictEqual(fileReads(mend)[0]?.query, "?session=session-1");

        // The file tree: the root's children, then a directory's.
        const root = yield* rpc[WS_METHODS.projectsListEntries]({
          cwd: WORKTREE,
          directoryPath: "",
        });
        assert.deepStrictEqual(
          root.entries.map((entry) => `${entry.kind}:${entry.path}`),
          ["file:logo.png", "file:README.md", "directory:src"],
        );
        const src = yield* rpc[WS_METHODS.projectsListEntries]({
          cwd: WORKTREE,
          directoryPath: "src",
        });
        assert.deepStrictEqual(
          src.entries.map((entry) => entry.path),
          ["src/deep", "src/lexer.ts", "src/parser.ts"],
        );

        // The project's own root reads its default branch.
        const branch = yield* rpc[WS_METHODS.projectsSearchEntries]({
          cwd: STORE,
          query: "",
          limit: 10,
        });
        assert.deepStrictEqual(
          branch.entries.map((entry) => entry.path),
          ["README.md"],
        );
        assert.strictEqual(fileReads(mend)[1]?.query, "");

        // Anywhere else is not the person's.
        const elsewhere = yield* Effect.exit(
          rpc[WS_METHODS.projectsSearchEntries]({ cwd: "/etc", query: "passwd", limit: 10 }),
        );
        assert.isTrue(Exit.isFailure(elsewhere));
        if (Exit.isFailure(elsewhere)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(elsewhere.cause));
          assert.strictEqual(error?._tag, "ProjectSearchEntriesError");
        }
      }),
    ),
  );
});

type ThreadItem = OrchestrationV2ThreadStreamItem;

describe("a file the agent just wrote", () => {
  it.live("is found the moment its file change finishes, though the listing is a second old", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.files.set("session-1", ["README.md", "src/parser.ts", "docs/adr.md"]);
        const { rpc } = yield* pairAndConnect(mend, "FRESH");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: ThreadId.make("session-1"),
          }),
        );
        yield* thread.next((item): item is ThreadItem => item.kind === "snapshot");
        const listed = (directoryPath: string) =>
          rpc[WS_METHODS.projectsListEntries]({ cwd: WORKTREE, directoryPath }).pipe(
            Effect.map((answer) => answer.entries.map((entry) => entry.path)),
          );
        const search = (query: string) =>
          rpc[WS_METHODS.projectsSearchEntries]({ cwd: WORKTREE, query, limit: 80 }).pipe(
            Effect.map((answer) => answer.entries.map((entry) => entry.path)),
          );

        // The tree opens its folders: one read of Mend, which a search then answers from.
        const before = fileReads(mend).length;
        yield* Effect.all([listed(""), listed("src"), listed("docs")], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(yield* search("csv"), []);
        assert.strictEqual(fileReads(mend).length - before, 1);

        // The agent writes a file; t3code sees the finished file change and asks again.
        mend.workbench.files.set("session-1", [
          "README.md",
          "src/parser.ts",
          "docs/adr.md",
          "src/csv.test.ts",
        ]);
        const turn = mend.workbench.addTurn("session-1", "Test the CSV parser");
        mend.workbench.addItem(turn, {
          kind: "file-change",
          title: "src/csv.test.ts",
          data: { changes: [{ path: "src/csv.test.ts", kind: "add" }] },
        });
        yield* thread.next(
          (item): item is ThreadItem =>
            item.kind === "event" &&
            item.event.type === "turn-item.updated" &&
            item.event.payload.type === "file_change",
        );
        assert.deepStrictEqual(yield* search("csv"), ["src/csv.test.ts"]);
        assert.strictEqual(fileReads(mend).length - before, 2);
      }),
    ),
  );

  it.live("is in the tree when it is refreshed, though nothing in the thread said so", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.files.set("session-1", ["README.md", "src/parser.ts"]);
        const { rpc } = yield* pairAndConnect(mend, "REFRESH");
        const listed = (directoryPath: string) =>
          rpc[WS_METHODS.projectsListEntries]({ cwd: WORKTREE, directoryPath }).pipe(
            Effect.map((answer) => answer.entries.map((entry) => entry.path)),
          );
        assert.deepStrictEqual(yield* listed(""), ["README.md", "src"]);
        assert.deepStrictEqual(yield* listed("src"), ["src/parser.ts"]);

        // Written outside any thread, then the tree's refresh asks for each open folder again.
        mend.workbench.files.set("session-1", ["README.md", "src/parser.ts", "src/lexer.ts"]);
        const before = fileReads(mend).length;
        const [root, src] = yield* Effect.all([listed(""), listed("src")], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(root, ["README.md", "src"]);
        assert.deepStrictEqual(src, ["src/lexer.ts", "src/parser.ts"]);
        assert.strictEqual(fileReads(mend).length - before, 1);
      }),
    ),
  );
});

describe("a listing Mend cut", () => {
  it.live("searches and lists past the first page", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.fileListingLimit = 3;
        mend.workbench.files.set("session-1", ["a1.ts", "a2.ts", "a3.ts", "z/hidden.ts"]);
        const { rpc } = yield* pairAndConnect(mend, "CUT");
        const hidden = yield* rpc[WS_METHODS.projectsSearchEntries]({
          cwd: WORKTREE,
          query: "hidden",
          limit: 80,
        });
        assert.deepStrictEqual(hidden, {
          entries: [{ path: "z/hidden.ts", kind: "file" }],
          truncated: false,
        });
        const found = yield* rpc[WS_METHODS.projectsSearchEntries]({
          cwd: WORKTREE,
          query: "a1",
          limit: 80,
        });
        assert.deepStrictEqual(
          found.entries.map((entry) => entry.path),
          ["a1.ts"],
        );
        assert.isFalse(found.truncated);
        const tail = yield* rpc[WS_METHODS.projectsListEntries]({
          cwd: WORKTREE,
          directoryPath: "z",
        });
        assert.deepStrictEqual(tail, {
          entries: [{ path: "z/hidden.ts", kind: "file" }],
          truncated: false,
        });
      }),
    ),
  );
});

/** What a project file error says went wrong. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return typeof error === "object" && error !== null && "failure" in error
    ? error.failure
    : undefined;
};

describe("reading and searching a worktree's files", () => {
  it.live("reads a file as the worktree stands, and searches its lines", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        const session = mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.fileContents.set(
          session.worktreeId,
          new Map([
            ["src/parser.ts", "export const parse = (input) => input;\nconst Parse = 1;\n"],
            ["README.md", "How to parse things\n"],
          ]),
        );
        const { rpc } = yield* pairAndConnect(mend, "CONTENTS");

        const file = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: WORKTREE,
          relativePath: "src/parser.ts",
        });
        assert.strictEqual(
          file.contents,
          "export const parse = (input) => input;\nconst Parse = 1;\n",
        );
        assert.isFalse(file.truncated);
        const absolute = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: STORE,
          relativePath: `${WORKTREE}/src/parser.ts`,
        });
        assert.strictEqual(absolute.contents, file.contents);
        assert.strictEqual(absolute.relativePath, "src/parser.ts");

        assert.strictEqual(
          failureOf(
            yield* Effect.exit(
              rpc[WS_METHODS.projectsReadFile]({ cwd: WORKTREE, relativePath: "src/missing.ts" }),
            ),
          ),
          "path_not_file",
        );
        const absent = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: WORKTREE,
          relativePath: "t3.json",
          allowMissing: true,
        });
        assert.deepStrictEqual(absent, {
          relativePath: "t3.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });
        const present = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: WORKTREE,
          relativePath: "README.md",
          allowMissing: true,
        });
        assert.strictEqual(present.contents, "How to parse things\n");
        assert.notStrictEqual(present.exists, false);
        assert.strictEqual(
          failureOf(
            yield* Effect.exit(
              rpc[WS_METHODS.projectsReadFile]({
                cwd: WORKTREE,
                relativePath: "../secret",
                allowMissing: true,
              }),
            ),
          ),
          "workspace_path_outside_root",
        );
        mend.workbench.goneWorktrees.add(session.worktreeId);
        assert.strictEqual(
          failureOf(
            yield* Effect.exit(
              rpc[WS_METHODS.projectsReadFile]({
                cwd: WORKTREE,
                relativePath: "t3.json",
                allowMissing: true,
              }),
            ),
          ),
          "path_not_file",
        );
        mend.workbench.goneWorktrees.delete(session.worktreeId);
        mend.workbench.fileContents.set("project-1", new Map([["README.md", "Default branch"]]));
        const branchFile = yield* rpc[WS_METHODS.projectsReadFile]({
          cwd: STORE,
          relativePath: "README.md",
        });
        assert.strictEqual(branchFile.contents, "Default branch");
        assert.strictEqual(
          failureOf(
            yield* Effect.exit(
              rpc[WS_METHODS.projectsReadFile]({ cwd: "/etc", relativePath: "passwd" }),
            ),
          ),
          "workspace_path_outside_root",
        );

        const found = yield* rpc[WS_METHODS.projectsSearchContents]({
          cwd: WORKTREE,
          query: "parse",
          limit: 20,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        const parser = found.matches.filter((match) => match.path === "src/parser.ts");
        assert.deepStrictEqual(
          parser.map((match) => [match.lineNumber, match.matchRanges]),
          [
            [1, [{ start: 13, end: 18 }]],
            [2, [{ start: 6, end: 11 }]],
          ],
        );
        assert.isUndefined(found.regexFallbackError);

        // A regex git cannot read is searched as text, and the client is told so.
        const fellBack = yield* rpc[WS_METHODS.projectsSearchContents]({
          cwd: WORKTREE,
          query: "(input",
          limit: 20,
          caseSensitive: true,
          wholeWord: false,
          useRegex: true,
        });
        assert.isDefined(fellBack.regexFallbackError);
        assert.deepStrictEqual(
          fellBack.matches.map((match) => match.lineNumber),
          [1],
        );
      }),
    ),
  );
});

/** One line's highlights. */
const one = (text: string, asked: Parameters<typeof highlightLines>[1]) =>
  highlightLines([text], asked).pipe(
    Effect.map((lines) => lines[0]),
    Effect.provide(GatewayWorkers.layer),
  );

describe("file metadata for a thread's file chips", () => {
  it.live("answers each path in a worktree as Mend lists it, with a file's size", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        mend.workbench.files.set("session-1", FILES);
        mend.workbench.fileContents.set(
          "worktree-session-1",
          new Map([["src/parser.ts", "export const parse = () => [];\n"]]),
        );
        const { rpc } = yield* pairAndConnect(mend, "METADATA");
        const paths = [
          `${WORKTREE}/src/parser.ts`,
          `${WORKTREE}/src`,
          `${WORKTREE}/src/`,
          WORKTREE,
          `${WORKTREE}/src/missing.ts`,
          `${WORKTREE}/../wt-session-2/src/parser.ts`,
          `${STORE}/README.md`,
          "~/notes.md",
          `${WORKTREE}/src/parser.ts`,
        ];
        const metadata = yield* rpc[WS_METHODS.filesystemGetMetadata]({ paths });
        const parser = { kind: "file", byteLength: 31 } as const;
        assert.deepStrictEqual(metadata.entries, [
          parser,
          { kind: "directory" },
          { kind: "directory" },
          { kind: "directory" },
          null,
          null,
          null,
          null,
          parser,
        ]);
        assert.strictEqual(fileReads(mend).length, 1);
        const contentReads = mend.workbench.calls.filter((call) => call.path.endsWith("/contents"));
        assert.strictEqual(contentReads.length, 1);
      }),
    ),
  );
});

describe("matching", () => {
  it("ranks the name's start, then the name, then the path, then the letters in order", () => {
    assert.strictEqual(matchScore("src/parser.ts", "pars"), 0);
    assert.strictEqual(matchScore("src/the-parser.ts", "pars"), 1);
    assert.strictEqual(matchScore("parsers/index.ts", "pars"), 2);
    assert.strictEqual(matchScore("src/p-a-r-s.ts", "pars"), 3);
    assert.isNull(matchScore("README.md", "pars"));
  });

  it.effect("highlights what a search matched, as asked", () =>
    Effect.gen(function* () {
      const query = { query: "pa.se", caseSensitive: false, wholeWord: false, useRegex: false };
      assert.deepStrictEqual(yield* one("pa.se parse", query), [{ start: 0, end: 5 }]);
      assert.deepStrictEqual(yield* one("Pa.Se", query), [{ start: 0, end: 5 }]);
      assert.deepStrictEqual(yield* one("pa.se parse", { ...query, useRegex: true }), [
        { start: 0, end: 5 },
        { start: 6, end: 11 },
      ]);
      assert.deepStrictEqual(
        yield* one("parser parse", { ...query, query: "parse", wholeWord: true }),
        [{ start: 7, end: 12 }],
      );
      assert.deepStrictEqual(yield* one("x", { ...query, query: "(", useRegex: true }), []);
    }),
  );

  it.live("never runs the client's regex on the gateway's thread: a slow one is stopped", () =>
    Effect.gen(function* () {
      // `(a+)+$` on this line takes JavaScript's engine seconds (review 605-1).
      const line = `${"a".repeat(27)}!a`;
      const query = { query: "(a+)+$", caseSensitive: true, wholeWord: false, useRegex: true };
      let ticks = 0;
      // Real time: counts the event loop's real ticks while the 250 ms budget runs out
      const timer = setInterval(() => {
        ticks += 1;
      }, 10);
      const started = performance.now();
      const ranges = yield* highlightLines([line, "aa"], query).pipe(
        Effect.provide(GatewayWorkers.layer),
      );
      const took = performance.now() - started;
      clearInterval(timer);
      // Answered within the budget, unhighlighted, and the loop kept running meanwhile.
      assert.isBelow(took, 2_000);
      assert.deepStrictEqual(ranges, [[], []]);
      assert.isAbove(ticks, 5);
    }),
  );

  it("filters by kind and images, and says when it cut the list", () => {
    const entries = entriesOf(FILES);
    const images = searchEntries(entries, { query: "", limit: 10, imageOnly: true });
    assert.deepStrictEqual(
      images.entries.map((entry) => entry.path),
      ["logo.png"],
    );
    const directories = searchEntries(entries, { query: "", limit: 1, kind: "directory" });
    assert.deepStrictEqual(
      directories.entries.map((entry) => entry.path),
      ["src"],
    );
    assert.isTrue(directories.truncated);
    assert.strictEqual(listEntries(entries, undefined).length, entries.length);
  });
});
