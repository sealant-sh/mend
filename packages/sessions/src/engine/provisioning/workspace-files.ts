import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  whileAdmitted,
  ProjectServiceRecipesRepo,
  UserGitAuthorRepo,
  RemovalFencesRepo,
  WorktreesRepo,
  type OrganizationSettingsRepo,
  type SessionsRepo,
  type SessionChannelTokensRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
} from "@mend/db";
import { type ProjectId, type SessionId, type WorkspaceImage, type WorktreeId } from "@mend/domain";
import {
  type SessionPurpose,
  type Project,
  SessionReferenceMount,
  SessionExtraMount,
  type SessionRepository as SessionRepositoryRow,
  type Session,
  type HistoryAdmissionRefusedError,
  WORKSPACE_REPO,
  type ServiceRecipe,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type ProcessUser,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import { type DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type CaptureRuntime } from "../../capture-runtime.ts";
import { gitAuthorConfigArgv } from "../../git-author.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  relocateHarnessHomeScript,
  HarnessStateIOError,
  HarnessStateCommandError,
} from "../../harness-state.ts";
import { type ConvertedNativeSession } from "../../native-convert.ts";
import { FIRST_PROCESS_DONE } from "../../person-deliveries.ts";
import { type PickupBinding, type PickupPurpose } from "../../pickup-tickets.ts";
import { placedCheckouts } from "../../placed-checkouts.ts";
import { acrossRepositories, projectRecipesAcross } from "../../recipes-across.ts";
import {
  WORKSPACE_MEND_TOML_SCRIPT,
  parseWorkspaceMendToml,
  EMPTY_MEND_TOML,
  readMendToml,
  type MendTomlFile,
  RecipeFileError,
  resolveDeclarations,
  mendTomlName,
  MEND_TOML,
} from "../../recipes.ts";
import { declarationsNote } from "../../resource-tables.ts";
import { ResourceStatusReads } from "../../resources/status-reads.ts";
import { shellProfileApplies, loadShellProfile } from "../../shell-profile.ts";
import {
  type WorkspaceFile,
  type ContainedPlacement,
  writeFilesPickupExec,
  WorkspaceFileError,
  writeAbsentHomeFilesExecs,
  parseHomeFileOutcomes,
} from "../../workspace-files.ts";
import {
  resourcesNote,
  MEND_WEB_APP_NOTE,
  PREVIEWS_NOTE,
  proofArtifactsNote,
  workspaceNoteExec,
  parseWorkspaceNoteOutcomes,
  WORKSPACE_NOTE_NOT_WRITTEN,
} from "../../workspace-note.ts";
import { workspaceIsLive } from "../capture.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionNotLiveError } from "../errors.ts";
import { personExecPrefix, type PersonExec } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

const isLinkedProjectMountPath = (mountPath: string) => mountPath.startsWith("/workspace/repos/");

/** What Mend writes into a live workspace (its note, converted files, git author, shell profile, harness home, files for a person) and the workspace a supporting process runs in. */
export interface WorkspaceFilesShape {
  readonly workspaceForSupportingProcess: (
    session: Session,
  ) => Effect.Effect<WorkspaceRef, SessionNotLiveError | SealantPlatformError>;
  /**
   * `mend.toml` read from inside a workspace, from each repository's own directory: the whole
   * working directory in a worktree of one. An absent file is no declarations; an unreadable one
   * is a typed error there, and refuses its own repository's Services in a worktree of several.
   */
  readonly readWorkspaceMendToml: (
    workspace: WorkspaceRef,
    worktreeId: WorktreeId,
  ) => Effect.Effect<MendTomlFile, SealantPlatformError | RecipeFileError>;
  /** The recipes saved on a project, as a worktree of its runs them beside `declared`. */
  readonly projectRecipesFor: (
    projectId: ProjectId,
    worktreeId: WorktreeId | null,
    declared: MendTomlFile,
  ) => Effect.Effect<ReadonlyArray<ServiceRecipe>>;
  /**
   * Write the owner's git author into the workspace as system git config. Best-effort, like
   * the transport install: an agent without it still works, and the warning says why.
   */
  readonly applyGitAuthor: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    ownerUserId: string,
  ) => Effect.Effect<void>;
  /**
   * Mend's default shell profile (`shell-profile.ts`): `~/.zshrc` and
   * `~/.config/starship.toml`, each written only where nothing exists, so a file the owner's
   * dotfiles put there at boot stays. Only for a managed image whose shell is zsh, and only
   * while the project leaves the switch on. Best-effort like the git author: a shell without
   * it still works, and the warning says why.
   */
  readonly applyDefaultShellProfile: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    project: Project,
    workspaceImage:
      | {
          readonly mode: "family";
          readonly os: "fedora" | "arch" | "nix" | "ubuntu";
          readonly packages: readonly string[];
          readonly shell: "bash" | "zsh" | "fish";
          readonly services: { readonly docker: boolean };
          readonly screen: boolean;
        }
      | {
          readonly mode: "custom";
          readonly baseImage: string;
          readonly packages: readonly string[];
          readonly setupCommands: readonly string[];
          readonly services: { readonly docker: boolean };
        },
    as?: PersonExec,
    options?: { readonly mark: boolean },
  ) => Effect.Effect<boolean>;
  /** Stage converted harness files through the mounted worktree into one workspace home. */
  readonly placeConvertedFiles: (
    session: Session,
    workspace: WorkspaceRef,
    worktree: string,
    files: ConvertedNativeSession["files"],
    dirName: string,
  ) => Effect.Effect<void, HarnessStateIOError | HarnessStateCommandError | SealantPlatformError>;
  /**
   * Put every supported harness directory under the root sealantd captures, or under the
   * co-located store mount. Capture mode treats failure as a launch failure: starting anyway
   * would put the conversation in the executor's disposable HOME.
   */
  readonly relocateHarnessHome: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<undefined, SealantPlatformError | LaunchStepFailedError>;
  /**
   * Tell the harness what rides beside the repo — Mend's block in each harness's global
   * memory file in the workspace $HOME (never the worktree: the note is not review content).
   * Every agent launch runs this after restore and home selection, into root's home and the
   * agent's effective home as its own user. A prewarm also writes root's note. Only the bounded block
   * is Mend's: what the user or the agent wrote around it stays byte for byte, and a file
   * that could not be read is never written (`workspace-note.ts`, review 2026-09-28 (17) #1).
   */
  readonly appendWorkspaceNote: (
    workspace: WorkspaceRef,
    project: Project,
    worktree: string | null,
    referenceMounts: readonly SessionReferenceMount[],
    extraMounts: readonly SessionExtraMount[],
    repositories?: readonly SessionRepositoryRow[],
    resourceWorktreeId?: WorktreeId | null,
    person?: {
      readonly sessionId: SessionId;
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
    } | null,
    proofScreen?: boolean,
    purpose?: "setup" | null,
  ) => Effect.Effect<void>;
  readonly writeWorkspaceFiles: (
    session: Session,
    workspace: WorkspaceRef,
    files: readonly (WorkspaceFile & {
      readonly replaceWithin?: string;
      readonly secret?: boolean;
      readonly absent?: boolean;
      readonly within?: ContainedPlacement;
    })[],
    purpose?: PickupPurpose,
    as?: PersonExec,
  ) => Effect.Effect<undefined, WorkspaceFileError | HistoryAdmissionRefusedError>;
}

/** What Mend writes into a live workspace (its note, converted files, git author, shell profile, harness home, files for a person) and the workspace a supporting process runs in. */
export class WorkspaceFiles extends Context.Service<WorkspaceFiles, WorkspaceFilesShape>()(
  "@mend/sessions/engine/provisioning/WorkspaceFiles",
) {
  static readonly make: Effect.Effect<
    WorkspaceFilesShape,
    never,
    | SealantPlatformServices
    | ResourceStatusReads
    | UserGitAuthorRepo
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorPickups
    | WorktreesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const resourceStatus = yield* ResourceStatusReads;
    const gitAuthors = yield* UserGitAuthorRepo;
    const removalFences = yield* RemovalFencesRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const { capture } = yield* SessionPrincipals;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { mintPickup, execAsPerson, pickups } = yield* ExecutorPickups;

    /**
     * `mend.toml` read from inside a workspace, from each repository's own directory: the whole
     * working directory in a worktree of one. An absent file is no declarations; an unreadable one
     * is a typed error there, and refuses its own repository's Services in a worktree of several.
     */
    const readWorkspaceMendToml = Effect.fn("SessionEngine.readWorkspaceMendToml")(function* (
      workspace: WorkspaceRef,
      worktreeId: WorktreeId,
    ) {
      const readIn = (directory: string) =>
        sealantProcesses
          .exec(workspace.id, ["sh", "-c", WORKSPACE_MEND_TOML_SCRIPT, "sh", directory])
          .pipe(Effect.flatMap((result) => parseWorkspaceMendToml(result, directory)));
      const checkouts = yield* placedCheckouts(worktreesRepo, worktreeId);
      const named = checkouts.flatMap((placed) =>
        placed.name === null ? [] : [{ repository: placed.name, directory: placed.path }],
      );
      if (named.length === 0) return yield* readIn(WORKSPACE_REPO);
      return acrossRepositories(
        yield* Effect.forEach(
          named,
          ({ repository, directory }) =>
            readIn(directory).pipe(
              Effect.catchTag("RecipeFileError", (error) => Effect.succeed(error)),
              Effect.map((file) => ({ repository, file })),
            ),
          { concurrency: "unbounded" },
        ),
      );
    });

    /** The recipes saved on a project, as a worktree of its runs them beside `declared`. */
    const projectRecipesFor = Effect.fnUntraced(function* (
      projectId: ProjectId,
      worktreeId: WorktreeId | null,
      declared: MendTomlFile,
    ) {
      const saved = yield* projectRecipes.listForProject(projectId);
      if (saved.length === 0 || worktreeId === null) return saved;
      const names = (yield* placedCheckouts(worktreesRepo, worktreeId)).flatMap(
        ({ name }) => name ?? [],
      );
      return projectRecipesAcross(saved, names, declared);
    });

    /**
     * Tell the harness what rides beside the repo — Mend's block in each harness's global
     * memory file in the workspace $HOME (never the worktree: the note is not review content).
     * Every agent launch runs this after restore and home selection, into root's home and the
     * agent's effective home as its own user. A prewarm also writes root's note. Only the bounded block
     * is Mend's: what the user or the agent wrote around it stays byte for byte, and a file
     * that could not be read is never written (`workspace-note.ts`, review 2026-09-28 (17) #1).
     */
    const appendWorkspaceNote = Effect.fn("SessionEngine.appendWorkspaceNote")(function* (
      workspace: WorkspaceRef,
      project: Project,
      /** Null for a standby skeleton: no worktree, so no mend.toml, until it is claimed. */
      worktree: string | null,
      referenceMounts: ReadonlyArray<SessionReferenceMount>,
      extraMounts: ReadonlyArray<SessionExtraMount>,
      /** The session's repositories (docs/adr/0010), as they stand after the relink. */
      repositories: ReadonlyArray<SessionRepositoryRow> = [],
      resourceWorktreeId: WorktreeId | null = null,
      person: {
        readonly sessionId: SessionId;
        readonly user: ProcessUser;
        readonly env: Readonly<Record<string, string>>;
      } | null = null,
      proofScreen = false,
      purpose: SessionPurpose | null = null,
    ) {
      // A repository still `adding` is a linked project's clone that started at this launch: the
      // agent learns it is on its way rather than finding an empty path.
      const shownRepositories = repositories.filter(
        (row) => row.state === "ready" || row.state === "adding",
      );
      const repositoriesSection =
        `## Mend repositories\n\n` +
        (shownRepositories.length === 0
          ? ""
          : `Repositories of other projects added to this session, each a worktree of its ` +
            `project on a branch of its own. Commits there are that repository's own change, ` +
            `never part of this session's change:\n\n` +
            shownRepositories
              .map((row) =>
                row.state === "ready"
                  ? `- ${row.path} · branch ${row.branch}`
                  : `- ${row.path} · branch ${row.branch} · still being cloned; \`mend repo list\` shows when it is ready`,
              )
              .join("\n") +
            `\n\n`) +
        `Need another repository of the store beside this one? \`mend repo add <project>\` ` +
        `puts it at /workspace/repos/<project> on its own branch. \`mend repo projects\` lists ` +
        `what can be added and \`mend repo list\` what is here. Never clone a sibling by hand ` +
        `outside /workspace/repo: only what Mend adds is saved with the session.\n\n`;
      const referencesSection =
        referenceMounts.length === 0
          ? ""
          : `Read-only clones of dependency sources — read the actual source here ` +
            `before guessing a dependency's API:\n\n` +
            referenceMounts.map((reference) => `- ${reference.mountPath}`).join("\n") +
            `\n\n`;
      const linkedMounts = extraMounts.filter((mount) => isLinkedProjectMountPath(mount.mountPath));
      const folderMounts = extraMounts.filter(
        (mount) => !isLinkedProjectMountPath(mount.mountPath),
      );
      const linkedSection =
        linkedMounts.length === 0
          ? ""
          : `Linked repositories — sibling projects, read-write. Commits there are that ` +
            `repository's own change, reviewed on its side, not part of this session's change:\n\n` +
            linkedMounts.map((mount) => `- ${mount.mountPath}`).join("\n") +
            `\n\n`;
      const foldersSection =
        folderMounts.length === 0
          ? ""
          : `Project folders beside the repository:\n\n` +
            folderMounts
              .map((mount) =>
                mount.readOnly
                  ? `- ${mount.mountPath} (read-only)`
                  : `- ${mount.mountPath} (read-write — writes land in the ` +
                    `folder directly and are not part of the reviewed change)`,
              )
              .join("\n") +
            `\n\n`;
      const read =
        worktree === null
          ? EMPTY_MEND_TOML
          : yield* (
              capture === null || resourceWorktreeId === null
                ? readMendToml(worktree)
                : readWorkspaceMendToml(workspace, resourceWorktreeId)
            ).pipe(
              Effect.catchTag("RecipeFileError", (error) =>
                Effect.succeed<MendTomlFile | RecipeFileError>(error),
              ),
              Effect.orElseSucceed(() => EMPTY_MEND_TOML),
            );
      const inFiles = read instanceof RecipeFileError ? EMPTY_MEND_TOML : read;
      const declared = resolveDeclarations(
        inFiles,
        yield* projectRecipesFor(project.id, resourceWorktreeId, inFiles).pipe(
          Effect.orElseSucceed(() => []),
        ),
      );
      const runnable = declared.recipes.filter((recipe) => recipe.shadowedBy === null);
      const recipesLine =
        (runnable.length === 0
          ? ""
          : `Declared Services (${mendTomlName(read.path ?? MEND_TOML)} + project): ` +
            runnable.map((recipe) => recipe.name).join(", ") +
            ` — start one with \`mend service run <name>\`.\n\n`) +
        (read instanceof RecipeFileError
          ? `${mendTomlName(read.path)} declares nothing this session can run: ${read.message}\n\n`
          : declarationsNote(declared, mendTomlName(read.path ?? MEND_TOML)));
      const servicesSection =
        `## Mend Services\n\n` +
        `For any long-running server (dev server, database), use ` +
        `\`mend service run --port <port> [--name <n>] [--http|--https] -- <command...>\` — ` +
        `it runs the command supervised in this workspace, waits for the port, and makes it ` +
        `reachable from the user's own machine. Pass \`--http\` (or \`--https\`) when the ` +
        `server is something to open in a browser: the user then gets an Open link, and an ` +
        `attached \`mend\` terminal on their machine tunnels it to their localhost. NEVER ` +
        `background a server inside a tool call. ` +
        `Listen on IPv4 — \`127.0.0.1\` or \`0.0.0.0\`: the forward dials the workspace's ` +
        `\`127.0.0.1\`, so a server bound only to \`::1\` reports healthy and answers ` +
        `nothing (Vite and friends: pass \`--host\`). In a monorepo, run the ONE app's own ` +
        `dev command (\`pnpm --dir apps/<app> dev\`): a root-level dev script fans out to ` +
        `every app and hands each the same \`--port\`, so they collide and drift onto ports ` +
        `nobody asked for. ` +
        `\`mend service add <port> [--http|--https]\` adopts something already listening; ` +
        `\`mend service list\` shows what runs.\n\n` +
        recipesLine;
      const resourceSection =
        resourceWorktreeId === null
          ? ""
          : resourcesNote(yield* resourceStatus.forWorktree(project.id, resourceWorktreeId));
      const note =
        MEND_WEB_APP_NOTE +
        `## Mend mounts\n\nMounted beside the repo:\n\n` +
        referencesSection +
        linkedSection +
        foldersSection +
        `\n` +
        repositoriesSection +
        servicesSection +
        resourceSection +
        (purpose === "setup"
          ? "## Mend setup session\n\nWrite and review instructions only. Mend skips automatic installs, resource preparation and preview starts for this session. Do not start Services or resources or capture proof.\n\n"
          : PREVIEWS_NOTE) +
        (purpose !== "setup" && proofScreen && resourceWorktreeId !== null
          ? proofArtifactsNote()
          : "");
      const notWritten = (detail: Record<string, unknown>) =>
        Effect.logWarning("session engine: the workspace note was not written").pipe(
          Effect.annotateLogs({ workspaceId: workspace.id, ...detail }),
        );
      // Best-effort for the launch, never silent: a file left alone says why.
      for (const target of person === null ? [null] : [null, person]) {
        const write =
          target === null
            ? sealantProcesses.exec(workspace.id, workspaceNoteExec(note))
            : sealantProcesses.exec(
                workspace.id,
                [
                  ...personExecPrefix(target.sessionId),
                  ...workspaceNoteExec(note, { HOME: target.user.home, ...target.env }),
                ],
                { user: target.user },
              );
        yield* write.pipe(
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              if (result.exitCode !== 0) {
                return yield* notWritten({
                  exitCode: result.exitCode,
                  stderr: result.stderr.trim().slice(-400),
                });
              }
              for (const file of parseWorkspaceNoteOutcomes(result.stdout)) {
                yield* WORKSPACE_NOTE_NOT_WRITTEN.has(file.outcome)
                  ? notWritten({ file: file.file, outcome: file.outcome, detail: file.detail })
                  : Effect.logInfo(`session engine: workspace note · ${file.outcome}`).pipe(
                      Effect.annotateLogs({ workspaceId: workspace.id, file: file.file }),
                    );
              }
            }),
          ),
          Effect.catch((error) => notWritten({ message: error.message })),
        );
      }
    });

    /**
     * Put every supported harness directory under the root sealantd captures, or under the
     * co-located store mount. Capture mode treats failure as a launch failure: starting anyway
     * would put the conversation in the executor's disposable HOME.
     */
    const relocateHarnessHome = Effect.fn("SessionEngine.relocateHarnessHome")(function* (
      session: Session,
      workspace: WorkspaceRef,
    ) {
      const result = yield* sealantProcesses.exec(workspace.id, [
        "sh",
        "-c",
        relocateHarnessHomeScript(HARNESS_HOME_MOUNT_PATH, {
          keepStoreReadable: capture === null,
          // A capture made before sealantd left opencode's MCP logins out may still hold one.
          dropCapturedLogins: capture !== null,
        }),
      ]);
      if (result.exitCode === 0) return;
      return yield* new LaunchStepFailedError({
        reason: "harness-home-not-placed",
        message: `Could not place ${session.harness} state in the durable harness root: ${result.stderr}`,
      });
    });

    /** Stage converted harness files through the mounted worktree into one workspace home. */
    const placeConvertedFiles = (
      session: Session,
      workspace: WorkspaceRef,
      worktree: string,
      files: ConvertedNativeSession["files"],
      dirName: string,
    ): Effect.Effect<
      void,
      HarnessStateIOError | HarnessStateCommandError | SealantPlatformError
    > => {
      const importDir = path.join(worktree, dirName);
      return Effect.tryPromise({
        try: async () => {
          for (const file of files) {
            const target = path.join(importDir, file.path);
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, file.content);
          }
        },
        catch: (cause) =>
          new HarnessStateIOError({
            sessionId: session.id,
            operation: "stage-import",
            path: importDir,
            message: `Could not stage the converted session state for session ${session.id}.`,
            cause,
          }),
      }).pipe(
        Effect.andThen(
          sealantProcesses.exec(workspace.id, [
            "sh",
            "-c",
            `cp -a "/workspace/repo/${dirName}/." "$HOME"/ && rm -rf "/workspace/repo/${dirName}"`,
          ]),
        ),
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.void
            : Effect.fail(
                new HarnessStateCommandError({
                  sessionId: session.id,
                  harness: session.harness,
                  operation: "import-session",
                  exitCode: result.exitCode,
                  stderr: result.stderr,
                  message: `Could not import converted state for session ${session.id}.`,
                }),
              ),
        ),
        Effect.ensuring(
          Effect.promise(() => fs.rm(importDir, { recursive: true, force: true })).pipe(
            Effect.ignore({ log: "Warn", message: "session engine: rm failed; skipped" }),
          ),
        ),
      );
    };

    /**
     * Write the owner's git author into the workspace as system git config. Best-effort, like
     * the transport install: an agent without it still works, and the warning says why.
     */
    const applyGitAuthor = Effect.fn("SessionEngine.applyGitAuthor")(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      ownerUserId: string,
    ) {
      const author = yield* gitAuthors.resolve(ownerUserId);
      if (author === null) return;
      const notWritten = (detail: Record<string, unknown>) =>
        Effect.logWarning("session engine: the git author was not written in the workspace").pipe(
          Effect.annotateLogs({ sessionId, source: author.source, ...detail }),
        );
      yield* sealantProcesses.exec(workspace.id, gitAuthorConfigArgv(author)).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.void
            : notWritten({ exitCode: result.exitCode, stderr: result.stderr.trim() }),
        ),
        Effect.catch((error) => notWritten({ message: error.message })),
      );
    });

    /**
     * Write files into a live workspace (capture mode): one exec, carrying a pickup ticket and
     * the paths, that redeems the bytes over the session channel (`writeFilesPickupExec`). None
     * of a file rides argv, which the platform keeps for good: agent memory, skills, carried
     * conversations, pasted images and the pi profile alike, whatever they weigh (a skills
     * library that took 103 execs in argv takes one). A file marked `secret` is written 0600,
     * never through a link. A later write of the same path wins, as in order.
     */
    const writeWorkspaceFilesBody = Effect.fn("SessionEngine.writeWorkspaceFiles")(function* (
      session: Session,
      workspace: WorkspaceRef,
      files: ReadonlyArray<
        WorkspaceFile & {
          readonly replaceWithin?: string;
          readonly secret?: boolean;
          readonly absent?: boolean;
          readonly within?: ContainedPlacement;
        }
      >,
      purpose: PickupBinding["purpose"] = "workspace-files",
      /**
       * A person's own delivery (docs/adr/0016, Delivery 15): written as their user, through a
       * ticket bound to them, which only their own token redeems. Absent: as before, root and
       * the session's owner.
       */
      as?: PersonExec,
    ) {
      const latest = new Map<string, (typeof files)[number]>();
      for (const file of files) latest.set(file.path, file);
      const unique = [...latest.values()];
      if (unique.length === 0) return;
      const ticket = yield* mintPickup(
        purpose,
        session,
        as === undefined ? session.ownerUserId : as.person.accountId,
        workspace,
        unique,
      );
      const argv = writeFilesPickupExec(
        unique.map((file) => ({
          path: file.path,
          ...(file.replaceWithin === undefined ? {} : { replaceWithin: file.replaceWithin }),
          secret: file.secret === true,
          // A person's saved state stays theirs: 0600 files, no directory opened up.
          private:
            file.absent !== true &&
            file.within === undefined &&
            as !== undefined &&
            file.path.startsWith(`${as.places.saved}/`),
          absent: file.absent === true,
          ...(file.within === undefined ? {} : { within: file.within }),
        })),
        ticket,
      );
      const result = yield* (
        as === undefined
          ? sealantProcesses.exec(workspace.id, argv)
          : execAsPerson(workspace, as, argv)
      ).pipe(
        Effect.ensuring(Effect.sync(() => pickups.discard(ticket))),
        Effect.mapError((error) => new WorkspaceFileError({ path: "", message: error.message })),
      );
      if (result.exitCode !== 0) {
        return yield* new WorkspaceFileError({
          path: unique.at(-1)?.path ?? "",
          message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
        });
      }
    });

    const writeWorkspaceFiles: WorkspaceFilesShape["writeWorkspaceFiles"] = (session, ...rest) =>
      whileAdmitted(removalFences, session.id, writeWorkspaceFilesBody(session, ...rest));

    /**
     * Mend's default shell profile (`shell-profile.ts`): `~/.zshrc` and
     * `~/.config/starship.toml`, each written only where nothing exists, so a file the owner's
     * dotfiles put there at boot stays. Only for a managed image whose shell is zsh, and only
     * while the project leaves the switch on. Best-effort like the git author: a shell without
     * it still works, and the warning says why.
     */
    const applyDefaultShellProfile = Effect.fn("SessionEngine.applyDefaultShellProfile")(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      project: Project,
      workspaceImage: WorkspaceImage,
      /** Into a person's own home, as them, after their dotfiles (docs/adr/0016, decision 11). */
      as?: PersonExec,
      /** Whether the person's first-process marker rides the profile (not while dotfiles apply). */
      options: { readonly mark: boolean } = { mark: true },
    ) {
      // Answers whether the person's first-process marker was written with the profile.
      if (!shellProfileApplies(project, workspaceImage)) return false;
      return yield* Effect.gen(function* () {
        const profile = yield* loadShellProfile;
        // A person's first-process deliveries are done once this is written in their home.
        const files =
          as === undefined || !options.mark
            ? profile
            : [...profile, { path: FIRST_PROCESS_DONE, bytes: new TextEncoder().encode("done") }];
        for (const argv of writeAbsentHomeFilesExecs(files)) {
          const result = yield* as === undefined
            ? sealantProcesses.exec(workspace.id, argv)
            : execAsPerson(workspace, as, argv);
          if (result.exitCode !== 0) {
            return yield* new WorkspaceFileError({
              path: "~",
              message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
            });
          }
          for (const file of parseHomeFileOutcomes(result.stdout)) {
            if (file.path === FIRST_PROCESS_DONE) continue;
            yield* Effect.logInfo(
              file.outcome === "written"
                ? "session engine: default shell profile · written"
                : "session engine: default shell profile · a file exists, left as it is",
            ).pipe(Effect.annotateLogs({ sessionId, path: `~/${file.path}` }));
          }
        }
        return as !== undefined && options.mark;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "session engine: the default shell profile was not written in the workspace",
          ).pipe(Effect.annotateLogs({ sessionId, message: error.message }), Effect.as(false)),
        ),
      );
    });

    const workspaceForSupportingProcess = Effect.fnUntraced(function* (session: Session) {
      const workspaceId = session.sealantWorkspaceId;
      if (workspaceId === null) return yield* new SessionNotLiveError({ sessionId: session.id });
      // A final flush ended it: it admits nothing more.
      if (yield* workspaceFinalFlushed(session.worktreeId, workspaceId)) {
        return yield* new SessionNotLiveError({ sessionId: session.id });
      }
      const status = yield* sealantWorkspaces.workspaceStatus(workspaceId);
      if (!workspaceIsLive(status)) {
        return yield* new SessionNotLiveError({ sessionId: session.id });
      }
      const workspace: WorkspaceRef = { id: workspaceId };
      return workspace;
    });

    return WorkspaceFiles.of({
      workspaceForSupportingProcess,
      readWorkspaceMendToml,
      projectRecipesFor,
      applyGitAuthor,
      applyDefaultShellProfile,
      placeConvertedFiles,
      relocateHarnessHome,
      appendWorkspaceNote,
      writeWorkspaceFiles,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceFiles,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | ResourceStatusReads
    | UserGitAuthorRepo
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorPickups
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceFiles,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | ResourceStatusReads
    | UserGitAuthorRepo
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | (
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | SessionsRepo
        | NetworkConfig
      )
    | SessionChannelTokensRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(SessionPrincipals.layer, ExecutorPickups.layer, ExecutorIdentity.layer),
      ),
    ),
  );
}
