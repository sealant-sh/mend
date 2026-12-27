import { createHash } from "node:crypto";

import { type AgentStartOptions, nativeBootstrapArgv } from "@mend/agent-protocol";
import {
  SessionProcessesRepo,
  SessionHistoryRepo,
  LinuxIdentitiesRepo,
  type SessionsRepo,
  type SessionRunsRepo,
  type WorktreesRepo,
  type OrganizationSettingsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HotWorkspacesRepo,
  type UserDotfilesRepo,
  type SecretFilesRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type RemovalFencesRepo,
  type ImportedConversationsRepo,
  type SessionRepositoriesRepo,
  type OrganizationsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type SetupRunsRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { SessionProcessId, SealantRunId } from "@mend/domain";
import {
  type RollbackOperation,
  type HistoryNativeBinding,
  type LaunchStart,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  type RollbackRefusedError,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
  type SourcePolicy,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { conversationArgv, type ConversationHarness } from "../../conversation-home.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { historyBindingPaths } from "../../history-binding.ts";
import { MEND_AGENT_PROCESS_ENV } from "../../mend-mcp/caller.ts";
import { mcpPersonOf } from "../../mend-mcp/personal.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { protocolPipeOf } from "../../protocol-host/shared.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type RollbackRuntime } from "../../session-rollback.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { type RollbackNativeRun } from "../deliveries.ts";
import { type PersonExec, rollbackRefused, neverShared } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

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
    RollbackRefusedError
  >;
}

/** The native half of a rollback: the agent's history placed back in the workspace and the process that replaces the agent. */
export class RollbackNatives extends Context.Service<RollbackNatives, RollbackNativesShape>()(
  "@mend/sessions/engine/deliveries/RollbackNatives",
) {
  static readonly make: Effect.Effect<
    RollbackNativesShape,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceFiles
    | PersonDeliveries
    | NativeHistories
    | ConversationStarts
    | PersonalMcpDelivery
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const protocolHost = yield* ProtocolHost;
    const processes = yield* SessionProcessesRepo;
    const history = yield* SessionHistoryRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* LinuxIdentitiesRepo;
    const personPlatform = yield* PersonLayoutPlatform;

    const { layoutSteps, requireSharedLoginHolder, bindConversationProcess } =
      yield* ExecutorLayouts;

    const { writeWorkspaceFiles } = yield* WorkspaceFiles;
    const { peopleLiveIn } = yield* PersonDeliveries;
    const { deliverNativeBootstrap } = yield* NativeHistories;
    const { startInConversation } = yield* ConversationStarts;
    const { personalMcpFor } = yield* PersonalMcpDelivery;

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
        const pipe = yield* sealantProcesses.openSession(workspace.id, argv, {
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
          pipe: protocolPipeOf(sealantProcesses, workspaceId, pipe.id),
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
    | SealantPlatformServices
    | ProtocolHost
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceFiles
    | PersonDeliveries
    | NativeHistories
    | ConversationStarts
    | PersonalMcpDelivery
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RollbackNatives,
    never,
    | ProtocolHost
    | (
        | CaptureDrainPolicy
        | SessionsRepo
        | SessionRunsRepo
        | WorktreesRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
        | SealantPlatformServices
        | ResourceRuntime
        | ConversationAdmissionsRepo
        | ConversationDispatchRepo
        | ConversationSteersRepo
        | ConversationTurnsRepo
        | ConversationItemsRepo
        | ConversationRequestsRepo
        | ConversationTerminalTurnsRepo
        | ConversationProtocolStateRepo
        | HotWorkspacesRepo
        | UserDotfilesRepo
        | SecretFilesRepo
        | SessionProcessesRepo
        | ServicesRepo
        | ServiceForwardsRepo
        | ProjectsRepo
        | RemovalFencesRepo
        | SessionHistoryRepo
        | ImportedConversationsRepo
        | SessionRepositoriesRepo
        | OrganizationsRepo
        | SecretCipher
        | MendKeys
        | AgentBridge
        | LinuxIdentitiesRepo
        | PersonLayoutPlatform
        | SessionChannelTokensRepo
        | UserAgentLoginsRepo
        | AgentMemoryRepo
        | SetupRunsRepo
        | SessionRepository
        | UserGitAuthorRepo
        | McpServersRepo
        | DopplerRepo
        | SessionPagesRepo
        | ServiceObservationsRepo
        | PreviewsRepo
        | ServiceHost
        | WorktreeChangesRepo
        | WorktreeReads
        | CheckpointsRepo
        | SourcePolicy
        | InstanceRolesRepo
        | HarnessLayoutConfig
        | ResourceStatusReads
        | BoatKeysRepo
        | DotfilesStore
        | DotfilesCloner
        | SkillsRepo
        | PiProfilesRepo
        | ScreensRepo
        | ReferencesRepo
        | ProjectMountsRepo
        | ProjectLinksRepo
        | FoldersRepo
        | AccessPolicyStore
        | ProjectEnvironmentRepo
        | ProjectSecretsRepo
        | ProjectClusterBindingsRepo
        | ProjectServiceRecipesRepo
      )
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | AgentMemoryHomesRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          Layer.mergeAll(
            WorkspaceFiles.layer,
            PersonDeliveries.layer,
            NativeHistories.layer,
            Layer.mergeAll(NativeHistories.layer, ConversationStarts.layer),
            PersonalMcpDelivery.layer,
          ),
        ),
      ),
    ),
  );
}
