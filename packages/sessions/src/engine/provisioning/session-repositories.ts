import {
  SessionsRepo,
  OrganizationMembersRepo,
  ProjectRepositories,
  ProjectsRepo,
  WorktreesRepo,
  SessionRepositoriesRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type SessionProcessesRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type CheckpointsRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type OrganizationSettingsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
} from "@mend/db";
import { type SessionId, type OrganizationId } from "@mend/domain";
import {
  type Project,
  type ProjectRepository,
  MEND_GROUP,
  canUseLink,
  type SessionRepository as SessionRepositoryRow,
  type Session,
  canNestRepository,
  nestedRepositoryPath,
  isRepositoryName,
  repositoryPath,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  type WorkspaceRef,
  type SealantPlatformError,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  refuseRemoteCredentials,
  unsupportedRepositoryReason,
  GitError,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DeploymentConfig,
  pathExists,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { workspaceRemoteUrl } from "../../capture-remotes.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import {
  type AddableProject,
  repositoryCloneScript,
  REPOSITORY_EXISTS_EXIT,
  REPOSITORY_PATH_OCCUPIED_EXIT,
  REPOSITORY_OUTSIDE_EXIT,
  failureReason,
  repositoryRelinkScript,
  parseRelinkReport,
} from "../../session-repositories.ts";
import {
  startFromBase,
  type SessionRepositoryError,
  type SessionRepository,
} from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { withEnvArgv } from "../capture.ts";
import { RepositoryAddError } from "../errors.ts";
import { WorktreeCreation } from "../executors/worktree-creation.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { PersonDeliveries } from "./person-delivery.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/**
 * A project whose repository Mend does not support — SHA-256 objects (`unsupportedRepositoryReason`;
 * owner, 2026-09-28) — starts no session: one adopted before adoption refused it is refused here,
 * as a `GitError` whose `stderr` is the reason. A store git could not read is left to the step that
 * needs it, which says why.
 */
export const refuseUnsupportedRepository = (repository: ProjectRepository) =>
  unsupportedRepositoryReason(repository.storePath).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.flatMap((reason) =>
      reason === null
        ? Effect.void
        : Effect.fail(
            new GitError({
              args: ["mend", "repository-format"],
              cwd: repository.storePath,
              exitCode: null,
              stderr: reason,
            }),
          ),
    ),
  );

/** A refusal of `mend repo add` for the session, in the person's words. */
const refusal = (sessionId: SessionId) => (reason: RepositoryAddError["reason"], message: string) =>
  new RepositoryAddError({ sessionId, reason, message });

/** The repositories a session holds beside its own (ADR 0011): listed, added from another project, and linked again after a restore. */
export interface SessionRepositoryLinksShape {
  /**
   * After a restore the nested directories are back and the symlinks are not (they sit
   * outside the captured root): relink every repository that is there and mark the ones
   * that are not `missing`, so the record says what the workspace holds.
   */
  readonly relinkRepositories: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<readonly SessionRepositoryRow[], SealantPlatformError>;
  readonly listRepositories: (
    sessionId: SessionId,
  ) => Effect.Effect<readonly SessionRepositoryRow[], SessionNotFoundError>;
  readonly addableProjects: (
    sessionId: SessionId,
    actor?: string | null,
  ) => Effect.Effect<AddableProject[], SessionNotFoundError | ProjectNotFoundError>;
  readonly addRepository: (
    sessionId: SessionId,
    input: {
      readonly project: string;
      readonly name: string | null;
      readonly worktree: string | null;
    },
    actor?: string | null,
  ) => Effect.Effect<
    SessionRepositoryRow,
    SessionNotFoundError | RepositoryAddError | SessionRepositoryError
  >;
  /**
   * A captured workspace's linked projects (docs/adr/0011 "Linked projects"): each link the
   * session does not hold yet is added as a repository at launch, through the same path as
   * `mend repo add`, as the session's owner, on a worktree of its own named after the session's.
   * A repository an earlier session of the same worktree added for the linked project is
   * taken over instead: its files came back with the worktree's captures. Best-effort per link:
   * a refusal is logged and that link skipped, never a failed launch. Answers the session's
   * repositories afterwards, the new ones still `adding`.
   */
  readonly addLinkedRepositories: (
    session: Session,
    workspace: WorkspaceRef,
    links: ReadonlyArray<{ readonly name: string; readonly linked: Project }>,
  ) => Effect.Effect<readonly SessionRepositoryRow[]>;
  /** The origins of the repositories a session holds beside its own (ADR 0011). */
  readonly sessionRepositoryOrigins: (sessionId: SessionId) => Effect.Effect<string[]>;
}

/** The repositories a session holds beside its own (ADR 0011): listed, added from another project, and linked again after a restore. */
export class SessionRepositoryLinks extends Context.Service<
  SessionRepositoryLinks,
  SessionRepositoryLinksShape
>()("@mend/sessions/engine/provisioning/SessionRepositoryLinks") {
  static readonly make: Effect.Effect<
    SessionRepositoryLinksShape,
    never,
    | PersonDeliveries
    | WorkspaceFiles
    | SealantPlatformServices
    | WorktreesRepo
    | SessionRepositoriesRepo
    | SessionPrincipals
    | WorktreeCreation
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { startAsPerson } = yield* PersonDeliveries;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const sessionRepositories = yield* SessionRepositoriesRepo;
    const organizations = yield* OrganizationMembersRepo;
    const { detach } = yield* SessionPrincipals;
    const { createWorktreeIn } = yield* WorktreeCreation;

    // ─── Repositories in a session (docs/adr/0011) ─────────────────────────────────────────

    const viewerOf = Effect.fnUntraced(function* (
      userId: string | null,
      organizationId: OrganizationId,
    ) {
      if (userId === null) return null;
      const membership = yield* organizations.membershipIn(organizationId, userId);
      if (membership === null) return null;
      return {
        userId,
        organizationId: membership.organization.id,
        role: membership.role,
      };
    });

    const listRepositories = Effect.fnUntraced(function* (sessionId: SessionId) {
      yield* sessions.byId(sessionId);
      return yield* sessionRepositories.listForSession(sessionId);
    });

    /** The origins of the repositories a session holds beside its own (ADR 0011). */
    const sessionRepositoryOrigins = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* sessionRepositories.listForSession(sessionId);
      const origins = yield* Effect.forEach(rows, (row) =>
        projectRepositories.firstOf(row.projectId).pipe(
          Effect.map((repository) => repository.originUrl),
          Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)),
        ),
      );
      return origins.filter((origin) => origin !== null);
    });

    const addableProjects = Effect.fnUntraced(function* (
      sessionId: SessionId,
      actor?: string | null,
    ) {
      const session = yield* sessions.byId(sessionId);
      const project = yield* projects.byId(session.projectId);
      const viewer = yield* viewerOf(actor ?? session.ownerUserId, project.organizationId);
      if (viewer === null) return [];
      const held = new Set(
        (yield* sessionRepositories.listForSession(sessionId)).map((row) => row.projectId),
      );
      const candidates = (yield* projects.listForOrganization(project.organizationId)).filter(
        (candidate) =>
          candidate.id !== project.id &&
          !held.has(candidate.id) &&
          canUseLink(project, candidate, viewer) &&
          canNestRepository(project, candidate),
      );
      const repositories = yield* projectRepositories.firstOfEach(candidates.map((row) => row.id));
      return candidates.flatMap((candidate): ReadonlyArray<AddableProject> => {
        const repository = repositories.get(candidate.id);
        if (repository === undefined) return [];
        return [
          {
            id: candidate.id,
            name: candidate.name,
            defaultBranch: repository.defaultBranch,
            // What `mend repo projects` prints inside the workspace: no credential of an adopted
            // origin (review of mend#555, N-1).
            originUrl:
              repository.originUrl === null ? null : workspaceRemoteUrl(repository.originUrl),
          },
        ];
      });
    });

    /**
     * Bring the repository's files into the live workspace (ADR 0011 "How the worktree
     * arrives", today): a clone of the project's origin through the workspace's own git
     * transport, checked out on the session's branch at Mend's recorded base, nested inside the
     * main worktree so the main worktree's captures carry it, and linked at its path. The row
     * records what happened; a failure is its reason, never a thrown error.
     */
    const bringRepositoryIn = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      row: SessionRepositoryRow,
      originUrl: string,
    ) {
      const script = repositoryCloneScript({
        originUrl,
        name: row.name,
        branch: row.branch,
        baseSha: row.baseSha,
      });
      const result = yield* Effect.gen(function* () {
        const person = yield* startAsPerson(
          session,
          workspace,
          Effect.succeed(row.addedByUserId),
          "shell",
        );
        if (person !== null) {
          // /workspace belongs to root. Only the directory for links needs its help, including
          // when a restore has already created it. Git and the nested files belong to the caller.
          const prepared = yield* sealantProcesses.exec(workspace.id, [
            "sh",
            "-c",
            `test ! -L /workspace/repos && install -d -g ${MEND_GROUP.gid} -m 2775 /workspace/repos`,
          ]);
          if (prepared.exitCode !== 0) return prepared;
        }
        return yield* sealantProcesses.exec(
          workspace.id,
          withEnvArgv(person?.env ?? {}, ["sh", "-c", script]),
          person === null ? {} : { user: person.user },
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({ exitCode: -1, stdout: "", stderr: error.message }),
        ),
      );
      if (result.exitCode === 0) {
        yield* sessionRepositories.setState(row.id, "ready", null);
        yield* Effect.logInfo("session engine: repository added").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            repository: row.name,
            path: row.path,
            branch: row.branch,
          }),
        );
        return;
      }
      const reason =
        result.exitCode === REPOSITORY_EXISTS_EXIT
          ? `${nestedRepositoryPath(row.name)} already holds files that are not this repository`
          : result.exitCode === REPOSITORY_PATH_OCCUPIED_EXIT
            ? `${row.path} is a directory that is not Mend's link · nothing was cloned`
            : result.exitCode === REPOSITORY_OUTSIDE_EXIT
              ? `/workspace/repo/.mend is a link, not a directory inside the worktree · nothing was cloned`
              : failureReason(
                  result.stderr,
                  `the clone of ${originUrl} ended with exit ${String(result.exitCode)}`,
                );
      yield* sessionRepositories.setState(row.id, "failed", reason);
      yield* Effect.logWarning("session engine: repository not added").pipe(
        Effect.annotateLogs({ sessionId: session.id, repository: row.name, reason }),
      );
    });

    const addRepository = Effect.fn("SessionEngine.addRepository")(function* (
      sessionId: SessionId,
      input: {
        readonly project: string;
        readonly name: string | null;
        readonly worktree: string | null;
      },
      actor?: string | null,
    ) {
      const session = yield* sessions.byId(sessionId);
      return yield* addRepositoryTo(
        session,
        input,
        actor,
        workspaceForSupportingProcess(session).pipe(
          Effect.mapError(() =>
            refusal(sessionId)(
              "not-live",
              "this session has no live workspace to add a repository to",
            ),
          ),
        ),
      );
    });

    /**
     * `mend repo add` for a session whose workspace `live` names: the channel's add resolves the
     * session's live workspace, a launch hands over the one it is setting up.
     */
    const addRepositoryTo = Effect.fnUntraced(function* (
      session: Session,
      input: {
        readonly project: string;
        readonly name: string | null;
        readonly worktree: string | null;
      },
      actor: string | null | undefined,
      live: Effect.Effect<WorkspaceRef, RepositoryAddError>,
    ) {
      const sessionId = session.id;
      const project = yield* projects.byId(session.projectId);
      const refuse = refusal(sessionId);
      const viewer = yield* viewerOf(actor ?? session.ownerUserId, project.organizationId);
      if (viewer === null) {
        return yield* refuse(
          "not-visible",
          "you need to belong to this session's organization to add a project",
        );
      }
      const target = yield* projects.byName(project.organizationId, input.project);
      if (target === null) {
        return yield* refuse(
          "unknown-project",
          `no project named "${input.project}" · mend repo projects lists what can be added`,
        );
      }
      if (target.id === project.id) {
        return yield* refuse(
          "own-project",
          `${target.name} is this session's own project · it is at /workspace/repo`,
        );
      }
      if (!canUseLink(project, target, viewer)) {
        return yield* refuse("not-visible", `project ${target.name} is not visible to you`);
      }
      // Its files and history would ride this worktree's captures to whoever opens it: a private
      // project goes only where nobody else can open the worktree (ADR 0011, decision 14).
      if (!canNestRepository(project, target)) {
        return yield* refuse(
          "private-project",
          project.visibility === "shared"
            ? `${target.name} is private and ${project.name} is shared · its files and history would be saved with this session's worktree, which every member of the organization can open · add it from a session in a private project of yours, or ask an owner to share ${target.name}`
            : `${target.name} is private and ${project.name} is another person's · its files and history would be saved with this session's worktree, which they can open · add it from a session in a private project of yours`,
        );
      }
      const name = input.name ?? target.name;
      if (!isRepositoryName(name)) {
        return yield* refuse(
          "bad-name",
          `"${name}" is not a directory name · lowercase letters, digits, dots, underscores and dashes · name it with --as`,
        );
      }
      if ((yield* sessionRepositories.byName(sessionId, name)) !== null) {
        return yield* refuse(
          "name-taken",
          `this session already has a repository named ${name} · mend repo list shows it`,
        );
      }
      const { originUrl, storePath } = yield* projectRepositories.ofProject(target);
      if (originUrl === null) {
        return yield* refuse("no-origin", `project ${target.name} has no origin to clone from`);
      }
      // The clone uses the project's clean origin, never its store; a project Mend refuses to run
      // git with (`refuseRemoteCredentials`) is refused here too, for the same reason.
      if (yield* Effect.promise(() => pathExists(storePath))) {
        yield* refuseRemoteCredentials(storePath, `project ${target.name}`).pipe(
          Effect.mapError((error) => refuse("store-credentials", error.stderr)),
        );
      }
      const sessionWorktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const worktreeName = input.worktree ?? sessionWorktree.name;
      if (!isRepositoryName(worktreeName)) {
        // Checked before anything is made: a bad name must never leave a branch, a worktree row
        // or a capture 0 behind it.
        return yield* refuse(
          "bad-name",
          `"${worktreeName}" is not a worktree name · lowercase letters, digits, dots, underscores and dashes · name it with --worktree`,
        );
      }
      // The files go into the live workspace: without one there is nowhere to put them.
      const workspace = yield* live;
      // Last before the worktree is made, so the window in which another add could make the
      // same worktree is the one between this read and the create, and the create's unique
      // constraint on the name is the backstop. Joining an existing worktree would clone the
      // base over work its chain already holds (ADR 0011 "Considered options"), so it is
      // refused until the daemon materialises from the chain.
      if ((yield* worktreesRepo.byName(target.id, worktreeName)) !== null) {
        return yield* refuse(
          "worktree-taken",
          `project ${target.name} already has a worktree named ${worktreeName} · pick another with --worktree`,
        );
      }
      // Create only, never join: a worktree made by another add in the same instant fails this
      // create at the table's unique name rather than being handed over.
      yield* refuseUnsupportedRepository(yield* projectRepositories.ofProject(target));
      const worktree = yield* createWorktreeIn(
        target,
        { name: worktreeName, start: startFromBase(null) },
        session.ownerUserId,
      ).pipe(
        Effect.catchTags({
          WorktreeNameTakenError: () =>
            Effect.fail(
              refuse(
                "worktree-taken",
                `project ${target.name} already has a worktree named ${worktreeName} · pick another with --worktree`,
              ),
            ),
          WorktreeStartUnsupportedError: Effect.die,
          // A base start makes no handoff.
          HandoffReplayedError: Effect.die,
        }),
      );
      const row = yield* sessionRepositories
        .create({
          sessionId,
          projectId: target.id,
          worktreeId: worktree.id,
          name,
          path: repositoryPath(name),
          branch: worktree.branch,
          baseSha: worktree.baseSha,
          baseRef: worktree.baseRef,
          capture: "nested",
          source: "origin",
          addedByUserId: viewer.userId,
        })
        .pipe(
          Effect.mapError(() =>
            refuse("name-taken", `this session already has a repository named ${name}`),
          ),
        );
      yield* Effect.logInfo("session engine: repository adding").pipe(
        Effect.annotateLogs({
          sessionId,
          repository: name,
          project: target.name,
          worktree: worktree.name,
          origin: workspaceRemoteUrl(originUrl),
        }),
      );
      // The session owner reaches the workspace. The caller's own Git identity runs the clone.
      // In the engine's lifetime: the channel answers within its timeout, the
      // clone takes what it takes, and the row says where it stands. A password in an adopted
      // `https://user:token@host/…` origin never enters the workspace, nor the clone's argv,
      // which the platform keeps: the clone asks without it, as the workspace's remotes do.
      yield* detach(
        bringRepositoryIn(session, workspace, row, workspaceRemoteUrl(originUrl)).pipe(
          asSealantUser(session.ownerUserId),
        ),
      );
      return row;
    });

    /**
     * After a restore the nested directories are back and the symlinks are not (they sit
     * outside the captured root): relink every repository that is there and mark the ones
     * that are not `missing`, so the record says what the workspace holds.
     */
    const relinkRepositories = Effect.fn("SessionEngine.relinkRepositories")(function* (
      session: Session,
      workspace: WorkspaceRef,
    ) {
      // Every row: an add the server did not see end (a restart between the clone and the
      // row's `ready`) is settled by what the workspace holds, never left `adding` for good, and
      // a `failed` row whose files and ready mark are there after all (the clone's answer was
      // lost, not the clone) comes back as `ready`.
      const rows = yield* sessionRepositories.listForSession(session.id);
      if (rows.length === 0) return rows;
      const result = yield* sealantProcesses.exec(workspace.id, [
        "sh",
        "-c",
        repositoryRelinkScript(rows.map((row) => row.name)),
      ]);
      const report = parseRelinkReport(result.stdout);
      if (result.exitCode !== 0 || report.size < rows.length) {
        yield* Effect.logWarning("session engine: repositories relink reported partly").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            exitCode: result.exitCode,
            reported: report.size,
            asked: rows.length,
            stderr: result.stderr.trim().slice(0, 500),
          }),
        );
      }
      // Only an explicit observation moves a row; an unreported row keeps what it said, and a
      // `failed` row moves only to `ready` (its reason stands otherwise).
      for (const row of rows) {
        const nested = nestedRepositoryPath(row.name);
        const observed = report.get(row.name);
        if (row.state === "failed" && observed !== "ready") continue;
        switch (observed) {
          case "ready":
            if (row.state !== "ready") yield* sessionRepositories.setState(row.id, "ready", null);
            break;
          case "outside":
            yield* sessionRepositories.setState(
              row.id,
              row.state === "adding" ? "failed" : "missing",
              `/workspace/repo/.mend is a link, so ${nested} is not inside the captured worktree · kept, not linked`,
            );
            break;
          case "missing":
            yield* sessionRepositories.setState(
              row.id,
              row.state === "adding" ? "failed" : "missing",
              row.state === "adding"
                ? "the add was interrupted before anything was brought in"
                : `not found in the restored workspace at ${nested}`,
            );
            break;
          case "partial":
            yield* sessionRepositories.setState(
              row.id,
              row.state === "adding" ? "failed" : "missing",
              row.state === "adding"
                ? `the add was interrupted · what it brought in is kept at ${nested}`
                : `its files are at ${nested} without their ready mark · kept, not linked`,
            );
            break;
          case "occupied":
            yield* sessionRepositories.setState(
              row.id,
              "failed",
              `${row.path} is a directory that is not Mend's link · its files are kept at ${nested}`,
            );
            break;
          case "unlinked":
            yield* Effect.logWarning("session engine: repository not linked").pipe(
              Effect.annotateLogs({ sessionId: session.id, repository: row.name }),
            );
            break;
          case undefined:
            break;
        }
      }
      yield* Effect.logInfo("session engine: repositories relinked").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          ready: rows.filter((row) => report.get(row.name) === "ready").length,
          other: rows.filter((row) => report.get(row.name) !== "ready").length,
        }),
      );
      return yield* sessionRepositories.listForSession(session.id);
    });

    /**
     * The linked project's repository an earlier session of this session's worktree holds, if
     * any: its nested files ride that worktree's captures, so this session has them already.
     */
    const earlierRepositoryOf = Effect.fnUntraced(function* (session: Session, linked: Project) {
      for (const row of yield* sessionRepositories.listForProject(linked.id)) {
        if (row.sessionId === session.id) continue;
        const holder = yield* sessions
          .byId(row.sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (holder?.worktreeId === session.worktreeId) return row;
      }
      return null;
    });

    const addLinkedRepositories = Effect.fn("SessionEngine.addLinkedRepositories")(function* (
      session: Session,
      workspace: WorkspaceRef,
      links: ReadonlyArray<{ readonly name: string; readonly linked: Project }>,
    ) {
      const held = yield* sessionRepositories.listForSession(session.id);
      const wanted = links.filter(
        ({ name, linked }) => !held.some((row) => row.projectId === linked.id || row.name === name),
      );
      if (wanted.length === 0) return held;
      const skipped = (link: { readonly name: string; readonly linked: Project }, reason: string) =>
        Effect.logWarning("session engine: linked project not added").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            link: link.name,
            project: link.linked.name,
            reason,
          }),
        );
      const toAdd: Array<{ readonly name: string; readonly linked: Project }> = [];
      let tookOver = false;
      for (const link of wanted) {
        const earlier = yield* earlierRepositoryOf(session, link.linked);
        if (earlier === null) {
          toAdd.push(link);
          continue;
        }
        // Adding it again would be refused (its worktree is taken) and would clone over the work
        // the earlier session left there. The relink below settles the row from the files.
        yield* sessionRepositories
          .create({
            sessionId: session.id,
            projectId: earlier.projectId,
            worktreeId: earlier.worktreeId,
            name: earlier.name,
            path: earlier.path,
            branch: earlier.branch,
            baseSha: earlier.baseSha,
            baseRef: earlier.baseRef,
            capture: earlier.capture,
            source: earlier.source,
            addedByUserId: session.ownerUserId,
          })
          .pipe(
            Effect.tap(() => {
              tookOver = true;
              return Effect.logInfo("session engine: linked project taken over").pipe(
                Effect.annotateLogs({
                  sessionId: session.id,
                  repository: earlier.name,
                  fromSession: earlier.sessionId,
                }),
              );
            }),
            Effect.catch(() =>
              skipped(link, `this session already has a repository named ${earlier.name}`),
            ),
          );
      }
      if (tookOver) {
        yield* relinkRepositories(session, workspace).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: linked repositories were not relinked").pipe(
              Effect.annotateLogs({ sessionId: session.id, error: error.message }),
            ),
          ),
        );
      }
      for (const link of toAdd) {
        const add = (worktree: string | null) =>
          addRepositoryTo(
            session,
            { project: link.linked.name, name: link.name, worktree },
            session.ownerUserId,
            Effect.succeed(workspace),
          );
        yield* add(null).pipe(
          // The linked project has a worktree of that name already, its own work: nobody typed
          // the name here, so the session's id makes it the session's own instead of skipping.
          Effect.catchIf(
            (error) => error._tag === "RepositoryAddError" && error.reason === "worktree-taken",
            () =>
              worktreesRepo.byId(session.worktreeId).pipe(
                Effect.orDie,
                Effect.flatMap((own) => add(`${own.name}-${session.id.slice(0, 8)}`)),
              ),
          ),
          Effect.catch((error) => skipped(link, error.message || error._tag)),
        );
      }
      return yield* sessionRepositories.listForSession(session.id);
    });

    return SessionRepositoryLinks.of({
      relinkRepositories,
      listRepositories,
      addableProjects,
      addRepository,
      addLinkedRepositories,
      sessionRepositoryOrigins,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionRepositoryLinks,
    never,
    | PersonDeliveries
    | WorkspaceFiles
    | SealantPlatformServices
    | WorktreesRepo
    | SessionRepositoriesRepo
    | SessionPrincipals
    | WorktreeCreation
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionRepositoryLinks,
    never,
    | Layer.Services<typeof PersonDeliveries.layer>
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | WorktreesRepo
    | SessionRepositoriesRepo
    | SessionRepository
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | OrganizationMembersRepo
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          PersonDeliveries.layer,
          WorkspaceFiles.layer,
          WorktreeCreation.layer,
          SessionPrincipals.layer,
        ),
      ),
    ),
  );
}
