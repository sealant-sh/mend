import {
  ProjectId,
  GitCommandError,
  GitManagerError,
  WS_METHODS,
  type EnvironmentAuthorizationError,
  type GitActionProgressEvent,
  type GitActionProgressPhase,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsCreateRefInput,
  type VcsPullInput,
  type VcsSwitchRefInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsRef,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
} from "@mend/t3-contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { GatedMend } from "./device-gate.ts";
import { makeFanout } from "./fanout.ts";
import type { CwdLocation, PersonHub } from "./hub.ts";
import {
  landingResultOf,
  hasUnlandedWork,
  ONLY_THE_OWNER,
  planOf,
  recordedPullRequestOf,
  remoteStatusOf,
  standingOf,
} from "./landing.ts";
import { MEND_RESPONSE_DEADLINE, type MendBranch } from "./mend-client.ts";
import type { MendChangeLandings } from "./mend-workbench.ts";
import { refusalOf } from "./rpc-scopes.ts";
import { isHarnessOwnModel } from "./server-config.ts";
import type { BearerSession } from "./state.ts";

/**
 * A thread's VCS status for t3code's branch toolbar and git panel (ADR 0012, phase 2: VCS status),
 * from the change Mend keeps for the thread's worktree, read as the person.
 *
 * - The ref is the session's branch; the project's root is its default branch.
 * - Mend's change is the worktree against its base, committed or not, which is t3code's
 *   `branchChanges`: those totals (`GET /api/changes/:id/stats`).
 * - Mend has no read of the worktree's HEAD, index or uncommitted files, and t3code says "Worktree
 *   is clean" when `hasWorkingTreeChanges` is false: it is true while the change holds work no
 *   landing took (`hasUnlandedWork`), and false where there is no change. `workingTree` stays
 *   empty.
 * - The remote half comes from the change's landing record (`GET /api/changes/:id/landings`,
 *   `landing.ts`). It says the branch a landing pushed, whether anything may be new since, and
 *   the pull request as GitHub last reported it. A refresh the person asks for has Mend ask
 *   GitHub about that pull request first. The project's root has none.
 *
 * The stream sends a snapshot, then each half again when it moved: whenever any thread in the
 * worktree changes in the shell (every session there adds to its one change), a thread goes, a git
 * action here ends, and every fifteen seconds besides, as a change can move without its threads
 * changing. Reads come at most once a second, however busy the worktree: a burst is one read at
 * the end of its second, never put off while the burst lasts. `vcs.refreshStatus` sends what it
 * read down the socket's streams of that `cwd` at once: t3code drops the call's answer and waits
 * for the stream.
 *
 * A socket reads one `cwd`'s status one read at a time, and every ask joins the next read to start
 * after it: a burst of refreshes is at most two reads, and a stream never shows an older read after
 * a newer one. A read that fails, or has no complete answer within Mend's deadline, fails every ask
 * it covers; an ask made after it reads again.
 *
 * The git panel's push and "create PR" land the change through Mend (`runStackedAction`).
 */

/** At most one read of a worktree's status this often while it keeps changing. */
export const VCS_REFRESH_MS = 1_000;
/** How often a watched status is read with nothing in the shell to say it moved. */
export const VCS_POLL = "15 seconds";
/** At most one ask of GitHub about a pull request this often, when the person refreshes. */
export const PULL_REQUEST_REFRESH_MS = 60_000;

type VcsActionError = GitManagerError | EnvironmentAuthorizationError;

const EMPTY_TREE = { files: [], insertions: 0, deletions: 0 } as const;

export const localStatusOf = (
  location: CwdLocation,
  stats: { readonly files: number; readonly additions: number; readonly deletions: number } | null,
): VcsStatusLocalResult => ({
  isRepo: true,
  hasPrimaryRemote: location.hasOrigin,
  isDefaultRef: location.branch === location.defaultBranch,
  refName: location.branch.trim().length > 0 ? location.branch : null,
  hasWorkingTreeChanges: stats !== null && stats.files > 0,
  workingTree: EMPTY_TREE,
  ...(location.sessionId === null
    ? {}
    : {
        branchChanges: {
          baseRef:
            location.baseRef !== null && location.baseRef.trim().length > 0
              ? location.baseRef
              : null,
          insertions: stats?.additions ?? 0,
          deletions: stats?.deletions ?? 0,
        },
      }),
});

/** A page of refs when t3code asks for no limit: what t3code's own server answers. */
export const REFS_DEFAULT_LIMIT = 100;

/**
 * The refs at `cwd` for t3code's branch picker, from what Mend reports and nothing invented
 * (review R648-1): the project's branches as its store holds them (`GET /api/projects/:id/
 * branches`, including named branches observed in worktree captures), each marked default as Mend marks it, and a thread's own
 * branch, current in its worktree, from Mend's session. No remote refs: Mend lists none.
 */
export const refsAt = (
  location: CwdLocation,
  cwd: string,
  branches: ReadonlyArray<MendBranch>,
  request: Pick<VcsListRefsInput, "query" | "refKind">,
): ReadonlyArray<VcsRef> => {
  if (request.refKind === "remote") return [];
  const refs: Array<VcsRef> = branches.map((branch) => ({
    name: branch.name,
    current: location.sessionId === null && branch.isDefault,
    isDefault: branch.isDefault,
    // The project's root is Mend's bare store, which t3code must never take for a checkout.
    worktreePath: null,
  }));
  if (location.sessionId !== null && location.branch.trim().length > 0) {
    const own = refs.findIndex((ref) => ref.name === location.branch);
    const thread = { name: location.branch, current: true, worktreePath: cwd } as const;
    if (own === -1) refs.unshift({ ...thread, isDefault: false });
    else refs[own] = { ...thread, isDefault: refs[own]?.isDefault ?? false };
  }
  const query = request.query?.toLowerCase();
  return refs.filter(
    (ref) =>
      ref.name.trim().length > 0 && (query === undefined || ref.name.toLowerCase().includes(query)),
  );
};

/**
 * A page of `refs` as t3code's own server answers one (review R648-2): from `cursor`, at most
 * `limit`, the next cursor while any are left, and the count of every ref the query matched.
 */
export const pageOf = (
  refs: ReadonlyArray<VcsRef>,
  request: Pick<VcsListRefsInput, "cursor" | "limit">,
) => {
  const cursor = request.cursor ?? 0;
  const page = refs.slice(cursor, cursor + (request.limit ?? REFS_DEFAULT_LIMIT));
  const next = cursor + page.length;
  return { refs: page, nextCursor: next < refs.length ? next : null, totalCount: refs.length };
};

/** `vcs.listRefs` fails as t3code's git commands do; Mend runs no git command for it. */
const refsFailed = (cwd: string) => (detail: string) =>
  new GitCommandError({ operation: "vcs.listRefs", command: "", cwd, detail });

const failed = (operation: string, cwd: string) => (detail: string) =>
  new GitManagerError({ operation, cwd, detail });

/** One read of a `cwd`'s status; `seq` counts the asks it answers, so a later read is higher. */
interface StatusRead {
  readonly cwd: string;
  readonly seq: number;
  readonly location: CwdLocation;
  readonly local: VcsStatusLocalResult;
  /** Null at the project's root, which has no landing record. */
  readonly remote: VcsStatusRemoteResult | null;
}

interface Reader {
  readonly lock: Semaphore.Semaphore;
  asked: number;
  /** Whether an ask the next read covers is the person's refresh, which asks GitHub first. */
  refresh: boolean;
  /** The last read to finish, failed or not, and the asks up to `seq` it answers. */
  last: { readonly seq: number; readonly outcome: Exit.Exit<StatusRead, GitManagerError> } | null;
}

const refusedByRule = (message: string) => refusalOf(WS_METHODS.gitRunStackedAction, message);

/** Why a git action at the project's root is refused. */
export const PROJECT_ROOT_HAS_NO_CHANGE =
  "Mend lands a thread's change. The project's root has none.";

const NO_REMOTE: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const NOWHERE = "No Mend thread or project of yours works there.";

export const makeVcsHandlers = (input: {
  readonly hub: PersonHub;
  readonly mend: GatedMend;
  readonly session: BearerSession;
  /** This socket's nudges: a VCS call that moved a worktree tells its status streams. */
  readonly nudges: PubSub.PubSub<string>;
}) => {
  const { hub, mend, session, nudges } = input;
  const reads = makeFanout<StatusRead>();
  const readers = new Map<string, Reader>();
  const nudge = (cwd: string) => PubSub.publish(nudges, cwd).pipe(Effect.asVoid);

  /** When this socket last asked GitHub about each landing's pull request, by landing id. */
  const observedAt = new Map<string, number>();

  /**
   * The change's landing record, its pull request asked of GitHub first when the person refreshed
   * and the change is theirs. That is at most once a minute per pull request, and never for one
   * merged, which cannot change. A refresh that fails leaves the last observation standing.
   */
  const observe = (view: MendChangeLandings) =>
    Effect.gen(function* () {
      const recorded = recordedPullRequestOf(view);
      if (!view.land || recorded === null || recorded.state === "merged") return view;
      const now = yield* Clock.currentTimeMillis;
      const last = observedAt.get(recorded.landingId);
      if (last !== undefined && now - last < PULL_REQUEST_REFRESH_MS) return view;
      observedAt.set(recorded.landingId, now);
      return yield* mend.refreshLanding(session.deviceToken, recorded.landingId).pipe(
        Effect.map(
          (refreshed): MendChangeLandings => ({
            ...view,
            landings: view.landings.map((landing) =>
              landing.id === refreshed.id ? refreshed : landing,
            ),
          }),
        ),
        Effect.orElseSucceed(() => view),
      );
    });

  /** Where `cwd` is, and both halves of its status now. The root has no remote half. */
  const readStatus = (operation: string, cwd: string, refreshed: boolean) =>
    Effect.gen(function* () {
      const fail = failed(operation, cwd);
      const location = yield* hub
        .locationOf(cwd)
        .pipe(Effect.mapError((error) => fail(error.message)));
      if (location === null) return yield* fail(NOWHERE);
      const { changeId } = location;
      if (changeId === null) {
        return {
          location,
          local: localStatusOf(location, null),
          remote: location.sessionId === null ? null : NO_REMOTE,
        };
      }
      const [stats, landings, working] = yield* Effect.all(
        [
          mend.changeStats(session.deviceToken, changeId),
          mend
            .changeLandings(session.deviceToken, changeId)
            .pipe(Effect.flatMap((view) => (refreshed ? observe(view) : Effect.succeed(view)))),
          location.worktreeId === null
            ? Effect.succeed(null)
            : mend
                .worktreeGitStatus(session.deviceToken, location.worktreeId)
                .pipe(Effect.catchTag("MendNotFound", () => Effect.succeed(null))),
        ],
        { concurrency: 2 },
      ).pipe(Effect.mapError((error) => fail(error.message)));
      return {
        location,
        local: {
          ...localStatusOf(location, stats),
          hasWorkingTreeChanges: hasUnlandedWork(landings, stats.files),
          ...(working === null
            ? {}
            : {
                hasWorkingTreeChanges: working.dirty,
                workingTree: {
                  rootPath: cwd,
                  files: working.files,
                  insertions: working.insertions,
                  deletions: working.deletions,
                },
              }),
        },
        remote: remoteStatusOf(standingOf(landings, stats.files), location),
      };
    });

  /**
   * `cwd`'s status from a read that started after this ask, shared with every ask meanwhile. The
   * read asks GitHub first when any ask it covers is a refresh.
   */
  const statusAt = (operation: string, cwd: string, refreshed = false) =>
    Effect.suspend(() => {
      const reader = readers.get(cwd) ?? {
        lock: Semaphore.makeUnsafe(1),
        asked: 0,
        refresh: false,
        last: null,
      };
      readers.set(cwd, reader);
      const ask = ++reader.asked;
      if (refreshed) reader.refresh = true;
      return reader.lock.withPermits(1)(
        Effect.gen(function* () {
          if (reader.last !== null && reader.last.seq >= ask) return yield* reader.last.outcome;
          const seq = reader.asked;
          const refresh = reader.refresh;
          reader.refresh = false;
          // The lock is held for the whole read, so the whole read is bounded, body included: a
          // Mend that sends its headers and stalls in the body must not hold every ask behind it.
          const outcome = yield* readStatus(operation, cwd, refresh).pipe(
            Effect.map((status): StatusRead => ({ cwd, seq, ...status })),
            Effect.timeoutOrElse({
              duration: MEND_RESPONSE_DEADLINE,
              orElse: () =>
                Effect.fail(
                  failed(operation, cwd)(`Mend did not answer within ${MEND_RESPONSE_DEADLINE}.`),
                ),
            }),
            Effect.exit,
          );
          // A read its asker cancelled answers no one: the asks it covered read again.
          if (Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause)) {
            if (refresh) reader.refresh = true;
            return yield* outcome;
          }
          reader.last = { seq, outcome };
          if (Exit.isSuccess(outcome)) yield* reads.publish([outcome.value]);
          return yield* outcome;
        }),
      );
    });

  const refreshStatus = (request: VcsStatusInput) =>
    statusAt("vcs.refreshStatus", request.cwd, true).pipe(
      Effect.map(({ local, remote }): VcsStatusResult => ({ ...local, ...(remote ?? NO_REMOTE) })),
    );

  const subscribeStatus = (
    request: VcsStatusInput,
  ): Stream.Stream<VcsStatusStreamEvent, GitManagerError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const operation = "subscribeVcsStatus";
        // Subscribed before the first read: a change while it reads is not missed.
        const shell = yield* hub
          .subscribeShell(undefined)
          .pipe(Effect.mapError((error) => failed(operation, request.cwd)(error.message)));
        const read = yield* reads.subscribe((entry) => entry.cwd === request.cwd);
        const nudged = yield* PubSub.subscribe(nudges);
        const first = yield* statusAt(operation, request.cwd);
        const snapshot: VcsStatusStreamEvent = {
          _tag: "snapshot",
          local: first.local,
          remote: first.remote,
        };
        if (first.location.sessionId === null) {
          return Stream.make(snapshot).pipe(Stream.concat(Stream.never));
        }
        let seq = first.seq;
        let lastLocal = JSON.stringify(first.local);
        let lastRemote = JSON.stringify(first.remote);
        // Any session of the worktree moving its one change, or a thread going (the one the
        // first read found may be gone, and another in the worktree read instead).
        const moved = shell.changes.pipe(
          Stream.filter(
            (delta) =>
              (delta.kind === "thread.updated" && delta.thread.worktreePath === request.cwd) ||
              delta.kind === "thread.removed",
          ),
          Stream.map(() => undefined),
          Stream.merge(
            Stream.fromSubscription(nudged).pipe(
              Stream.filter((cwd) => cwd === request.cwd),
              Stream.map(() => undefined),
            ),
          ),
        );
        const asks = Stream.merge(moved, Stream.tick(VCS_POLL).pipe(Stream.drop(1))).pipe(
          Stream.groupedWithin(Number.MAX_SAFE_INTEGER, VCS_REFRESH_MS),
          // What it reads comes down `read`; one that fails leaves the last status standing.
          Stream.mapEffect(() =>
            statusAt(operation, request.cwd).pipe(
              Effect.ignore({ log: "Warn", message: "vcs: status at failed; skipped" }),
            ),
          ),
          Stream.drain,
        );
        const updates = Stream.merge(read, asks).pipe(
          Stream.filter((entry) => {
            if (entry.seq <= seq) return false;
            seq = entry.seq;
            return true;
          }),
          Stream.flatMap((status) => {
            const events: Array<VcsStatusStreamEvent> = [];
            const local = JSON.stringify(status.local);
            if (local !== lastLocal) {
              lastLocal = local;
              events.push({ _tag: "localUpdated", local: status.local });
            }
            const remote = JSON.stringify(status.remote);
            if (remote !== lastRemote) {
              lastRemote = remote;
              events.push({ _tag: "remoteUpdated", remote: status.remote });
            }
            return Stream.fromIterable(events);
          }),
          Stream.mapError((error) => failed(operation, request.cwd)(error.message)),
        );
        return Stream.make(snapshot).pipe(Stream.concat(updates));
      }),
    );

  const listRefs = (request: VcsListRefsInput) =>
    Effect.gen(function* () {
      const location = yield* hub
        .locationOf(request.cwd)
        .pipe(Effect.mapError((error) => refsFailed(request.cwd)(error.message)));
      if (location === null) {
        return yield* refsFailed(request.cwd)(NOWHERE);
      }
      const refs = yield* Effect.gen(function* () {
        if (location.worktreeId === null) {
          const branches = yield* mend.projectBranches(session.deviceToken, location.projectId);
          return refsAt(location, request.cwd, branches, request);
        }
        const branches = yield* mend.worktreeBranches(session.deviceToken, location.worktreeId);
        const query = request.query?.toLowerCase();
        return branches
          .filter(
            (ref) =>
              (request.refKind === undefined ||
                request.refKind === "all" ||
                (request.refKind === "remote") === ref.isRemote) &&
              (query === undefined || ref.name.toLowerCase().includes(query)),
          )
          .map(
            (ref): VcsRef => ({
              name: ref.name,
              current: ref.current,
              isDefault:
                ref.name ===
                (ref.isRemote ? `origin/${location.defaultBranch}` : location.defaultBranch),
              worktreePath: ref.current ? request.cwd : null,
              isRemote: ref.isRemote,
              ...(ref.isRemote ? { remoteName: ref.name.split("/")[0] } : {}),
              ...(ref.upstreamRef === null ? {} : { upstreamRef: ref.upstreamRef }),
            }),
          )
          .toSorted(
            (a, b) => (a.current ? 0 : a.isDefault ? 1 : 2) - (b.current ? 0 : b.isDefault ? 1 : 2),
          );
      }).pipe(Effect.mapError((error) => refsFailed(request.cwd)(error.message)));
      return {
        ...pageOf(refs, request),
        isRepo: true,
        hasPrimaryRemote: location.hasOrigin,
      } satisfies VcsListRefsResult;
    });

  /**
   * Standalone commits use the owner's workspace. Push and "create PR" use Mend's landing;
   * selections and custom messages for those stacked actions still refuse before publication.
   */
  const runStackedAction = (
    request: GitRunStackedActionInput,
  ): Stream.Stream<GitActionProgressEvent, VcsActionError> => {
    const operation = WS_METHODS.gitRunStackedAction;
    const fail = failed(operation, request.cwd);
    const base = { actionId: request.actionId, cwd: request.cwd, action: request.action };
    return Stream.unwrap(
      Effect.gen(function* () {
        const location = yield* hub
          .locationOf(request.cwd)
          .pipe(Effect.mapError((error) => fail(error.message)));
        if (location === null) return yield* fail(NOWHERE);
        if (location.sessionId === null) return yield* refusedByRule(PROJECT_ROOT_HAS_NO_CHANGE);
        const plan = planOf(request);
        if (plan._tag === "refused") return yield* refusedByRule(plan.text);
        if (location.changeId === null) {
          return yield* fail("This thread's worktree holds no change yet.");
        }
        const view = yield* mend
          .changeLandings(session.deviceToken, location.changeId)
          .pipe(Effect.mapError((error) => fail(error.message)));
        if (!view.land) return yield* refusedByRule(ONLY_THE_OWNER);
        const known = recordedPullRequestOf(view);
        // As t3code's own server ends a failed action, with its phase and words first.
        const failedAt = (
          phase: GitActionProgressPhase,
          error: VcsActionError,
        ): Stream.Stream<GitActionProgressEvent, VcsActionError> => {
          const ended: GitActionProgressEvent = {
            ...base,
            kind: "action_failed",
            phase,
            message: error.message,
          };
          return Stream.make(ended).pipe(Stream.concat(Stream.fail(error)));
        };
        if (request.action === "commit") {
          if (location.worktreeId === null) return yield* fail(NOWHERE);
          const writer = yield* Effect.gen(function* () {
            if (request.commitMessage?.trim()) return undefined;
            const settings = (yield* hub.settings(session)).settings;
            const project = settings.projectSettingsOverrides[ProjectId.make(location.projectId)];
            const sourceWriter =
              project?.sourceControlWriterModelSelection === undefined
                ? settings.sourceControlWriterModelSelection
                : project.sourceControlWriterModelSelection;
            const selected =
              sourceWriter ??
              project?.textGenerationModelSelection ??
              settings.textGenerationModelSelection;
            const provider =
              selected.instanceId === "codex"
                ? ("codex" as const)
                : selected.instanceId === "claudeAgent"
                  ? ("claude" as const)
                  : selected.instanceId === "antigravity"
                    ? ("antigravity" as const)
                    : null;
            if (provider === null)
              return yield* fail(
                "Choose a Claude, Codex or Antigravity model to write the commit message.",
              );
            // SDK InferenceRespondOptions accepts the model, but no effort or service-tier options.
            // Use the selected model, including T3's default low-effort selection. PLATFORM-FEEDBACK.md.
            const style = project?.sourceControlWritingStyle ?? settings.sourceControlWritingStyle;
            const instructions =
              typeof style === "string"
                ? style
                : style.mode === "custom"
                  ? style.customInstructions
                  : style.mode === "conventional_commits"
                    ? "Use Conventional Commits syntax."
                    : "Follow the repository's commit conventions.";
            return {
              provider,
              ...(isHarnessOwnModel(provider, selected.model) ? {} : { model: selected.model }),
              instructions,
            };
          }).pipe(Effect.mapError((error) => fail(error.message)));
          const committed = mend
            .commitWorktree(session.deviceToken, location.worktreeId, {
              ...(request.commitMessage === undefined ? {} : { message: request.commitMessage }),
              ...(request.filePaths === undefined ? {} : { filePaths: request.filePaths }),
              ...(writer === undefined ? {} : { writer }),
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "MendCommandRefused" && error.tag === "WorktreeGitRefused"
                  ? refusedByRule(error.message)
                  : fail(error.message),
              ),
              Effect.result,
            );
          const starting: ReadonlyArray<GitActionProgressEvent> = [
            { ...base, kind: "action_started", phases: ["commit"] },
            {
              ...base,
              kind: "phase_started",
              phase: "commit",
              label: !request.commitMessage?.trim()
                ? "Generating commit message..."
                : "Committing...",
            },
          ];
          return Stream.fromIterable(starting).pipe(
            Stream.concat(
              Stream.unwrap(
                Effect.map(committed, (outcome) => {
                  if (Result.isFailure(outcome)) return failedAt("commit", outcome.failure);
                  const commit = outcome.success;
                  const result: GitRunStackedActionResult = {
                    action: request.action,
                    branch: { status: "skipped_not_requested" },
                    commit,
                    push: { status: "skipped_not_requested" },
                    pr: { status: "skipped_not_requested" },
                    toast: {
                      title:
                        commit.status === "created"
                          ? `Committed ${commit.commitSha.slice(0, 7)}`
                          : "No changes to commit",
                      description:
                        commit.status === "created" ? commit.subject : "The worktree is clean.",
                      cta: { kind: "none" },
                    },
                  };
                  const ended: GitActionProgressEvent = {
                    ...base,
                    kind: "action_finished",
                    result,
                  };
                  return Stream.make(ended);
                }),
              ),
            ),
          );
        }
        const landed = mend
          .land(session.deviceToken, view.sessionId ?? location.sessionId, {
            pullRequest: plan.pullRequest,
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "MendCommandRefused" && error.tag === "LandingNotAllowed"
                ? refusedByRule(error.message)
                : fail(error.message),
            ),
            Effect.map((report) => landingResultOf(request.action, report, location, known)),
            Effect.result,
          );
        const started: ReadonlyArray<GitActionProgressEvent> = [
          { ...base, kind: "action_started", phases: plan.phases },
          { ...base, kind: "phase_started", phase: "push", label: "Landing with Mend..." },
        ];
        return Stream.fromIterable(started).pipe(
          Stream.concat(
            Stream.unwrap(
              landed.pipe(
                Effect.map((outcome): Stream.Stream<GitActionProgressEvent, VcsActionError> => {
                  if (Result.isFailure(outcome)) return failedAt("push", outcome.failure);
                  const result = outcome.success;
                  if (result._tag === "failed") return failedAt(result.phase, fail(result.detail));
                  const finished: GitActionProgressEvent = {
                    ...base,
                    kind: "action_finished",
                    result: result.result,
                  };
                  return Stream.make(finished);
                }),
              ),
            ),
          ),
        );
      }),
    ).pipe(Stream.ensuring(nudge(request.cwd)));
  };

  const branchAction = (
    request: VcsCreateRefInput | VcsSwitchRefInput,
    kind: "create" | "switch",
  ) =>
    Effect.gen(function* () {
      const operation = kind === "create" ? WS_METHODS.vcsCreateRef : WS_METHODS.vcsSwitchRef;
      const fail = (detail: string) =>
        new GitCommandError({ operation, cwd: request.cwd, command: "", detail });
      const location = yield* hub
        .locationOf(request.cwd)
        .pipe(Effect.mapError((error) => fail(error.message)));
      if (location?.worktreeId == null)
        return yield* fail("Choose a conversation worktree before changing its branch.");
      const result = yield* mend
        .changeWorktreeBranch(
          session.deviceToken,
          location.worktreeId,
          kind === "switch"
            ? { kind, refName: request.refName }
            : {
                kind,
                refName: request.refName,
                switchRef: "switchRef" in request && request.switchRef === true,
              },
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new GitCommandError({
                operation,
                cwd: request.cwd,
                command: "",
                detail: error.message,
              }),
          ),
        );
      yield* nudge(request.cwd);
      return result;
    });
  const createRef = (request: VcsCreateRefInput) =>
    branchAction(request, "create").pipe(Effect.map((result) => ({ refName: result.refName })));
  const switchRef = (request: VcsSwitchRefInput) =>
    branchAction(request, "switch").pipe(Effect.map((result) => ({ refName: result.branch })));

  const pull = (request: VcsPullInput) =>
    Effect.gen(function* () {
      const fail = (detail: string) =>
        new GitCommandError({
          operation: WS_METHODS.vcsPull,
          cwd: request.cwd,
          command: "git pull --ff-only",
          detail,
        });
      const location = yield* hub
        .locationOf(request.cwd)
        .pipe(Effect.mapError((error) => fail(error.message)));
      if (location?.sessionId == null || location.worktreeId === null)
        return yield* fail("Open a conversation in a worktree before pulling.");
      const result = yield* mend
        .pullWorktree(session.deviceToken, location.worktreeId)
        .pipe(Effect.mapError((error) => fail(error.message)));
      yield* nudge(request.cwd);
      return result;
    });

  return { listRefs, refreshStatus, runStackedAction, subscribeStatus, createRef, switchRef, pull };
};
