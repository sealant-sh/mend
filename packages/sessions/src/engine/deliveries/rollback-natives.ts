import { createHash } from "node:crypto";
import * as path from "node:path";

import { type AgentStartOptions, nativeBootstrapArgv } from "@mend/agent-protocol";
import { SessionProcessesRepo, SessionHistoryRepo, HarnessLayoutsRepo } from "@mend/db";
import { SessionProcessId, SealantRunId } from "@mend/domain";
import {
  type RollbackOperation,
  type HistoryNativeBinding,
  type LaunchStart,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  type RollbackRefusedError,
} from "@mend/domain/workbench";
import { SealantClient, PersonLayoutPlatform } from "@mend/sealant";
import { Effect, Context, Layer } from "effect";

import { conversationArgv, type ConversationHarness } from "../../conversation-home.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { historyBindingPaths } from "../../history-binding.ts";
import { MEND_AGENT_PROCESS_ENV } from "../../mend-mcp/caller.ts";
import { mcpPersonOf } from "../../mend-mcp/personal.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { ProtocolHost, protocolPipeOf } from "../../protocol-host.ts";
import { type RollbackRuntime } from "../../session-rollback.ts";
import { type RollbackNativeRun } from "../deliveries.ts";
import { type PersonExec, rollbackRefused, neverShared } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { WorkspaceProvisioning } from "../provisioning.ts";

/** The native half of a rollback: the agent's history placed back in the workspace and the process that replaces the agent. */
export interface RollbackNativesShape {
  /**
   * The native half of a rollback's continuation: stops the session's writers, places the
   * recovered history in the workspace and starts the candidate process that will replace the
   * agent (`RollbackRuntime.prepareNative`). `run` carries what the continuation already holds.
   */
  readonly prepareRollbackNative: (
    run: RollbackNativeRun,
    current: RollbackOperation,
    boundary: Parameters<RollbackRuntime["prepareNative"]>[1],
  ) => Effect.Effect<
    {
      verifiedDigest: string;
      location: "holderHome" | "revisionHome";
      ownerId: string;
      key: string;
      provider: ConversationHarness;
      providerSessionId: string;
    },
    RollbackRefusedError,
    never
  >;
}

/** The native half of a rollback: the agent's history placed back in the workspace and the process that replaces the agent. */
export class RollbackNatives extends Context.Service<RollbackNatives, RollbackNativesShape>()(
  "@mend/sessions/engine/deliveries/RollbackNatives",
) {
  static readonly make: Effect.Effect<
    RollbackNativesShape,
    never,
    | SealantClient
    | ProtocolHost
    | SessionProcessesRepo
    | SessionHistoryRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceProvisioning
  > = Effect.gen(function* () {
    const sealant = yield* SealantClient;

    const protocolHost = yield* ProtocolHost;

    const processes = yield* SessionProcessesRepo;

    const history = yield* SessionHistoryRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;

    const personPlatform = yield* PersonLayoutPlatform;

    const { layoutSteps, requireSharedLoginHolder, bindConversationProcess } =
      yield* ExecutorLayouts;

    const {
      writeWorkspaceFiles,
      peopleLiveIn,
      deliverNativeBootstrap,
      startInConversation,
      personalMcpFor,
    } = yield* WorkspaceProvisioning;

    /**
     * The native half of a rollback's continuation: stops the session's writers, places the
     * recovered history in the workspace and starts the candidate process that will replace the
     * agent (`RollbackRuntime.prepareNative`). `run` carries what the continuation already holds.
     */
    const prepareRollbackNative = (
      run: RollbackNativeRun,
      current: RollbackOperation,
      boundary: Parameters<RollbackRuntime["prepareNative"]>[1],
    ) => {
      const {
        claimed,
        actor,
        check,
        harness,
        workspace,
        workspaceId,
        launchId,
        session,
        liveSession,
        binding,
        stopWriters,
        flush,
        setCandidate,
      } = run;
      return Effect.gen(function* () {
        const attempt = current.nativeAttempts?.at(-1);
        if (
          attempt === undefined ||
          attempt.generation !== claimed.generation ||
          attempt.actorId !== actor
        )
          return yield* rollbackRefused(
            "authority_uncertain",
            "This continuation has no persisted native preparation location.",
          );
        const candidateKey = attempt.key;
        yield* check();
        if ((yield* personPlatform.loginOf(actor, harness))._tag !== "active")
          return yield* rollbackRefused(
            "login_required",
            "Your provider login is no longer active. The original save remains retained.",
          );
        const as = yield* layoutSteps.processAs({
          workspace,
          launchId,
          accountId: actor,
          sessionId: session.id,
          worktreeId: session.worktreeId,
          harness,
          live: peopleLiveIn(workspaceId),
        });
        if (as === null) yield* requireSharedLoginHolder(liveSession, actor);
        const person = yield* harnessLayouts.ensureIdentity(actor);
        const personExec: PersonExec | undefined =
          as === null
            ? undefined
            : {
                person,
                user: as.user,
                sessionId: session.id,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
              };
        const placement = {
          location: as === null ? "holderHome" : "revisionHome",
          ownerId: actor,
          key: candidateKey,
        } satisfies Pick<HistoryNativeBinding, "location" | "ownerId" | "key">;
        const paths = historyBindingPaths(placement, session.id);
        const root = paths.seed;
        yield* writeWorkspaceFiles(
          session,
          workspace,
          [
            {
              path: `${root}/.mend-history`,
              bytes: new TextEncoder().encode(current.id),
              absent: true,
              within: {
                root: personExec?.places.saved ?? HARNESS_HOME_MOUNT_PATH,
                directoryMode: 0o700,
                fileMode: 0o600,
              },
            },
          ],
          "workspace-files",
          personExec,
        );
        const seed =
          boundary.nativeSeedId === null ? null : yield* history.seed(boundary.nativeSeedId);
        if (boundary.nativeSeedId !== null && seed === null)
          return yield* rollbackRefused(
            "boundary_unavailable",
            "The exact native prefix is no longer retained.",
          );
        if (
          seed === null &&
          (boundary.anchor.kind !== "threadStart" ||
            boundary.originProof?.beforeFirstDispatch !== true)
        )
          return yield* rollbackRefused(
            "boundary_unavailable",
            "This boundary has no proved empty native origin.",
          );
        const bootstrap: NonNullable<AgentStartOptions["nativeBootstrap"]> =
          seed === null
            ? {
                kind: "emptyOrigin",
                purpose: "rollback",
                childSessionId: candidateKey,
              }
            : yield* deliverNativeBootstrap(
                seed,
                session,
                workspace,
                root,
                paths.home,
                candidateKey,
                "rollback",
                personExec,
              );
        const start: LaunchStart = {
          mode: "protocol",
          model: boundary.selection.model ?? undefined,
          effort: boundary.selection.effort ?? undefined,
        };
        const composed = composeProtocolArgv(harness, start);
        if (composed instanceof ProtocolHarnessUnsupportedError)
          return yield* rollbackRefused("unsupported_native_format", composed.message);
        const handed =
          as === null
            ? { env: {}, fence: null, login: undefined }
            : yield* startInConversation({
                session: liveSession,
                workspace,
                launchId,
                conversation: {
                  harness,
                  owner: actor,
                  move: false,
                  revisionKey: candidateKey,
                },
                sender: actor,
                personEnv: as?.env ?? {},
                providerSessionId: null,
                model: boundary.selection.model,
                stop: null,
              });
        const processId = SessionProcessId.make(`history-${current.id}-${claimed.generation}`);
        // The actor's own MCP servers (docs/adr/0024): a shared home is
        // theirs here (`requireSharedLoginHolder`).
        const personal = yield* personalMcpFor({
          session: liveSession,
          workspace,
          harness,
          person: mcpPersonOf({
            runsAs: as === null ? null : actor,
            holder: actor,
            sessionOwner: liveSession.ownerUserId,
            onceShared: !neverShared(liveSession),
            terminal: false,
          }),
          as: as === null ? null : { accountId: actor, user: as.user },
        });
        const argv = nativeBootstrapArgv(
          conversationArgv({
            harness,
            argv: composed,
            resumePath: null,
            terminal: false,
            login: handed.login,
            mcp: personal.mcp,
          }),
          bootstrap,
        );
        yield* check();
        const pipe = yield* sealant.openSession(workspace.id, argv, {
          mode: "pipe",
          cwd: "/workspace/repo",
          ...(as === null ? {} : { user: as.user }),
          env: { ...handed.env, [MEND_AGENT_PROCESS_ENV]: processId },
          metadata: {
            historyOperation: current.id,
            historyGeneration: claimed.generation,
          },
        });
        const process = yield* processes.create({
          id: processId,
          sessionId: session.id,
          sealantWorkspaceId: workspaceId,
          sealantSessionId: pipe.id,
          sealantRunId: SealantRunId.make(pipe.runId),
          kind: "agent-protocol",
          harness,
          label: "history preparation",
          // What every process row records: the command before Mend's flags.
          argv: composed,
          launchCorrelationId: `history-${current.id}-${claimed.generation}`,
          runsAs: actor,
          providerSessionId: harness === "claude" ? candidateKey : null,
        });
        setCandidate(process);
        if (handed.fence !== null) yield* bindConversationProcess(process, handed.fence);
        if (
          protocolHost.prepareHistoryReplacement === undefined ||
          protocolHost.stopHistoryReplacement === undefined
        )
          return yield* rollbackRefused(
            "native_preparation_failed",
            "The protocol host does not support retained history preparation.",
          );
        const native = yield* protocolHost.prepareHistoryReplacement({
          process,
          pipe: protocolPipeOf(sealant, workspaceId, pipe.id),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          model: boundary.selection.model ?? undefined,
          effort: boundary.selection.effort ?? undefined,
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: () => Effect.void,
          },
          nativeBootstrap: bootstrap,
          launchedWithLoginOf: actor,
          runsAs: actor,
          historyCandidate: {
            operationId: current.id,
            sourceProviderSessionId: binding?.providerSessionId ?? session.providerSessionId,
            key: candidateKey,
            actorId: actor,
          },
        });
        yield* protocolHost.stopHistoryReplacement(
          process.id,
          stopWriters([process]).pipe(
            Effect.as(true),
            // Said as this preparation's own refusal, as every failure below is.
            Effect.mapError((error) => rollbackRefused("native_preparation_failed", error.message)),
          ),
        );
        return {
          provider: harness,
          providerSessionId: native,
          ...placement,
          verifiedDigest: createHash("sha256")
            .update(
              JSON.stringify({
                boundary: boundary.id,
                seed: seed?.manifest.manifestDigest ?? null,
                native,
              }),
            )
            .digest("hex"),
        };
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "RollbackRefusedError"
            ? error
            : rollbackRefused("native_preparation_failed", error.message),
        ),
      );
    };

    return RollbackNatives.of({ prepareRollbackNative });
  });
  static readonly layerNoDeps: Layer.Layer<
    RollbackNatives,
    never,
    | SealantClient
    | ProtocolHost
    | SessionProcessesRepo
    | SessionHistoryRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceProvisioning
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RollbackNatives,
    never,
    | ProtocolHost
    | (
        | import("../../capture-runtime.ts").CaptureDrainPolicy
        | import("@mend/db").SessionsRepo
        | import("@mend/db").SessionRunsRepo
        | import("@mend/db").WorktreesRepo
        | import("../session-scope-registry.ts").SessionScopeRegistry
        | import("@mend/store").DeploymentConfig
        | import("@mend/db").OrganizationSettingsRepo
        | import("../../capture-runtime.ts").CaptureRuntime
        | import("@mend/network").NetworkConfig
        | SealantClient
        | import("../../resources/runtime.ts").ResourceRuntime
        | import("@mend/db").AgentConversationRepo
        | import("@mend/db").HotWorkspacesRepo
        | import("@mend/db").UserDotfilesRepo
        | import("@mend/db").SecretFilesRepo
        | SessionProcessesRepo
        | import("@mend/db").ServicesRepo
        | import("@mend/db").ServiceForwardsRepo
        | import("@mend/db").ProjectsRepo
        | import("@mend/db").RemovalFencesRepo
        | SessionHistoryRepo
        | import("@mend/db").ImportedConversationsRepo
        | import("@mend/db").SessionRepositoriesRepo
        | import("@mend/db").OrganizationsRepo
        | import("@mend/store").SecretCipher
        | import("@mend/store").MendKeys
        | import("@mend/store").AgentBridge
        | HarnessLayoutsRepo
        | PersonLayoutPlatform
        | import("@mend/db").SessionChannelTokensRepo
        | import("@mend/db").UserAgentLoginsRepo
        | import("@mend/db").AgentMemoryRepo
        | import("@mend/db").SetupRunsRepo
        | import("../../session-repository.ts").SessionRepository
        | import("@mend/db").UserGitAuthorRepo
        | import("@mend/db").McpServersRepo
        | import("@mend/db").DopplerRepo
        | import("@mend/db").SessionPagesRepo
        | import("@mend/db").ServiceObservationsRepo
        | import("@mend/db").PreviewsRepo
        | import("../../service-host.ts").ServiceHost
        | import("@mend/db").WorktreeChangesRepo
        | import("../../worktree-reads.ts").WorktreeReads
        | import("@mend/db").CheckpointsRepo
        | import("@mend/store").SourcePolicy
        | import("@mend/db").InstanceRolesRepo
        | import("../../harness-layout-steps.ts").HarnessLayoutConfig
        | import("../../resources/status-reads.ts").ResourceStatusReads
        | import("@mend/db").BoatKeysRepo
        | import("@mend/store").DotfilesStore
        | import("../../dotfiles.ts").DotfilesCloner
        | import("@mend/db").SkillsRepo
        | import("@mend/db").PiProfilesRepo
        | import("@mend/db").ScreensRepo
        | import("@mend/db").ReferencesRepo
        | import("@mend/db").ProjectMountsRepo
        | import("@mend/db").ProjectLinksRepo
        | import("@mend/db").FoldersRepo
        | import("../../access-policy.ts").AccessPolicyStore
        | import("@mend/db").ProjectEnvironmentRepo
        | import("@mend/db").ProjectSecretsRepo
        | import("@mend/db").ProjectClusterBindingsRepo
        | import("@mend/db").ProjectServiceRecipesRepo
      )
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(ExecutorLayouts.layer, WorkspaceProvisioning.layer)),
    ),
  );
}
