import {
  type OrganizationSettingsRepo,
  ProjectRepositories,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
} from "@mend/db";
import {
  SessionsRepo,
  HotWorkspacesRepo,
  WorktreesRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
} from "@mend/db";
import { SessionId, type ProjectId, type WorktreeId } from "@mend/domain";
import {
  type Session,
  type Project,
  LAUNCH_INSTALLING,
  launchLogInstalled,
  launchLogInstalling,
  launchLogInstallUnfinished,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type ProcessUser,
  SealantPlatformError,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  decodeManifest,
  bulkSectionFor,
  git,
  bulkSectionsByPlatform,
  DeploymentConfig,
} from "@mend/store";
import type { GitError } from "@mend/store";
import { type WorkspaceCaptureSource } from "@sealant/sdk";
import { Effect, Option, Result, Config, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  PLATFORM_PROBE_SCRIPT,
  platformKeyOf,
  detectInstallCommand,
  parseNpmMirrorUrl,
  runInstallCommand,
  dependencyInstallDoneLine,
} from "../../dependency-cache.ts";
import { EXECUTOR_SOCKET_CHANNEL_URL } from "../../executor-sockets.ts";
import { narrowsToOwnLogin } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { type PlacedCheckout, placedCheckouts } from "../../placed-checkouts.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import type { SessionRepositoryError } from "../../session-repository.ts";
import { withEnvArgv, dependencyInstallSkippedWords } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";

/** What CaptureLaunchSetup offers the rest of the engine. */
export interface CaptureLaunchSetupShape {
  readonly captureSourceFor: (
    sessionId: SessionId,
    secretEnv: Record<string, string>,
    overSocket?: boolean,
  ) => Effect.Effect<{ readonly source: WorkspaceCaptureSource } | null>;
  readonly ensureCaptureZero: (
    projectId: ProjectId,
    worktreeId: WorktreeId,
  ) => Effect.Effect<void, SessionRepositoryError>;
  readonly restoredCaptureOf: (worktreeId: WorktreeId) => Effect.Effect<number | null>;
  readonly installDependenciesIfNeeded: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    user?: ProcessUser,
  ) => Effect.Effect<string | null, GitError | SealantPlatformError>;
  readonly sessionChannelLaunchEnv: (
    sessionId: SessionId,
    launchId: string,
  ) => Effect.Effect<
    | {
        env: { MEND_SESSION_ENDPOINT?: never; MEND_SESSION_ID?: never };
        secretEnv: { MEND_SESSION_TOKEN?: never };
      }
    | {
        env: { MEND_SESSION_ENDPOINT: string; MEND_SESSION_ID: SessionId };
        secretEnv: { MEND_SESSION_TOKEN: string };
      }
  >;
  readonly selectedOnlyOf: (accountId: string | null, harness: string) => Effect.Effect<boolean>;
}

/**
 * What a capture launch carries into its executor: the capture source and session channel, capture
 * 0 for a new chain, the saved capture a worktree is laid down from, and dependency trees.
 */
export class CaptureLaunchSetup extends Context.Service<
  CaptureLaunchSetup,
  CaptureLaunchSetupShape
>()("@mend/sessions/engine/capture/CaptureLaunchSetup") {
  static readonly make: Effect.Effect<
    CaptureLaunchSetupShape,
    never,
    | HotWorkspacesRepo
    | SessionRepository
    | SessionPrincipals
    | DeploymentConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | SessionWords
    | SessionsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const channelTokens = yield* SessionChannelTokensRepo;
    const deployment = yield* DeploymentConfig;
    const sessions = yield* SessionsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const agentLogins = yield* UserAgentLoginsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const sessionRepo = yield* SessionRepository;
    const { capture } = yield* SessionPrincipals;
    const { resourceEnvOf, sayLaunchPhase, noteLaunchLog } = yield* SessionWords;

    // ── Capture mode (ADR-0002) ─────────────────────────────────────────────────
    /**
     * The create-request half of a capture launch: the `capture` source carrying the session
     * channel token (sealed by sealant into the boot env file as `SEALANT_CAPTURE_TOKEN`). Null
     * under the co-located store.
     */
    /**
     * What the daemon is told about dialling the channel and the object store (sealantd
     * ADR-0015 "Transport"). For network channels only what the operator stated goes over:
     * without a statement the daemon requires verified HTTPS and refuses to boot otherwise, and
     * Mend does not soften that on its own. `MEND_EXECUTOR_NETWORK=private` is the statement for
     * a plain-HTTP network channel. When `overSocket` is true (`capture.sock` / vsock), nothing
     * leaves this machine's local socket and the channel URL is `EXECUTOR_SOCKET_CHANNEL_URL`
     * (`http://mend:3106`), so `plaintext: true` is stated for that local socket even when
     * remote workspaces on the same server require verified HTTPS (`compose.remote-endpoints.yaml`).
     */
    const captureTransport = (overSocket = false): Pick<WorkspaceCaptureSource, "transport"> => {
      const stated = deployment.executorTransport;
      const transport = {
        ...(overSocket || stated?.plaintext ? { plaintext: true } : {}),
        ...(stated?.channelCaPem === undefined ? {} : { channelCaPem: stated.channelCaPem }),
        ...(stated?.objectCaPem === undefined ? {} : { objectCaPem: stated.objectCaPem }),
      };
      return Object.keys(transport).length === 0 ? {} : { transport };
    };

    const captureSourceFor = (
      sessionId: SessionId,
      secretEnv: Record<string, string>,
      /**
       * The executor dials Mend through its `capture.sock`: the plan's URL is plain HTTP to
       * Mend's channel, whatever address the channel is published at, since nothing leaves the
       * socket but what Mend relays.
       */
      overSocket = false,
    ): Effect.Effect<{ readonly source: WorkspaceCaptureSource } | null> =>
      Effect.gen(function* () {
        if (capture === null) return null;
        const published = deployment.sessionEndpoint;
        const token = secretEnv["MEND_SESSION_TOKEN"];
        if (published === undefined || token === undefined) {
          return yield* Effect.die(
            new Error("capture mode: a launch needs the session channel token"),
          );
        }
        const endpoint = overSocket ? { url: EXECUTOR_SOCKET_CHANNEL_URL } : published;
        const session = yield* sessions.byId(sessionId).pipe(Effect.option);
        if (Option.isNone(session)) {
          // A standby executor: no worktree yet, so none is named — the daemon takes the
          // placeholder from the channel's plan answer, and its replan at claim takes the
          // worktree (`hot-pool.ts` "Capture-mode standby").
          const entry = yield* hotWorkspaces.byId(sessionId);
          if (entry === null) {
            return yield* Effect.die(
              new Error("capture mode: a workspace needs its session row or its standby row"),
            );
          }
          return {
            source: {
              kind: "capture",
              endpoint: endpoint.url,
              token,
              harnessHome: HARNESS_HOME_MOUNT_PATH,
              ...captureTransport(overSocket),
            },
          };
        }
        return {
          source: {
            kind: "capture",
            endpoint: endpoint.url,
            // The folder around the repositories, in a worktree of several: what its plan names.
            worktreeId: sessionRootOf(session.value),
            token,
            harnessHome: HARNESS_HOME_MOUNT_PATH,
            ...captureTransport(overSocket),
          },
        };
      });

    /**
     * Capture 0 for a worktree that has no chain yet: one made before captures (the deprecated
     * co-located store, or an install upgraded across decision 8) is attached now, so capture 0
     * carries its directory's current files (ADR-0002 "Consequences", amended). A no-op once
     * the chain has a head, and under the co-located store.
     */
    const ensureCaptureZero = Effect.fnUntraced(function* (
      projectId: ProjectId,
      worktreeId: WorktreeId,
    ) {
      if (capture === null || sessionRepo.attachWorktree === undefined) return;
      const chain = yield* capture.chains.headOf(worktreeId);
      if (chain?.head !== null && chain?.head !== undefined) return;
      yield* sessionRepo.attachWorktree(projectId, worktreeId);
    });

    /**
     * The saved capture a new executor lays the worktree down from (review 2026-09-28 (15) #1):
     * the head once the chain is past capture 0; null when the worktree is laid down fresh
     * (capture 0, no chain yet) and outside capture mode. Read under the launch's own lease
     * claim, so nothing registers between this read and the executor's plan.
     */
    const restoredCaptureOf = (worktreeId: WorktreeId): Effect.Effect<number | null> =>
      capture === null
        ? Effect.succeed(null)
        : capture.chains
            .headOf(worktreeId)
            .pipe(Effect.map((chain) => (chain !== null && chain.headN >= 1 ? chain.headN : null)));

    /** The dependency tree of one repository of the worktree, in its own directory. */
    const installInCheckout = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      platform: string,
      checkout: PlacedCheckout,
      user: ProcessUser | undefined,
    ) {
      if (capture === null) return null;
      const head = (yield* capture.chains.headOf(checkout.worktree.id))?.head ?? null;
      const read =
        head === null
          ? null
          : yield* capture.blobs.get(head.manifestKey).pipe(
              Effect.flatMap((bytes) => decodeManifest(head.manifestKey, bytes)),
              Effect.map((manifest) => manifest.sections),
              Effect.result,
            );
      if (head !== null && read !== null && Result.isFailure(read)) {
        yield* Effect.logWarning(
          "session engine: dependency install skipped · manifest unavailable",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            platform,
            captureN: head.n,
            error: String(read.failure),
          }),
        );
        return dependencyInstallSkippedWords(head.n, checkout.name);
      }
      const sections = read === null || Result.isFailure(read) ? null : read.success;
      // What `plan.get` answered this executor: the head's tree for its platform, the head's
      // `bulk` or one its `other_bulk` carries (sealantd PR #101), else nothing to restore.
      const bulk = sections === null ? "pending" : bulkSectionFor(sections, platform);
      if (bulk !== "pending") {
        yield* Effect.logInfo("session engine: dependency tree observed for this platform").pipe(
          Effect.annotateLogs({ sessionId: session.id, platform, captureN: head?.n ?? null }),
        );
        return null;
      }
      const { repository, worktree, name } = checkout;
      const command =
        repository.installCommand ??
        detectInstallCommand(
          (yield* git(["ls-tree", "--name-only", worktree.baseSha], repository.storePath))
            .split("\n")
            .filter((entry) => entry !== ""),
        );
      if (command === null) {
        yield* Effect.logInfo(
          "session engine: dependency install skipped · no install command",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, platform }));
        return null;
      }
      // The server's npm mirror (`mend server setup`): the install goes through it when the
      // project and the person set no registry of their own. Unset or unreadable: no mirror.
      const npmMirror =
        worktree.sessionRuntime === "boat"
          ? null
          : parseNpmMirrorUrl(
              yield* Config.String("MEND_NPM_MIRROR_URL").pipe(
                Config.withDefault(""),
                Effect.orElseSucceed(() => ""),
              ),
            );
      yield* Effect.logInfo("session engine: dependency install · running").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          platform,
          capturedFor: sections === null ? [] : [...bulkSectionsByPlatform(sections).keys()],
          command,
        }),
      );
      // Said on the session line while it runs: on a cold machine it can take minutes.
      yield* sayLaunchPhase(session.id, LAUNCH_INSTALLING, launchLogInstalling(command, name));
      // The install gets the worktree's resources, as every process in it does: a postinstall
      // that migrates finds its database.
      const installEnv = yield* resourceEnvOf(session, workspace, null, false);
      // Counted from each exec's output and dropped: the lines carry the count, never the
      // text. A shortened install that failed on fetch retries runs once more with pnpm's
      // defaults, and says so on its own line.
      const outcome = yield* runInstallCommand(
        command,
        (script) =>
          sealantProcesses.exec(workspace.id, withEnvArgv(installEnv, ["sh", "-lc", script]), {
            cwd: checkout.path,
            ...(user === undefined ? {} : { user }),
          }),
        npmMirror,
      ).pipe(
        Effect.annotateLogs({ sessionId: session.id, platform, command }),
        Effect.tapError(() => noteLaunchLog(session.id, launchLogInstallUnfinished(name))),
      );
      yield* noteLaunchLog(session.id, launchLogInstalled(outcome.exitCode, name));
      yield* Effect.logInfo(dependencyInstallDoneLine(outcome.exitCode, outcome.fetchRetries)).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          platform,
          command,
          fetchRetries: outcome.fetchRetries,
          retriedWithDefaults: outcome.retriedWithDefaults,
          npmMirror: outcome.npmMirror,
          stderr: outcome.exitCode === 0 ? "" : outcome.stderr.slice(-400),
        }),
      );
      return null;
    });

    /**
     * Dependency trees (ADR-0002 amended 2026-09-13, decisions 2 and 9): the head the executor
     * materialised carries a bulk section only for the platform it was captured on. Observe
     * this executor's platform with one exec; when the head has no tree for it, run the
     * project's install command (the setting, else the lockfile's) in the workspace before the
     * harness starts. Lines, never verdicts: a failing install is the agent's to see next.
     *
     * Only a manifest that was read can say the platform has no tree (review 2026-09-28 (16)
     * #1). A failed or undecodable read runs no installer: the executor may have restored a
     * tree for this platform, with the user's edits in it, and `npm ci` would replace them.
     * The words for the session line are returned. With the manifest read, the install runs
     * only on a fresh worktree (no head) or when no tree for this platform was restored:
     * sealantd carries the restored `bulk` forward into every capture it registers after the
     * restore, so a later head still names it.
     *
     * "Automatic install" off: no install command runs, detected or saved. This decides only
     * what runs here; the tree the executor restored from the head, or a standby from the shared
     * cache (its plan, before this launch), is laid down either way. A cold launch never reads
     * the shared cache (`dependency-cache.ts`).
     */
    const installDependenciesIfNeeded = Effect.fn("SessionEngine.installDependenciesIfNeeded")(
      function* (
        session: Session,
        project: Project,
        workspace: WorkspaceRef,
        /** In a person-layout executor the install runs as the launcher (docs/adr/0016). */
        user?: ProcessUser,
      ) {
        if (capture === null || session.purpose === "setup") return null;
        if (!project.installEnabled) {
          yield* Effect.logInfo(
            "session engine: dependency install skipped · automatic install off",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, projectId: project.id }));
          return null;
        }
        const probe = yield* sealantProcesses.exec(workspace.id, [
          "sh",
          "-c",
          PLATFORM_PROBE_SCRIPT,
        ]);
        const platform = platformKeyOf(probe.stdout);
        if (platform === null) {
          yield* Effect.logInfo(
            "session engine: dependency install skipped · platform unknown",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, probe: probe.stdout.slice(0, 80) }));
          return null;
        }
        // One after another: they share the machine and the package manager's store, and the
        // session line says one command at a time.
        const skipped = yield* Effect.forEach(
          yield* placedCheckouts(worktreesRepo, session.worktreeId),
          (checkout) => installInCheckout(session, workspace, platform, checkout, user),
        );
        const words = skipped.filter((line) => line !== null);
        return words.length === 0 ? null : words.join(" · ");
      },
    );

    /**
     * The network session channel (docs/KUBERNETES.md): when configured, every workspace is
     * told where the channel is and handed a per-session bearer token through the SECRET env
     * channel (so the platform's recorder redacts it). The token grants exactly what the
     * socket grants — this session's closures — and is revoked with the workspace.
     */
    const sessionChannelLaunchEnv = (sessionId: SessionId, launchId: string) =>
      Effect.gen(function* () {
        const endpoint = deployment.sessionEndpoint;
        if (endpoint === undefined) {
          return { env: {}, secretEnv: {} };
        }
        // A token for this launch alone (cross-repo decision 5): another launch's stays valid.
        const token = yield* channelTokens.issue(sessionId, launchId);
        return {
          env: { MEND_SESSION_ENDPOINT: endpoint.url, MEND_SESSION_ID: sessionId },
          secretEnv: { MEND_SESSION_TOKEN: token },
        };
      });

    /**
     * Whether a person chose "Give my sessions only the selected agent's login": asked only
     * where it decides something, a Claude or Codex start of their own.
     */
    const selectedOnlyOf = (accountId: string | null, harness: string) =>
      accountId === null || !narrowsToOwnLogin(harness)
        ? Effect.succeed(false)
        : agentLogins.forUser(accountId).pipe(Effect.map((setting) => setting.selectedOnly));

    return CaptureLaunchSetup.of({
      captureSourceFor,
      ensureCaptureZero,
      restoredCaptureOf,
      installDependenciesIfNeeded,
      sessionChannelLaunchEnv,
      selectedOnlyOf,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureLaunchSetup,
    never,
    | HotWorkspacesRepo
    | SessionRepository
    | SessionPrincipals
    | DeploymentConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | SessionWords
    | SessionsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureLaunchSetup,
    never,
    | SessionLaunchRecordsRepo
    | HotWorkspacesRepo
    | SessionRepository
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, SessionWords.layer)),
    ),
  );
}
