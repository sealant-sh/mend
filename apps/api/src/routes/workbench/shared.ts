import { StoreFailure, ObservationStamp, CurrentUser } from "@mend/api-contracts";
import { ImportedConversationsRepo, SessionExecutorsRepo } from "@mend/db";
import type { SessionId, ProjectId, WorktreeId } from "@mend/domain";
import {
  PROJECT_NAME_PATTERN,
  type Project,
  type ProjectRepository,
  Session,
  type SessionStatus,
  type GitAuthMode,
} from "@mend/domain/workbench";
import { JobRunner } from "@mend/jobs";
import {
  detectInstall,
  type WorktreeReadError,
  type ReadStamp,
  stampLabel,
  DotfilesResolveError,
  MaintenanceActions,
  LaunchActions,
  ResourceStatusReads,
} from "@mend/sessions";
import {
  SourcePolicy,
  type GitRemoteOperation,
  type GitError,
  describeGitRemoteFailure,
  preparedRemoteEnvironment,
  AgentBridge,
  MendKeys,
  SecretCipher,
  StoreReads,
} from "@mend/store";
import { Effect } from "effect";

import { ProjectAccess } from "../../access.ts";
import { LIVE_STATES } from "../../live-states.ts";

/** What more than one of the workbench's handler groups reads. */

/**
 * Directory-, mount-, and shell-safe store names (projects and references
 * both become store directories); the leading [a-z0-9] also keeps the store's
 * `_references/` dir collision-free.
 */
export const STORE_NAME = PROJECT_NAME_PATTERN;

/**
 * A settled session whose launch verb is under way reads `starting`
 * (`SessionEngine.launchUnderWay`). A resume keeps the row settled until its agent runs; read
 * as it is, a phone kept offering Resume while the resume set up a machine, and each tap started
 * another (alpha 2026-09-30, 523ce2cb).
 */
export const asLaunching =
  (launchUnderWay: (sessionId: SessionId) => boolean) =>
  (session: Session): Session =>
    session.settledAt !== null && launchUnderWay(session.id)
      ? new Session({ ...session, status: "starting", settledAt: null })
      : session;

/** A worktree read that could not be served — the observed reason, in the read's own words. */
export const readFailure = (error: WorktreeReadError): StoreFailure =>
  new StoreFailure({
    message:
      error._tag === "GitError"
        ? error.stderr === ""
          ? "git could not read the worktree"
          : error.stderr
        : error._tag === "WorktreeNotCapturedError"
          ? error.message
          : error._tag === "ProjectNotFoundError"
            ? `project ${error.projectId} not found`
            : `worktree ${error.id} not found`,
  });

/** The stamp every change read carries (ADR-0002 "Review"): where the bytes were observed. */
export const observationOf = (stamp: ReadStamp, state: "claimed" | "observed" = "observed") =>
  new ObservationStamp({
    state,
    source: stamp.source,
    captureN: stamp.captureN,
    captureId: stamp.captureId,
    seq: stamp.seq,
    partial: stamp.partial,
    observedAt: stamp.observedAt,
    label: state === "claimed" ? `claimed at capture ${stamp.captureN ?? "?"}` : stampLabel(stamp),
  });

/**
 * Refuse a git remote Mend may not reach for this caller (docs/adr/0003, "Multi mode gate"), before
 * any clone or fetch. The message names the rule, never the addresses a host resolved to.
 */
export const reachableSource = <E>(source: string, toError: (message: string) => E) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const isOperator = yield* (yield* ProjectAccess).isOperator(caller.user.id);
    const policy = yield* SourcePolicy;
    yield* policy
      .check(source, { isOperator })
      .pipe(Effect.mapError((refused) => toError(refused.message)));
    // The git that runs next dials the address just checked (DNS rebinding).
    return (operation: Extract<GitRemoteOperation, { direction: "clone" }>) =>
      policy.prepare(source, { isOperator }, operation).pipe(
        Effect.map((cleared) => cleared.pinnedEnv(operation.env)),
        Effect.mapError((refused) => new DotfilesResolveError({ message: refused.message })),
      );
  });

/** The session rows returned by project detail and the number omitted from that response. */
interface ProjectSessionVisibility<SessionRow> {
  /** Sessions visible to this project detail request. */
  readonly sessions: ReadonlyArray<SessionRow>;
  /** Ended sessions omitted because Mend captured no transcript. */
  readonly hiddenEndedSessions: number;
}

/** Not ended: live, or `stopping` — its workspace still saving, or kept because it could not. */
const notEnded = (status: SessionStatus): boolean =>
  LIVE_STATES.has(status) || status === "stopping";

/**
 * Apply project detail's transcript filter and report how many ended sessions it omitted.
 * Sessions not ended (`notEnded`) and sessions whose transcript state is still unknown always
 * remain visible.
 */
export const projectSessionVisibility = <
  SessionRow extends {
    readonly status: SessionStatus;
    readonly hasTranscript: boolean | null;
    readonly importedPermissionMode?: string;
  },
>(
  sessions: ReadonlyArray<SessionRow>,
  includeDeadEnds: boolean,
): ProjectSessionVisibility<SessionRow> => {
  if (includeDeadEnds) return { sessions, hiddenEndedSessions: 0 };

  const visible = sessions.filter(
    (session) =>
      notEnded(session.status) ||
      session.hasTranscript !== false ||
      session.importedPermissionMode !== undefined,
  );
  return { sessions: visible, hiddenEndedSessions: sessions.length - visible.length };
};

/**
 * Fingerprint-mutating handlers rewarm the project's hot pool: workspaces are created from these
 * inputs, so stale ready entries drain and rebuild. Coalesced and fire-and-forget in the engine —
 * the mutation's response never waits on a container.
 */
export const rewarmHotSessions = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const maintenanceActions = yield* MaintenanceActions;
    yield* maintenanceActions.reconcileHotSessions(projectId);
  });

/**
 * A remote git failure as a `StoreFailure`: a readable sentence when the
 * stderr matched a known ssh/auth shape (docs/GIT-ACCESS.md — permission
 * denied, unknown host key, timeout), the stderr verbatim when it didn't.
 */
export const readableGitFailure = (
  error: GitError,
  mode: GitAuthMode,
  remote: string | null = null,
): StoreFailure => {
  if (error.stderr === "") return new StoreFailure({ message: String(error) });
  const described = describeGitRemoteFailure(error.stderr, mode, { remote });
  return new StoreFailure({ message: described ?? error.stderr });
};

/**
 * The resolved env for a remote git op under `mode`, as the HTTP surface
 * reports refusals: the shared seam's typed errors become one StoreFailure
 * with the same readable lines as before (a hung clone would be worse than
 * an honest no).
 */
export const remoteEnvFor = (mode: GitAuthMode, userId: string | null, source: string | null) =>
  Effect.gen(function* () {
    const policy = yield* SourcePolicy;
    const caller = yield* CurrentUser;
    const isOperator = yield* (yield* ProjectAccess).isOperator(caller.user.id);
    if (source !== null)
      yield* policy
        .check(source, { isOperator })
        .pipe(Effect.mapError((refused) => new StoreFailure({ message: refused.message })));
    return yield* preparedRemoteEnvironment({
      policy,
      source,
      actor: { isOperator },
      mode,
      userId,
    });
  });

/**
 * Attribute a bridge-signed op while it runs, so the share CLI of `userId`'s
 * bridge can print what asked for the signature. Non-bridge modes pass through
 * untouched.
 */
export const withSignerContext = <A, E, R>(
  mode: GitAuthMode,
  userId: string,
  description: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | AgentBridge> =>
  mode === "bridge"
    ? Effect.gen(function* () {
        const bridge = yield* AgentBridge;
        const end = yield* bridge.begin(userId, description);
        return yield* effect.pipe(Effect.ensuring(Effect.sync(() => end())));
      })
    : effect;

/** Seal a secret value with the machine key; a cipher failure is a server fault, not a 4xx. */
export const sealSecret = (value: string) =>
  Effect.gen(function* () {
    const cipher = yield* SecretCipher;
    return yield* cipher.encrypt(value).pipe(Effect.catchTag("SecretCipherError", Effect.die));
  });

/**
 * How a read words resource lines: `list` from Mend's rows and one sealant observation per project
 * (a list of sessions, where reading every worktree's `mend.toml` meant a capture restore or a
 * workspace exec per worktree); `full` reads the file too (one session's own view); `none` leaves
 * them out (a client that reads them on their own, `GET /sessions/:id/resource-status`).
 */
export type ResourceLines = "list" | "full" | "none";

/**
 * Which of `sessions` wait for their first message over an imported conversation
 * (`Session.importedConversationWaiting`): one read by the imported conversations' key. None while
 * a launch of the session is under way, so a session its first message is starting reads as
 * starting, not as still waiting. A session that settled before any agent took the conversation (a
 * first message refused for a missing login, a stop) still waits: nothing ran, and its first
 * message, launched over that settled attempt, is the only way its conversation carries on.
 */
export const importedFactsOf = (sessions: ReadonlyArray<Session>) =>
  Effect.gen(function* () {
    const undelivered = yield* (yield* ImportedConversationsRepo).undeliveredAmong(
      sessions.map((session) => session.id),
    );
    const launchActions = yield* LaunchActions;
    return (session: Session) => {
      const mode = undelivered.get(session.id);
      return mode === undefined
        ? { importedConversationWaiting: false }
        : {
            importedConversationWaiting: !launchActions.launchUnderWay(session.id),
            importedPermissionMode: mode ?? ("bypass" as const),
          };
    };
  });

/**
 * Resource status lines for each worktree, and who launched each session's executor
 * (`Session.workspaceLauncherUserId`): the only person
 * Remote-SSH admits into it, in either harness layout. The view reads compute it in their own
 * statement; every other read that hands sessions out (the plain reads, retained additions) gets it
 * here, in one batched read, so a client never sees null for a launcher Mend knows.
 */
export const withWorkspaceFacts = (rows: ReadonlyArray<Session>, lines: ResourceLines) =>
  Effect.gen(function* () {
    const missing = [
      ...new Set(
        rows.flatMap((row) =>
          row.workspaceLauncherUserId === null && row.sealantWorkspaceId !== null
            ? [row.sealantWorkspaceId]
            : [],
        ),
      ),
    ];
    const status = yield* ResourceStatusReads;
    const resourceLines = new Map<WorktreeId, ReadonlyArray<string>>();
    const byProject = new Map<ProjectId, Set<WorktreeId>>();
    for (const row of rows) {
      let worktrees = byProject.get(row.projectId);
      if (worktrees === undefined) {
        worktrees = new Set();
        byProject.set(row.projectId, worktrees);
      }
      worktrees.add(row.worktreeId);
    }
    const facts =
      lines === "none"
        ? []
        : yield* Effect.forEach(
            byProject,
            ([projectId, worktreeIds]) =>
              status.forWorktrees(projectId, [...worktreeIds], { files: lines === "full" }),
            { concurrency: 4 },
          );
    for (const project of facts) {
      for (const [worktreeId, statuses] of project) {
        resourceLines.set(
          worktreeId,
          statuses.map((each) => each.statusLine),
        );
      }
    }
    const launchers =
      missing.length === 0
        ? new Map<string, string>()
        : yield* (yield* SessionExecutorsRepo).launchersOf(missing);
    const importedFacts = yield* importedFactsOf(rows);
    return rows.map((row) => {
      const launcher =
        row.workspaceLauncherUserId === null && row.sealantWorkspaceId !== null
          ? launchers.get(row.sealantWorkspaceId)
          : undefined;
      return new Session({
        ...row,
        workspaceLauncherUserId: launcher ?? row.workspaceLauncherUserId,
        resourceStatusLines: resourceLines.get(row.worktreeId) ?? [],
        ...importedFacts(row),
      });
    });
  });

/** A repository's default branch lists at most this many root files when its lockfile is looked for. */
const ROOT_LISTING_LIMIT = 20_000;

/**
 * The install command a repository's lockfile asks for, and the ref it was read from: the one a
 * launch bases on (`resolveBase`), origin's branch as last fetched, else the local one. A read
 * never fetches; null when the store could not be read.
 */
export const detectInstallIn = Effect.fnUntraced(function* (
  repository: Pick<ProjectRepository, "storePath" | "defaultBranch">,
) {
  const storeReads = yield* StoreReads;
  const branch = repository.defaultBranch;
  const read = (ref: string, shown: string) =>
    storeReads
      .listTopLevel(repository.storePath, ref, ROOT_LISTING_LIMIT)
      .pipe(Effect.map((listing) => ({ ref: shown, detected: detectInstall(listing.files) })));
  return yield* read(`refs/remotes/origin/${branch}`, `origin/${branch}`).pipe(
    Effect.catch(() => read(branch, branch)),
    Effect.catch(() => Effect.succeed(null)),
  );
});

/**
 * Fills the project's shared dependency cache in the background: only the install Mend controls
 * feeds it (ADR-0002 decision 9). The key dedups a run already queued.
 */
export const queueInstall = Effect.fnUntraced(function* (
  project: Pick<Project, "id" | "updatedAt">,
) {
  const caller = yield* CurrentUser;
  yield* (yield* JobRunner)
    .enqueue({
      name: "dependency-install",
      payload: { projectId: project.id, requestedByUserId: caller.user.id },
      idempotencyKey: `dependency-install:${project.id}:${project.updatedAt.toISOString()}`,
    })
    .pipe(Effect.ignore({ log: "Warn", message: "workbench: enqueue failed; skipped" }));
});

/**
 * Makes the caller's Mend key when a repository starts using it, so the public key can be shown at
 * once. A bridge is not resolved: choosing it must work before the signer connects.
 */
export const ensureKeyFor = Effect.fnUntraced(function* (mode: GitAuthMode) {
  if (mode !== "mend-key") return;
  const caller = yield* CurrentUser;
  yield* (yield* MendKeys)
    .ensure(caller.user.id)
    .pipe(
      Effect.mapError(
        (error) => new StoreFailure({ message: `Could not create the Mend key: ${error.stderr}` }),
      ),
    );
});
