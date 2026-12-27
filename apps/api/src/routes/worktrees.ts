import {
  CurrentUser,
  RawFileNotFound,
  MendApi,
  NotFound,
  SessionAnnotation,
  StoreFailure,
  WorktreeAnnotation,
  WorktreeChangedFile,
  WorktreeChangedFiles,
  WorktreeDetail,
  WorktreeListing,
  WorktreeNameTaken,
  WorktreeNotFound,
  WorktreeContents,
  WorktreeFile,
  WorktreeMatch,
  WorktreeRangeDiff,
  WorktreeRangeFile,
  WorktreeSkippedFile,
} from "@mend/api-contracts";
import {
  PreviewsRepo,
  SessionListsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  CheckpointsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import { type CheckpointId, InferenceLogin, type WorktreeId } from "@mend/domain";
import {
  type Checkpoint,
  checkoutCommits,
  checkpointAt,
  setOrdinalOf,
  type Worktree,
  worktreesByViewerActivity,
  WorktreeGitRefused,
  currentAgentProcess,
  previewStatusLine,
} from "@mend/domain/workbench";
import { InferenceProvider } from "@mend/inference";
import { NetworkConfig, previewFrameSite } from "@mend/network";
import {
  startFromBase,
  WorktreeReads,
  readWorktreeBranchRefs,
  readWorktreeGitStatus,
  type RawView,
  ReadOnlyPreviews,
  SessionCreateActions,
  ChangeActions,
} from "@mend/sessions";
import { type DiffFileFact, isWorktreeRelativePath } from "@mend/store";
import { Clock, Duration, Effect, Layer, Schema } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess, signInOf } from "../access.ts";
import { CurrentEmbed } from "../embed-scope.ts";
import { LIVE_STATES } from "../live-states.ts";
import { PreviewSetupConfig } from "../preview-config.ts";
import { describeWorktreePreviews } from "../preview-reads.ts";
import { Removal } from "../removal.ts";
import { SessionStart } from "../session-start.ts";
import { generateWorktreeCommitMessage } from "../worktree-commit.ts";
import { rawFileResponse } from "./raw-file-response.ts";
import { reviewedRepositories } from "./review-across.ts";
import { observationOf, readFailure, withinCheckpointLimit } from "./workbench.ts";
import { writeWorktreeContents } from "./worktree-file-write.ts";

const rawFile = (
  id: WorktreeId,
  query: {
    readonly path: string;
    readonly within?: string | undefined;
    readonly at?: CheckpointId | undefined;
    readonly capture?: string | undefined;
  },
) =>
  Effect.gen(function* () {
    const worktree = yield* (yield* ProjectAccess)
      .worktree(id)
      .pipe(Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id }))));
    if (query.at !== undefined && query.capture !== undefined)
      return yield* new RawFileNotFound({});
    let view: RawView =
      query.capture === undefined
        ? { kind: "current" }
        : { kind: "capture", captureId: query.capture };
    if (query.at !== undefined) {
      const checkpoints = yield* CheckpointsRepo;
      const chain = yield* checkpoints.listForWorktree(worktree.id);
      const checkpoint = chain.find(
        (item) => item.id === query.at && item.worktreeId === worktree.id,
      );
      if (checkpoint === undefined) return yield* new RawFileNotFound({});
      view = {
        kind: "checkpoint",
        commit: checkpoint.sha,
        captureId: yield* checkpoints.captureIdOf(checkpoint.id, worktree.id),
      };
    }
    return yield* rawFileResponse(
      (yield* WorktreeReads).openRawFile(worktree.projectId, worktree.id, {
        path: query.path,
        within: query.within ?? "",
        view,
      }),
    );
  });

export { RawReadStallLimit } from "./raw-file-response.ts";

/** How much of one file a read answers: enough to show it, never a large artifact whole. */
const FILE_READ_LIMIT = 1024 * 1024;
/** How many matching lines one search answers at most. */
const CONTENT_SEARCH_LIMIT = 500;

/**
 * A checkpoint slice's budget (`GET /worktrees/:id/diff`), for the whole request: listing its
 * files and rendering their patches share one deadline. The listing reads at most this much of
 * git's output, within its share of the time; past either it answers the first files, cut. Then
 * at most this many files' patches (as the live change's diff renders at most 200 untracked
 * files), within this many bytes and what is left of the deadline; past any, the rest are omitted
 * by name. Never a failure for size or time.
 */
const RANGE_DEADLINE_MS = 20_000;
const RANGE_LIST_DEADLINE_MS = 10_000;
const RANGE_LIST_BYTES = 8 * 1024 * 1024;
const RANGE_RENDER_FILES = 200;
const RANGE_RENDER_BYTES = 8 * 1024 * 1024;

/**
 * What changed in the worktree's other repositories between the moments `from` (its base when null)
 * and `to` are of; nothing in a worktree of one repository. Each listing keeps to the slice's own
 * budget.
 */
const changedElsewhere = Effect.fnUntraced(function* (
  worktree: Pick<Worktree, "id" | "projectId">,
  from: Checkpoint | null,
  to: Checkpoint,
  options: { readonly ignoreWhitespace?: boolean },
) {
  const reads = yield* WorktreeReads;
  const repositories = yield* reviewedRepositories(worktree.id);
  const own = repositories.find(({ change }) => change.worktreeId === worktree.id)?.name ?? null;
  if (own === null) return {};
  return {
    repository: own,
    others: yield* Effect.forEach(
      repositories.filter(({ change }) => change.worktreeId !== worktree.id),
      ({ name, change, chain }) =>
        Effect.gen(function* () {
          const start =
            from === null ? (chain[0] ?? null) : checkpointAt(chain, setOrdinalOf(from));
          const end = checkpointAt(chain, setOrdinalOf(to));
          const repository = name ?? "";
          if (start === null || end === null || start.sha === end.sha)
            return { repository, files: [], listingCut: false };
          const listed = yield* reads
            .diffFileFactsBounded(worktree.projectId, change.worktreeId, start.sha, end.sha, {
              ...options,
              maxBytes: RANGE_LIST_BYTES,
              deadlineMs: RANGE_LIST_DEADLINE_MS,
              minFiles: RANGE_RENDER_FILES,
            })
            .pipe(Effect.mapError(readFailure));
          return {
            repository,
            files: listed.value.facts.map((fact) => new WorktreeRangeFile(fact)),
            listingCut: listed.value.cut,
          };
        }),
      { concurrency: 4 },
    ),
  };
});

/**
 * A changed-files listing (`GET /worktrees/:id/changed-files`, ADR 0029): at most this many files,
 * and as many skipped paths, from at most this much of git's listing, within this deadline.
 */
const CHANGED_FILES_LIMIT = 20_000;
const CHANGED_FILES_BYTES = 64 * 1024 * 1024;
const CHANGED_FILES_DEADLINE_MS = 20_000;

/** A path as git prints it in a patch: bare, or C-quoted (`"a/x\ty"`) when it must be. */
const unquoted = (raw: string): string => {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: Array<number> = [];
  const body = raw.slice(1, -1);
  const escapes: Readonly<Record<string, number>> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  for (let index = 0; index < body.length; index++) {
    const char = body[index] ?? "";
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const next = body[index + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(index + 1, index + 4));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
};

/** `a/<path>` or `b/<path>` as a patch writes it, quoted or not; null for `/dev/null`. */
const sidePath = (raw: string): string | null => {
  const path = unquoted(raw.trim());
  if (path === "/dev/null") return null;
  return path.startsWith("a/") || path.startsWith("b/") ? path.slice(2) : path;
};

/**
 * Every path the patches in `diff` name: their rename and copy lines, their `---` and `+++`
 * lines, and the header of a patch with neither (a binary file, a mode change), whose two sides
 * are the same path.
 */
export const patchedPaths = (diff: string): ReadonlySet<string> => {
  const paths = new Set<string>();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const lines = section.split("\n");
    let named = false;
    for (const line of lines.slice(1)) {
      if (line.startsWith("@@") || line.startsWith("diff --git ")) break;
      const match =
        /^(?:rename|copy) (?:from|to) (.*)$/.exec(line) ?? /^(?:---|\+\+\+) (.*)$/.exec(line);
      if (match === null) continue;
      const path =
        line.startsWith("---") || line.startsWith("+++")
          ? sidePath(match[1] ?? "")
          : unquoted(match[1] ?? "");
      if (path !== null) paths.add(path);
      named = true;
    }
    if (named) continue;
    // `a/<p> b/<p>`: the same path both sides, so its length decides where it splits.
    const header = lines[0] ?? "";
    if (header.startsWith('"')) {
      const end = header.indexOf('" ', 1);
      const path = end === -1 ? null : sidePath(header.slice(0, end + 1));
      if (path !== null) paths.add(path);
      continue;
    }
    const side = (header.length - 5) / 2;
    if (Number.isInteger(side) && side > 0 && header.startsWith("a/")) {
      paths.add(header.slice(2, 2 + side));
    }
  }
  return paths;
};

/** A file of a slice by its path: the new one, else the old. */
const pathOf = (fact: DiffFileFact) => fact.newPath ?? fact.oldPath ?? "";

/**
 * The worktree container's own verbs (plan §5.5/§5.6): provision the durable
 * place, list and read it, open conversations inside it, and the ONE explicit
 * destructive act that removes it with everything it owns.
 */
export const WorktreesHandlers = HttpApiBuilder.group(MendApi, "worktrees", (handlers) =>
  handlers
    .handle("pull", ({ params }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const caller = yield* CurrentUser;
        if (!worktree.changeOwnerProven || worktree.changeOwnerUserId !== caller.user.id)
          return yield* new WorktreeGitRefused({
            code: "forbidden",
            message: "Only the change's owner pulls into its worktree.",
          });
        const [session] = yield* (yield* SessionListsRepo).listForWorktree(worktree.id);
        if (session === undefined)
          return yield* new WorktreeGitRefused({
            code: "unavailable",
            message: "Open a conversation in this worktree before pulling.",
          });
        return yield* (yield* ChangeActions).pullWorktree(session.id, caller.user.id);
      }),
    )
    .handle("gitStatus", ({ params }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        return yield* readWorktreeGitStatus(worktree);
      }),
    )
    .handle("commit", ({ params, payload }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const caller = yield* CurrentUser;
        if (!worktree.changeOwnerProven || worktree.changeOwnerUserId !== caller.user.id)
          return yield* new WorktreeGitRefused({
            code: "forbidden",
            message: "Only the change's owner commits its work.",
          });
        const [session] = yield* (yield* SessionListsRepo).listForWorktree(worktree.id);
        if (session === undefined)
          return yield* new WorktreeGitRefused({
            code: "unavailable",
            message: "Open a conversation in this worktree before committing.",
          });
        const inference = yield* InferenceProvider;
        return yield* (yield* ChangeActions).commitWorktree(
          session.id,
          caller.user.id,
          payload,
          (context) =>
            generateWorktreeCommitMessage(
              inference,
              caller.user.id,
              payload.writer ?? {
                provider: Schema.is(InferenceLogin)(session.harness) ? session.harness : "claude",
              },
              context,
            ),
        );
      }),
    )
    .handle("branches", ({ params }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        return yield* readWorktreeBranchRefs(worktree);
      }),
    )
    .handle("branch", ({ params, payload }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const caller = yield* CurrentUser;
        if (!worktree.changeOwnerProven || worktree.changeOwnerUserId !== caller.user.id)
          return yield* new WorktreeGitRefused({
            code: "forbidden",
            message: "Only the change's owner changes its branch.",
          });
        const [session] = yield* (yield* SessionListsRepo).listForWorktree(worktree.id);
        if (session === undefined)
          return yield* new WorktreeGitRefused({
            code: "unavailable",
            message: "Open a conversation in this worktree before changing its branch.",
          });
        return yield* (yield* ChangeActions).changeWorktreeBranch(
          session.id,
          caller.user.id,
          payload,
        );
      }),
    )
    .handle("create", ({ params, payload }) =>
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const sessionCreateActions = yield* SessionCreateActions;
        yield* (yield* ProjectAccess).project(params.id);
        // This verb PROVISIONS; joining an existing name is the sessions verb.
        if (payload.name !== null) {
          const existing = yield* worktrees.byName(params.id, payload.name);
          if (existing !== null) {
            return yield* new WorktreeNameTaken({ projectId: params.id, name: payload.name });
          }
        }
        const caller = yield* CurrentUser;
        return yield* sessionCreateActions
          .ensureWorktree(
            params.id,
            { name: payload.name, start: startFromBase(payload.base, payload.targetBranch) },
            caller.user.id,
          )
          .pipe(
            Effect.catchTag("ProjectNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("GitError", (error) =>
              Effect.fail(new StoreFailure({ message: error.stderr })),
            ),
            Effect.catchTags({
              WorktreeNameTakenError: (error) =>
                Effect.fail(new StoreFailure({ message: error.message })),
              WorktreeStartUnsupportedError: (error) =>
                Effect.fail(new StoreFailure({ message: error.message })),
              // A base start makes no handoff.
              HandoffReplayedError: Effect.die,
            }),
            // Unreachable after the byName check above, but the type is honest.
            Effect.catchTag("WorktreeBaseConflictError", (error) =>
              Effect.fail(new StoreFailure({ message: `worktree "${error.name}" already exists` })),
            ),
          );
      }),
    )
    .handle("raw", ({ params, query }) => rawFile(params.id, query))
    .handle("rawHead", ({ params, query }) => rawFile(params.id, query))
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const sessions = yield* SessionListsRepo;
        const changes = yield* WorktreeChangesRepo;
        const processes = yield* SessionProcessesRepo;
        yield* (yield* ProjectAccess).project(params.id);
        const rows = yield* worktrees.listForProject(params.id);
        const projectSessions = yield* sessions.listForProject(params.id);
        const viewer = yield* (yield* ProjectAccess).viewer(params.id);
        const annotations = yield* changes.annotationsForProject(params.id);
        const processRows = yield* processes.listForSessions(
          projectSessions.map((session) => session.id),
        );
        return new WorktreeListing({
          worktrees: worktreesByViewerActivity(rows, projectSessions, viewer?.userId ?? null),
          annotations: rows.map((row) => {
            const members = projectSessions.filter((session) => session.worktreeId === row.id);
            const memberIds = new Set<string>(members.map((session) => session.id));
            // Every member session carries the worktree's change facts; any row will do.
            const facts = annotations.find((annotation) => memberIds.has(annotation.sessionId));
            return new WorktreeAnnotation({
              worktreeId: row.id,
              changeId: facts?.changeId ?? null,
              sessions: members.length,
              liveSessions: members.filter((session) => LIVE_STATES.has(session.status)).length,
              openComments: facts?.openComments ?? 0,
              totalComments: facts?.totalComments ?? 0,
              pendingFollowUp: annotations.some(
                (annotation) => memberIds.has(annotation.sessionId) && annotation.pendingFollowUp,
              ),
              currentAgent: currentAgentProcess(
                processRows.filter((process) => memberIds.has(process.sessionId)),
              ),
              pullRequest: facts?.pullRequest ?? null,
              pullRequests: facts?.pullRequests ?? [],
            });
          }),
        });
      }),
    )
    .handle("diff", ({ params, query }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const chain = yield* (yield* CheckpointsRepo).listForWorktree(worktree.id);
        const to = chain.find((checkpoint) => checkpoint.id === query.to);
        if (to === undefined) return yield* new NotFound({ id: query.to });
        const from =
          query.from === undefined
            ? null
            : (chain.find((checkpoint) => checkpoint.id === query.from) ?? null);
        if (query.from !== undefined && from === null) {
          return yield* new NotFound({ id: query.from });
        }
        if (from !== null && from.ordinal > to.ordinal) {
          return yield* new StoreFailure({
            message: `checkpoint ${from.ordinal} comes after checkpoint ${to.ordinal}; a slice runs forward`,
          });
        }
        const fromSha = from?.sha ?? worktree.baseSha;
        const reads = yield* WorktreeReads;
        const options = query.whitespace === "ignore" ? { ignoreWhitespace: true } : {};
        const started = yield* Clock.currentTimeMillis;
        // The files first, within the listing budget: a slice too large or slow to list whole
        // answers its first files, cut, at least the page rendered whole below. A path asked for
        // is the only one git lists.
        const listed = yield* reads
          .diffFileFactsBounded(worktree.projectId, worktree.id, fromSha, to.sha, {
            ...options,
            ...(query.path === undefined ? {} : { paths: [query.path] }),
            maxBytes: RANGE_LIST_BYTES,
            deadlineMs: RANGE_LIST_DEADLINE_MS,
            minFiles: RANGE_RENDER_FILES,
          })
          .pipe(
            Effect.mapError(readFailure),
            Effect.timeoutOrElse({
              duration: Duration.millis(RANGE_DEADLINE_MS),
              orElse: () => Effect.succeed(null),
            }),
          );
        const facts = listed?.value.facts ?? [];
        const listingCut = listed === null || listed.value.cut;
        // The pathspec also matches a directory's files: only the file itself is the answer.
        const wanted =
          query.path === undefined
            ? facts
            : facts.filter((fact) => fact.newPath === query.path || fact.oldPath === query.path);
        if (query.path !== undefined && wanted.length === 0 && !listingCut) {
          return yield* new NotFound({ id: query.path });
        }
        // Then the patches of the first files, within the budget and what is left of the
        // deadline: past either, the files rendered whole stay and the rest are named as omitted.
        const page = wanted.slice(0, RANGE_RENDER_FILES);
        const paths = [
          ...new Set(
            page.flatMap((fact) => [fact.oldPath, fact.newPath].filter((p) => p !== null)),
          ),
        ];
        const left = RANGE_DEADLINE_MS - ((yield* Clock.currentTimeMillis) - started);
        const rendered =
          page.length === 0 || left <= 0
            ? null
            : yield* reads
                .diffRange(worktree.projectId, worktree.id, fromSha, to.sha, {
                  ...options,
                  paths,
                  maxBytes: RANGE_RENDER_BYTES,
                })
                .pipe(
                  Effect.mapError(readFailure),
                  Effect.timeoutOrElse({
                    duration: Duration.millis(left),
                    orElse: () => Effect.succeed(null),
                  }),
                );
        const diff = rendered?.value ?? "";
        // One patch per file, in the files' order (both are git's, from the same range).
        // A file has a patch when a patch names it, not by counting patches: past git's rename
        // limit the listing shows a moved file as deleted and added, while the page, small enough,
        // renders it as one rename (601-R2-2).
        const patched = patchedPaths(diff);
        const omitted = wanted
          .filter(
            (fact) =>
              !(
                (fact.newPath !== null && patched.has(fact.newPath)) ||
                (fact.oldPath !== null && patched.has(fact.oldPath))
              ),
          )
          .map(pathOf);
        const stamp = (rendered ?? listed)?.stamp;
        return new WorktreeRangeDiff({
          worktreeId: worktree.id,
          from,
          to,
          fromSha,
          diff,
          files: wanted.map((fact) => new WorktreeRangeFile(fact)),
          truncated: omitted.length > 0 || listingCut,
          omitted,
          listingCut,
          ...(query.across === undefined
            ? {}
            : yield* changedElsewhere(worktree, from, to, options)),
          ...(stamp === undefined ? {} : { observation: observationOf(stamp) }),
        });
      }),
    )
    .handle("changedFiles", ({ params, query }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const listed = yield* (yield* WorktreeReads)
          .filesChangedSince(
            worktree.projectId,
            worktree.id,
            query.from === "start"
              ? { kind: "start" }
              : { kind: "commit", commit: worktree.baseSha },
            {
              limit: CHANGED_FILES_LIMIT,
              maxBytes: CHANGED_FILES_BYTES,
              deadlineMs: CHANGED_FILES_DEADLINE_MS,
            },
          )
          .pipe(
            Effect.catchTag("TreeChangesError", (error) =>
              Effect.fail(new StoreFailure({ message: error.message })),
            ),
            Effect.mapError((error) =>
              error._tag === "StoreFailure" ? error : readFailure(error),
            ),
          );
        return new WorktreeChangedFiles({
          observation: observationOf(listed.stamp),
          from: query.from,
          files: listed.value.files.map((file) => new WorktreeChangedFile(file)),
          skipped: listed.value.skipped.map((skip) => new WorktreeSkippedFile(skip)),
          truncated: listed.value.truncated,
        });
      }),
    )
    .handle("writeContents", ({ params, payload }) => writeWorktreeContents(params.id, payload))
    .handle("contents", ({ params, query }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const reads = yield* WorktreeReads;
        if ((query.path === undefined) === (query.query === undefined)) {
          return yield* new StoreFailure({
            message: "name either a path to read or a query to search, one of them",
          });
        }
        if (query.query !== undefined) {
          const pattern = query.query;
          const limit = query.limit === undefined ? 100 : Number.parseInt(query.limit, 10);
          if (
            pattern.length === 0 ||
            pattern.length > 256 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > CONTENT_SEARCH_LIMIT ||
            (query.limit !== undefined && String(limit) !== query.limit)
          ) {
            return yield* new StoreFailure({
              message: `a search needs 1 to 256 characters and a limit from 1 to ${CONTENT_SEARCH_LIMIT}`,
            });
          }
          const found = yield* reads
            .searchFiles(
              worktree.projectId,
              worktree.id,
              {
                pattern,
                caseSensitive: query.caseSensitive === "true",
                wholeWord: query.wholeWord === "true",
                regex: query.regex === "true",
              },
              limit,
            )
            .pipe(Effect.mapError(readFailure));
          return new WorktreeContents({
            worktreeId: worktree.id,
            file: null,
            search: {
              matches: found.value.matches.map((match) => new WorktreeMatch(match)),
              truncated: found.value.truncated,
            },
            observation: observationOf(found.stamp),
          });
        }
        const relative = query.path ?? "";
        if (!isWorktreeRelativePath(relative)) {
          return yield* new StoreFailure({
            message: "a path is relative to the worktree, without `..`, and never into `.git`",
          });
        }
        const at =
          query.at === undefined
            ? null
            : (yield* (yield* CheckpointsRepo).listForWorktree(worktree.id)).find(
                (checkpoint) => checkpoint.id === query.at,
              );
        if (at === undefined) return yield* new NotFound({ id: query.at ?? "" });
        const read = yield* reads
          .readFile(worktree.projectId, worktree.id, relative, at?.sha ?? null, FILE_READ_LIMIT)
          .pipe(Effect.mapError(readFailure));
        if (read.value === null) return yield* new NotFound({ id: relative });
        const file = read.value;
        return new WorktreeContents({
          worktreeId: worktree.id,
          file: new WorktreeFile({
            path: relative,
            at: at?.id ?? null,
            contents: file.binary ? null : new TextDecoder().decode(file.bytes),
            size: file.size,
            truncated: file.truncated,
            binary: file.binary,
          }),
          search: null,
          observation: observationOf(read.stamp),
        });
      }),
    )
    .handle("detail", ({ params }) =>
      Effect.gen(function* () {
        const sessions = yield* SessionListsRepo;
        const changes = yield* WorktreeChangesRepo;
        const checkpoints = yield* CheckpointsRepo;
        const processes = yield* SessionProcessesRepo;
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const members = yield* sessions.listForWorktree(worktree.id);
        const change = yield* changes.byWorktree(worktree.id);
        const chain = yield* checkpoints.listForWorktree(worktree.id);
        const annotations = yield* changes.annotationsForProject(worktree.projectId);
        const memberIds = new Set<string>(members.map((session) => session.id));
        const processRows = yield* processes.listForSessions(members.map((session) => session.id));
        const liveServices = new Map<string, number>(
          yield* (yield* ServicesRepo).liveCountsForSessions(members.map((session) => session.id)),
        );
        const bySession = new Map<string, Array<(typeof processRows)[number]>>();
        for (const row of processRows) {
          const list = bySession.get(row.sessionId);
          if (list === undefined) bySession.set(row.sessionId, [row]);
          else list.push(row);
        }
        const preReleaseMemory = yield* (yield* SessionCreateActions).preReleaseMemory(worktree.id);
        const commits = checkoutCommits(
          yield* (yield* WorktreesRepo)
            .checkoutsOf(worktree.id)
            .pipe(
              Effect.catchTag("WorktreeNotFoundError", () =>
                Effect.fail(new WorktreeNotFound({ id: params.id })),
              ),
            ),
        );
        return new WorktreeDetail({
          ...(commits === undefined ? {} : { commits }),
          worktree,
          change,
          checkpoints: chain,
          sessions: members,
          preReleaseMemory,
          sessionAnnotations: annotations
            .filter((annotation) => memberIds.has(annotation.sessionId))
            .map(
              (annotation) =>
                new SessionAnnotation({
                  ...annotation,
                  currentAgent: currentAgentProcess(bySession.get(annotation.sessionId) ?? []),
                  liveServices: liveServices.get(annotation.sessionId) ?? 0,
                }),
            ),
        });
      }),
    )
    .handle("previews", ({ params }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const views = yield* (yield* PreviewsRepo)
          .ensureForWorktree(worktree.id)
          .pipe(
            Effect.catchTag("WorktreeNotFoundError", () =>
              Effect.fail(new WorktreeNotFound({ id: params.id })),
            ),
          );
        const { setup } = yield* PreviewSetupConfig;
        const readOnlyPreviews = yield* ReadOnlyPreviews;
        // A list read: a query that failed fails the request.
        // An embed grant (docs/adr/0031) reads only its own session's previews, and those of none,
        // and only its own session's preparation: a sibling session's status, open target,
        // Service and failed preparation never leave the server, and the aggregate below is
        // computed from what it may see.
        const embed = yield* CurrentEmbed;
        const read = yield* describeWorktreePreviews(
          worktree.id,
          views,
          setup,
          embed?.sessionId ?? null,
        ).pipe(Effect.orDie);
        const { unprepared } = read;
        const previews =
          embed === null
            ? read.previews
            : read.previews.filter(
                ({ sessionOf }) => sessionOf === null || sessionOf === embed.sessionId,
              );
        const now = new Date(yield* Clock.currentTimeMillis);
        const described = previews.map(({ view, facts, open, boundTo, serverPreview }) => ({
          ...view,
          status: facts.map((status) => previewStatusLine(status, { now })),
          facts,
          open: open._tag === "Open" ? open.target : null,
          boundTo,
          serverPreview,
        }));
        return {
          previews: described,
          unprepared: unprepared === null ? null : previewStatusLine(unprepared, { now }),
          starting: [...described.flatMap(({ facts }) => facts), unprepared].some(
            (status) => status?._tag === "Starting",
          ),
          routing: setup._tag === "On" ? setup.routing.mode : null,
          frameSite:
            setup._tag === "On"
              ? previewFrameSite(setup.routing, (yield* NetworkConfig).appUrl)
              : null,
          serverPreviews:
            embed === null ? [...readOnlyPreviews.statusesForWorktree(worktree.id)] : [],
        };
      }),
    )
    .handle("remove", ({ params, query }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const worktree = yield* access
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const managesProject = yield* access.manageProject(worktree.projectId).pipe(
          Effect.as(true),
          Effect.catchTag("NotFound", () => Effect.succeed(false)),
        );
        const caller = { userId: (yield* CurrentUser).user.id, managesProject };
        return yield* (yield* Removal).worktree(worktree, caller, query.force === "true");
      }),
    )
    .handle("createSession", ({ params, payload }) =>
      Effect.gen(function* () {
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        const caller = yield* CurrentUser;
        return yield* (yield* SessionStart).createInWorktreeAs(signInOf(caller), worktree, {
          harness: payload.harness,
          label: payload.label,
          autoLand: payload.autoLand,
          ...(payload.placement === undefined ? {} : { placement: payload.placement }),
        });
      }),
    )
    .handle("checkpoint", ({ params, payload }) =>
      Effect.gen(function* () {
        const worktrees = yield* WorktreesRepo;
        const changes = yield* WorktreeChangesRepo;
        const changeActions = yield* ChangeActions;
        const worktree = yield* (yield* ProjectAccess)
          .worktree(params.id)
          .pipe(
            Effect.catchTag("NotFound", () => Effect.fail(new WorktreeNotFound({ id: params.id }))),
          );
        // Snapshot through a conversation: newest live wins, else the change's
        // last contributor — provenance stays honest either way.
        const change = yield* changes.byWorktree(worktree.id);
        const viaSessionId =
          (yield* worktrees.newestLiveSessionId(worktree.id)) ?? change?.sessionId ?? null;
        if (viaSessionId === null) {
          return yield* new StoreFailure({
            message: "No conversation has inhabited this worktree yet — start a session first.",
          });
        }
        return yield* changeActions.checkpointNow(viaSessionId, payload.trigger).pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new WorktreeNotFound({ id: params.id })),
            ProjectNotFoundError: () => Effect.fail(new WorktreeNotFound({ id: params.id })),
            GitError: (error) => Effect.fail(new StoreFailure({ message: error.stderr })),
          }),
          withinCheckpointLimit("The checkpoint"),
        );
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "worktrees">>(),
  Layer.satisfiesErrorType<never>(),
);
