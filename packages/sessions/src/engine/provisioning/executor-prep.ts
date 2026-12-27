import {
  SessionsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  type AgentMemoryRepo,
  type SessionProcessesRepo,
  type WorktreesRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type HotWorkspacesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLaunchRecordsRepo,
} from "@mend/db";
import { type SessionId, type WorkspaceImage, type WorktreeId } from "@mend/domain";
import { type SessionPurpose, type LinuxIdentity } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  type LoginProvider,
  type WorkspaceRef,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import { type DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted, inOwnTrace } from "@mend/telemetry";
import { type WorkspaceCredentialsOptions } from "@sealant/sdk";
import { Effect, Cause, Clock, Option, Context, Layer, type Scope } from "effect";

import { harnessWarmupArgv } from "../../agent-start.ts";
import { CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import {
  type LaunchLayout,
  SHARED_AS_BEFORE,
  type PrepareOutcome,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { processUserOf } from "../../harness-layout.ts";
import { codexSystemConfigScript } from "../../harness-seeds.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { workspaceScriptStaging, SESSION_SOCKET_MOUNT_PATH } from "../../session-socket.ts";
import { withEnvArgv } from "../capture.ts";
import { SessionLaunchSetupError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { PreReleaseMigration } from "../executors/pre-release-migration.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type LaunchRefusedError, type LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SETUP_SKIPPED_PREFIX, SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";

export const setupSkippedWords = (n: number) =>
  `${SETUP_SKIPPED_PREFIX} · restored from capture ${n}`;

/** A new executor prepared before its agent starts: the harness warm-up forked beside it and the prepare its harness layout asks for. */
export interface ExecutorPrepShape {
  /**
   * What runs in an executor before anything else, once it may admit writers: the custom
   * image's setup commands (a failing one fails the launch), then the `mend` helper and git's
   * ssh transport shim. A cold launch runs it right after the create; a capture-mode standby
   * at claim, after its replan (review 2026-09-28 e2e9 F-B): an exec on an unclaimed standby
   * clears sealantd's unclaimed marker.
   *
   * Answers the capture the setup commands were skipped for: an executor that laid the
   * worktree down from a saved capture (`restoredFrom`) runs none of them (review 2026-09-28
   * (15) #1). That capture already holds what setup produced on the worktree's first launch,
   * and whatever was changed since: `npm ci` over a restored `node_modules` put a patched
   * dependency file back to the published bytes before the shell opened.
   */
  readonly prepareExecutor: (input: {
    readonly sessionId: SessionId;
    readonly purpose?: SessionPurpose | null;
    readonly workspace: WorkspaceRef;
    readonly workspaceImage: WorkspaceImage;
    /** Capture mode: the socket dir is not mounted, so its scripts are written into it. */
    readonly captured: boolean;
    /**
     * The saved capture the executor laid the worktree down from (`restoredCaptureOf`); null
     * when it was laid down fresh (capture 0, a worktree's first launch) or nothing is
     * captured (the co-located store).
     */
    readonly restoredFrom: number | null;
    /** Told why the launch did not start: its words, and the failure itself. */
    readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
    readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
    /**
     * The harness this executor is about to start: its files are read once in the background
     * while the setup runs (`forkHarnessWarmup`). Absent for a standby, which serves any.
     */
    readonly warmHarness?: string;
    /**
     * The launch's harness layout (docs/adr/0016), decided before its create; absent for a
     * launch that runs as before (the flag off, nothing recorded).
     */
    readonly layout?: {
      readonly launch: LaunchLayout;
      readonly launchId: string;
      readonly worktreeId: WorktreeId;
      /**
       * What decision 1's fallback re-posts to `/root` when a person prediction was wrong, and
       * what the launcher's home holds when it was right (`settlePrepare`).
       */
      readonly fallback: {
        readonly credentials: WorkspaceCredentialsOptions | undefined;
        readonly asked?: WorkspaceCredentialsOptions | undefined;
        readonly deferred?: ReadonlyArray<LoginProvider>;
        readonly harness: string | null;
        readonly dotfiles: ReadonlyArray<{
          readonly data: string;
          readonly manager: string;
          readonly bootstrap: boolean;
        }>;
      };
    };
  }) => Effect.Effect<
    {
      setupSkippedFrom: number | null;
      layout: "person" | "shared";
      fallback: string | null;
      opencode: readonly LinuxIdentity[];
      dotfilesNotApplied: string | null;
    },
    SessionLaunchSetupError | SealantPlatformError | LaunchRefusedError | LaunchStepFailedError
  >;
}

/** A new executor prepared before its agent starts: the harness warm-up forked beside it and the prepare its harness layout asks for. */
export class ExecutorPrep extends Context.Service<ExecutorPrep, ExecutorPrepShape>()(
  "@mend/sessions/engine/provisioning/ExecutorPrep",
) {
  static readonly make: Effect.Effect<
    ExecutorPrepShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | CaptureDrainPolicy
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | ExecutorPickups
    | PreReleaseMigration
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const { helperStagedIn } = yield* SessionPrincipals;
    const { remoteSshResetLine, resourceEnvOf } = yield* SessionWords;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { discardPickup } = yield* ExecutorPickups;
    const { forkMigration } = yield* PreReleaseMigration;

    /**
     * Read the harness's files on a fresh executor once, in the background, while the rest of
     * the launch's setup runs (`harnessWarmupArgv`): its image disk is fetched lazily, and an
     * agent that reads node and its own files for the first time takes most of a minute to draw
     * (alpha 2026-09-30, fda7180d). Forked and bounded (`harnessWarmupTimeout`): it never
     * holds the launch up, and nothing it answers, or fails to, changes the launch. It writes
     * nothing that is the user's: it runs from `/` with a throwaway HOME.
     *
     * Runs only once the executor may admit writers (`prepareExecutor`): an exec on an
     * unclaimed capture-mode standby clears sealantd's unclaimed marker (e2e9 F-B), so a
     * standby is warmed at its claim, never before.
     */
    const forkHarnessWarmup = (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      harness: string,
    ): Effect.Effect<void> => {
      const argv = harnessWarmupArgv(harness);
      if (argv === null) return Effect.void;
      return Effect.gen(function* () {
        const started = clock.currentTimeMillisUnsafe();
        const result = yield* sealantProcesses
          .exec(workspace.id, argv)
          .pipe(Effect.timeout(drainPolicy.harnessWarmupTimeout));
        yield* Effect.logInfo("session engine: harness warm-up · read · observed").pipe(
          Effect.annotateLogs({
            sessionId,
            harness,
            exitCode: result.exitCode,
            elapsedMs: clock.currentTimeMillisUnsafe() - started,
          }),
        );
      }).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logInfo("session engine: harness warm-up · not finished").pipe(
            Effect.annotateLogs({ sessionId, harness, cause: Cause.pretty(cause) }),
          ),
        ),
        // Its own trace, linked to the preparation that forked it: the launch does not wait.
        inOwnTrace("mend.session.warm_harness", {
          attributes: { "mend.session_id": sessionId, "sealant.workspace_id": workspace.id },
        }),
        forkSealantBackground(scope),
        Effect.asVoid,
      );
    };

    /**
     * What runs in an executor before anything else, once it may admit writers: the custom
     * image's setup commands (a failing one fails the launch), then the `mend` helper and git's
     * ssh transport shim. A cold launch runs it right after the create; a capture-mode standby
     * at claim, after its replan (review 2026-09-28 e2e9 F-B): an exec on an unclaimed standby
     * clears sealantd's unclaimed marker.
     *
     * Answers the capture the setup commands were skipped for: an executor that laid the
     * worktree down from a saved capture (`restoredFrom`) runs none of them (review 2026-09-28
     * (15) #1). That capture already holds what setup produced on the worktree's first launch,
     * and whatever was changed since: `npm ci` over a restored `node_modules` put a patched
     * dependency file back to the published bytes before the shell opened.
     */
    const prepareExecutor = Effect.fn("SessionEngine.prepareExecutor")(function* (input: {
      readonly sessionId: SessionId;
      readonly purpose?: SessionPurpose | null;
      readonly workspace: WorkspaceRef;
      readonly workspaceImage: WorkspaceImage;
      /** Capture mode: the socket dir is not mounted, so its scripts are written into it. */
      readonly captured: boolean;
      /**
       * The saved capture the executor laid the worktree down from (`restoredCaptureOf`); null
       * when it was laid down fresh (capture 0, a worktree's first launch) or nothing is
       * captured (the co-located store).
       */
      readonly restoredFrom: number | null;
      /** Told why the launch did not start: its words, and the failure itself. */
      readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
      readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
      /**
       * The harness this executor is about to start: its files are read once in the background
       * while the setup runs (`forkHarnessWarmup`). Absent for a standby, which serves any.
       */
      readonly warmHarness?: string;
      /**
       * The launch's harness layout (docs/adr/0016), decided before its create; absent for a
       * launch that runs as before (the flag off, nothing recorded).
       */
      readonly layout?: {
        readonly launch: LaunchLayout;
        readonly launchId: string;
        readonly worktreeId: WorktreeId;
        /**
         * What decision 1's fallback re-posts to `/root` when a person prediction was wrong, and
         * what the launcher's home holds when it was right (`settlePrepare`).
         */
        readonly fallback: {
          readonly credentials: WorkspaceCredentialsOptions | undefined;
          readonly asked?: WorkspaceCredentialsOptions | undefined;
          readonly deferred?: ReadonlyArray<LoginProvider>;
          readonly harness: string | null;
          readonly dotfiles: ReadonlyArray<{
            readonly data: string;
            readonly manager: string;
            readonly bootstrap: boolean;
          }>;
        };
      };
    }) {
      const { sessionId, workspace, workspaceImage } = input;
      if (input.warmHarness !== undefined) {
        yield* forkHarnessWarmup(sessionId, workspace, input.warmHarness);
      }
      const launchLayout = input.layout?.launch ?? SHARED_AS_BEFORE;
      // The layout's own script rides the helper's exec (docs/adr/0016, Performance: no new
      // exec on the cold path): the image probe, and in the person layout every person's user,
      // home and saved directory, made before anything runs as them.
      // Each person prepare makes gets their Mend token and git author in the same exec
      // (docs/adr/0016, decision 4), through a pickup ticket of their own: only the ticket
      // rides the exec's arguments, and the token is minted when the exec redeems it.
      const identityTickets =
        input.layout === undefined
          ? null
          : yield* layoutSteps.prepareTickets({
              layout: launchLayout,
              launchId: input.layout.launchId,
              sessionId,
              worktreeId: input.layout.worktreeId,
            });
      const layoutScript = layoutSteps.prepareScript(
        launchLayout,
        { harnessHome: HARNESS_HOME_MOUNT_PATH, repo: "/workspace/repo" },
        identityTickets,
      );
      const stop = (message: string) =>
        input.onFailure(message).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: a provisioning failure was not reported",
          }),
          Effect.andThen(
            input.abandon === undefined
              ? sealantWorkspaces.stopWorkspace(workspace.id).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: stop workspace failed; skipped",
                  }),
                )
              : input.abandon(workspace, message),
          ),
        );
      // The helper reaches everyone through PATH, not prompt engineering.
      // Git's ssh becomes the transport shim the same way: system config, so
      // every process in the workspace — agent, shell, service — pushes and
      // fetches through the host with zero credentials in the container.
      // ssh.variant=ssh keeps ports and protocol v2 working through it.
      // Touches /usr/local and system git config, never $HOME, so it is
      // safe before any state restore.
      //
      // A captured workspace mounts nothing (ADR-0002), so the socket dir that carries the two
      // scripts never arrives: they are written into it here instead, and reach this machine
      // over the session endpoint. Without this, both paths above named files that did not
      // exist, and every push, fetch and `mend service` inside a captured session failed.
      const notInstalled = (detail: Record<string, unknown>) =>
        Effect.logWarning(
          "session engine: the mend helper and git transport were not installed in the workspace",
        ).pipe(Effect.annotateLogs({ sessionId, ...detail }));
      // Codex's system default comes first, on its own: it never fails the helper's status.
      const helper =
        `${codexSystemConfigScript()}; ${
          !input.captured
            ? ""
            : `${workspaceScriptStaging(SESSION_SOCKET_MOUNT_PATH, {
                gitCredentialHelper: launchLayout.layout === "person",
              })} && `
        }` +
        `ln -sf ${SESSION_SOCKET_MOUNT_PATH}/bin/mend /usr/local/bin/mend && ` +
        `git config --system core.sshCommand ${SESSION_SOCKET_MOUNT_PATH}/bin/mend-git-ssh && ` +
        `git config --system ssh.variant ssh`;
      // The session still launches: an agent can work without a remote. It must not be
      // silent, though: that is how a workspace with no git transport went unnoticed.
      const installHelper = sealantProcesses
        .exec(workspace.id, [
          "sh",
          "-c",
          layoutScript === null ? helper : `( ${helper} ); h=$?\n${layoutScript}\nexit $h`,
        ])
        .pipe(
          // The exec that carried the identity tickets has ended: none is redeemable after it.
          Effect.ensuring(
            Effect.sync(() => {
              for (const ticket of identityTickets?.values() ?? []) discardPickup(ticket);
            }),
          ),
          Effect.tap((result) =>
            result.exitCode !== 0
              ? notInstalled({ exitCode: result.exitCode })
              : Effect.sync(() => {
                  if (input.captured) helperStagedIn.add(workspace.id);
                }),
          ),
          Effect.map((result) => result.stdout),
          Effect.catch((error) => notInstalled({ message: error.message }).pipe(Effect.as(""))),
        );
      // What prepare found about the layout, recorded; a refusal stops the executor here.
      const settleLayout = (stdout: string) =>
        input.layout === undefined
          ? Effect.succeed<PrepareOutcome>({ layout: "shared", fallback: null })
          : layoutSteps
              .settlePrepare({
                layout: launchLayout,
                launchId: input.layout.launchId,
                worktreeId: input.layout.worktreeId,
                workspace,
                stdout,
                fallback: input.layout.fallback,
                onSshReset: remoteSshResetLine(sessionId),
              })
              .pipe(onFailureOrDefect((cause) => stop(failureWords(cause))));
      // In the person layout the people exist before the setup commands, which run as the
      // launcher (docs/adr/0016, decision 1); otherwise the setup runs first, as before.
      const person = launchLayout.layout === "person";
      const prepared = person ? yield* settleLayout(yield* installHelper) : null;
      const setupUser =
        launchLayout.layout === "person" && prepared?.layout === "person"
          ? processUserOf(launchLayout.launcher)
          : undefined;
      let setupSkippedFrom: number | null = null;
      if (input.purpose === "setup") {
        yield* Effect.logInfo("session engine: image setup skipped · setup session").pipe(
          Effect.annotateLogs({ sessionId, workspaceId: workspace.id }),
        );
      } else if (
        workspaceImage.mode === "custom" &&
        workspaceImage.setupCommands.length > 0 &&
        input.restoredFrom !== null
      ) {
        // Only the workspace-mutating setup commands are skipped: the helper and the git
        // transport below touch /usr/local/bin and system git config, never the worktree.
        setupSkippedFrom = input.restoredFrom;
        yield* Effect.logInfo(`session engine: ${setupSkippedWords(input.restoredFrom)}`).pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId: workspace.id,
            commands: workspaceImage.setupCommands.length,
          }),
        );
      } else if (workspaceImage.mode === "custom") {
        // Custom-image setup commands run in the fresh workspace BEFORE anything else (the
        // harness launch). They are part of the image contract, so a failing one fails the
        // provision loudly instead of handing the agent a half-prepared environment.
        // Setup commands get the worktree's resources too: a migration in one finds its database.
        const setupEnv =
          workspaceImage.setupCommands.length === 0
            ? {}
            : yield* sessions.byId(sessionId).pipe(
                Effect.flatMap((session) => resourceEnvOf(session, workspace, null, false)),
                Effect.orElseSucceed(() => ({})),
              );
        for (const command of workspaceImage.setupCommands) {
          const result = yield* sealantProcesses
            .exec(
              workspace.id,
              withEnvArgv(setupEnv, ["sh", "-lc", command]),
              setupUser === undefined ? undefined : { user: setupUser },
            )
            .pipe(
              onFailureOrDefect((cause) =>
                input
                  .onFailure(
                    failureWords(cause),
                    Option.getOrUndefined(Cause.findErrorOption(cause)),
                  )
                  .pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "session engine: a provisioning failure was not reported",
                    }),
                  ),
              ),
            );
          if (result.exitCode !== 0) {
            const message = `setup command failed (exit ${result.exitCode}): ${command}`;
            yield* stop(message);
            return yield* new SessionLaunchSetupError({ sessionId, command, message });
          }
        }
      }
      const outcome = prepared ?? (yield* settleLayout(yield* installHelper));
      // A person executor: the worktree runs per person from now on, so the migration of its
      // old shared home reads its last shared-layout capture, off the launch path (decision
      // 14). A worktree whose migration is final reads one row and stops there.
      if (outcome.layout === "person" && input.layout !== undefined) {
        yield* forkMigration(input.layout.worktreeId);
      }
      return {
        setupSkippedFrom,
        layout: outcome.layout,
        fallback: outcome.layout === "shared" ? outcome.fallback : null,
        opencode: outcome.layout === "person" ? outcome.opencode : [],
        dotfilesNotApplied:
          outcome.layout === "shared" ? (outcome.dotfilesNotApplied ?? null) : null,
      };
    });

    return ExecutorPrep.of({ prepareExecutor });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorPrep,
    never,
    | SealantPlatformServices
    | CaptureDrainPolicy
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | ExecutorPickups
    | PreReleaseMigration
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorPrep,
    never,
    | SealantPlatformServices
    | UserGitAuthorRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | WorktreesRepo
    | SessionRepository
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | UserAgentLoginsRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionLaunchRecordsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          ExecutorPickups.layer,
          SessionPrincipals.layer,
          SessionWords.layer,
          PreReleaseMigration.layer,
        ),
      ),
    ),
  );
}
