import { nativeBootstrapArgv } from "@mend/agent-protocol";
import {
  SessionProcessesRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  HotWorkspacesRepo,
  SessionHistoryRepo,
} from "@mend/db";
import { SessionProcessId, SealantWorkspaceId, SealantRunId, imageHasScreen } from "@mend/domain";
import { withPermissionDefaults } from "@mend/domain/workbench";
import { type SealantPlatformServices, SealantProcesses } from "@mend/sealant";
import { Effect, Option, Cause, Exit, Context, Layer } from "effect";

import { withClaudeSessionId } from "../../claude-settings.ts";
import { withCodexLogin } from "../../codex-login.ts";
import { conversationArgv } from "../../conversation-home.ts";
import { withCodexMemoryOff, withHarnessSetup } from "../../harness-seeds.ts";
import { PersonalMcp, mcpPersonOf } from "../../mend-mcp/personal.ts";
import { personalPlaceOf, SHARED_PLACE } from "../../person-readers.ts";
import { onScreenPath, screenEnvOf } from "../../screen/script.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { neverShared } from "../executors.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { failureWords, onFailureOrDefect, untilRecorded, warnOnFailure } from "../unrecorded.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import {
  type FreshLaunchContext,
  type FreshLaunchError,
  launchEndWords,
} from "./fresh-launch-state.ts";
import type { FreshWorkspaceSetUp } from "./fresh-workspace-setup.ts";
import { launchModeOf, launchOpenOptions, withHarnessBootstrap } from "./launch-plan.ts";
import type { StartedAgent } from "./started-agent.ts";
import { LaunchSupervision } from "./supervision.ts";

/** A fresh launch's agent: its argv shaped, its conversation taken, its process opened and recorded. */
export interface FreshAgentStartsShape {
  /**
   * The agent's argv and home in the set-up workspace (logins, memory, MCP servers, a once-shared
   * conversation's home, a native fork or an imported conversation), the PTY opened as the person
   * it runs as, and its process row recorded with the run, the executor and the take's fence.
   */
  readonly startAgent: (
    ctx: FreshLaunchContext,
    setUp: FreshWorkspaceSetUp,
  ) => Effect.Effect<StartedAgent, FreshLaunchError>;
}

export class FreshAgentStarts extends Context.Service<FreshAgentStarts, FreshAgentStartsShape>()(
  "@mend/sessions/engine/launches/FreshAgentStarts",
) {
  static readonly make: Effect.Effect<
    FreshAgentStartsShape,
    never,
    | LaunchSupervision
    | SealantPlatformServices
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | HotWorkspacesRepo
    | SessionProcessesRepo
    | SessionHistoryRepo
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | DotfilesBootstraps
    | LaunchSteps
    | WorkspaceFiles
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | ProcessExits
    | ProcessWatch
  > = Effect.gen(function* () {
    const { launchRecords } = yield* LaunchSupervision;
    const sealantProcesses = yield* SealantProcesses;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const processes = yield* SessionProcessesRepo;
    const history = yield* SessionHistoryRepo;
    const { capture } = yield* SessionPrincipals;
    const { stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { bindConversationProcess } = yield* ExecutorLayouts;
    const { createSessionRun } = yield* SessionRunWrites;
    const { opencodeLaunchSnapshot } = yield* CapturedHomes;
    const { awaitBootstrap } = yield* DotfilesBootstraps;
    const { timeLaunchStep, displayOfLaunch } = yield* LaunchSteps;
    const { appendWorkspaceNote } = yield* WorkspaceFiles;
    const {
      withClaudeSettings,
      conversationOf,
      undeliveredImportOf,
      startInConversation,
      prepareImportedConversation,
    } = yield* ConversationStarts;
    const { prepareNativeFork } = yield* NativeHistories;
    const { personalMcpFor } = yield* PersonalMcpDelivery;
    const { closeProcessPty } = yield* ProcessExits;
    const { settleSession, endBrokenStart } = yield* ProcessWatch;

    const startAgent = Effect.fn("FreshAgentStarts.startAgent")(function* (
      ctx: FreshLaunchContext,
      setUp: FreshWorkspaceSetUp,
    ) {
      const { sessionId, admitted, hold, unrecorded, adopted } = ctx;
      const { plan, session, project, repository, worktree, manifest, correlationId, ownerUserId } =
        admitted;
      const { nativeImport, protocolStart, resumeId: protocolResumeId } = admitted.plan;
      const {
        provisioned,
        workspace,
        workspaceImage,
        interactiveShell,
        personExecutor,
        shapedArgv,
        personDelivered,
        codexMemoryOn,
        repositories,
        resourceEnv,
        startAs,
        environmentManifest,
      } = setUp;
      const claudePin =
        protocolStart === null
          ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
          : { argv: shapedArgv, providerSessionId: null };
      const memoryShapedArgv = withCodexLogin(
        yield* withClaudeSettings(
          session,
          codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: false }),
          startAs === null ? null : ownerUserId,
          protocolStart === null,
          startAs?.logins.claude,
        ),
        startAs?.logins.codex,
      );
      // opencode's conversations as they stand before it starts: what it starts afterwards is its
      // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
      const opencodeAtLaunch =
        session.harness === "opencode" && !interactiveShell && protocolStart === null
          ? yield* opencodeLaunchSnapshot(
              session,
              repository.storePath,
              null,
              personExecutor && session.ownerUserId !== null
                ? personalPlaceOf(session.ownerUserId)
                : SHARED_PLACE,
            ).pipe(
              warnOnFailure("session engine: opencode launch snapshot not read", sessionId, null),
            )
          : null;
      const personal =
        interactiveShell || plan.role !== "agent"
          ? { mcp: PersonalMcp.none("not an agent"), words: null }
          : yield* personalMcpFor({
              session,
              workspace,
              harness: session.harness,
              person: mcpPersonOf({
                runsAs: startAs === null ? null : ownerUserId,
                holder: ownerUserId,
                sessionOwner: session.ownerUserId,
                onceShared: !neverShared(session),
                terminal: protocolStart === null,
              }),
              as: startAs === null ? null : { accountId: ownerUserId, user: startAs.user },
            }).pipe(timeLaunchStep(sessionId, "mcp-servers"));
      const launchedArgv =
        protocolStart === null
          ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: startAs !== null,
              mcp: personal.mcp,
            })
          : withHarnessSetup(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: startAs !== null,
              mcp: personal.mcp,
            });
      // The launcher's agent starts after their `install.sh` ends, as it did when the script ran
      // at boot (docs/adr/0016, decision 11), bounded.
      const bootstrapWaited = yield* awaitBootstrap(
        personDelivered?.bootstrap ?? null,
        Effect.succeed(true),
      );
      // A once-shared conversation's agent starts in its conversation home, as its sender (the
      // owner, whose launch this is), in the neutral context (docs/adr/0016, decision 6).
      // A terminal agent of a once-shared session (a takeover) continues it there too, under
      // the same one-live-process take (review of mend#572, P2-3).
      const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      const conversation =
        (startAs !== null || replacement !== null) && hold.launchId !== null && !interactiveShell
          ? yield* conversationOf(session, hold.launchId, protocolStart === null)
          : null;
      // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
      const pendingImport =
        interactiveShell || plan.role !== "agent" ? null : yield* undeliveredImportOf(session);
      const inConversation =
        conversation === null || hold.launchId === null
          ? null
          : yield* startInConversation({
              session,
              workspace,
              launchId: hold.launchId,
              conversation,
              sender: ownerUserId,
              personEnv: startAs?.env ?? {},
              providerSessionId:
                pendingImport !== null
                  ? null
                  : (protocolResumeId ??
                    (manifest !== null && manifest.harness === session.harness
                      ? manifest.providerSessionId
                      : null)),
              model: protocolStart?.model ?? null,
              stop: null,
            });
      hold.heldFence = inConversation?.fence ?? null;
      const homeArgv =
        conversation === null || inConversation === null
          ? launchedArgv
          : conversationArgv({
              harness: conversation.harness,
              argv:
                protocolStart === null
                  ? withPermissionDefaults(session.harness, claudePin.argv)
                  : shapedArgv,
              resumePath: inConversation.resumePath,
              terminal: protocolStart === null,
              login: inConversation.login,
              mcp: personal.mcp,
            });
      const nativeBootstrap = yield* prepareNativeFork(
        session,
        workspace,
        protocolStart !== null,
        conversation?.owner ?? null,
        inConversation?.resumePath ?? null,
      );
      const importedDelivery =
        nativeBootstrap === undefined && pendingImport !== null
          ? yield* prepareImportedConversation(
              session,
              workspace,
              protocolStart !== null,
              conversation?.owner ?? null,
              startAs === null ? null : ownerUserId,
            )
          : undefined;
      const startedArgv =
        nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
      // After restore, deliveries and conversation-home selection, immediately before the agent.
      if (!interactiveShell)
        yield* appendWorkspaceNote(
          workspace,
          project,
          worktree,
          provisioned.referenceMounts,
          provisioned.extraMounts,
          repositories,
          session.worktreeId,
          startAs === null
            ? null
            : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
          startAs !== null && imageHasScreen(workspaceImage),
          session.purpose,
        ).pipe(timeLaunchStep(sessionId, "workspace-note"));
      const records = launchRecords[plan.role];
      const processId = SessionProcessId.make(crypto.randomUUID());
      const onScreen = yield* displayOfLaunch(
        sessionId,
        SealantWorkspaceId.make(workspace.id),
        workspaceImage,
        startAs?.user ?? null,
      );
      const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
        Effect.andThen(
          sealantProcesses.openSession(
            workspace.id,
            onScreen === null ? startedArgv : onScreenPath(startedArgv),
            launchOpenOptions({
              pipe: protocolStart !== null,
              person:
                startAs === null
                  ? null
                  : { user: startAs.user, env: inConversation?.env ?? startAs.env },
              resources: resourceEnv,
              env: {
                ...records.processEnv(processId),
                ...(startAs === null ? inConversation?.env : {}),
                ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
              },
            }),
          ),
        ),
        // A failure here ends the executor as any before it (`holdUnrecorded`). Co-located: the
        // workspace's id is not on the row yet — reaped, or it burns until the platform TTL.
        // Capture mode: the row names it (`acceptExecutor`), and it drains before it goes. A stop
        // that came first leaves the same executor behind.
        timeLaunchStep(sessionId, "open-process"),
      );
      const sealantRunId = SealantRunId.make(pty.runId);
      const claudeSessionFlag = startedArgv.indexOf("--session-id");
      const protocolProviderSessionId =
        protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
          ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
          : null;
      // The PTY just opened is this launch's until its process row names it. Any end before that
      // — a refusal, a write that died, a shutdown — closes it, and its executor goes after it as
      // after any failed launch (`holdUnrecorded`): nothing else would ever end either.
      const launchedProcess = yield* untilRecorded(
        () =>
          closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
            Effect.ignore({
              log: "Debug",
              message: "session engine: close process pty failed; skipped",
            }),
          ),
        (recorded) =>
          Effect.gen(function* () {
            if (records.recordsRun) {
              // Refused in words only over a run of the session still live, which the gates
              // above rule out.
              yield* createSessionRun({
                sessionId,
                harness: session.harness,
                sealantRunId,
                sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                sealantSessionId: pty.id,
                ...environmentManifest,
              });
            }
            yield* sessionLaunchRecords.setSealantIds(
              sessionId,
              records.recordsRun ? sealantRunId : null,
              SealantWorkspaceId.make(workspace.id),
              admitted.resolvedPlacement.kind === "node"
                ? {
                    nodeId: admitted.resolvedPlacement.node.nodeId,
                    nodeName: admitted.resolvedPlacement.node.name,
                    runtime: admitted.resolvedPlacement.node.runtime,
                  }
                : null,
            );
            if (capture === null) {
              yield* sessionExecutors.recordAcceptedWorkspace(
                sessionId,
                SealantWorkspaceId.make(workspace.id),
                hold.executorStartedAt,
                hold.launchId ?? standbyLaunchIdOf(sessionId),
              );
              hold.workspaceRecorded = true;
            } else
              yield* sessionLaunchRecords.setExecutorStartedAt(sessionId, hold.executorStartedAt);
            yield* sessionLaunchRecords.setSealantSessionId(sessionId, pty.id);
            // The skeleton is consumed: the session row now owns the workspace,
            // worktree, and socket, and the pool entry has nothing left to say.
            if (adopted) {
              yield* hotWorkspaces.remove(sessionId);
            }
            // The plural record: the agent is one process in this workspace, not
            // its owner. The singular pointer above is a compatibility mirror of
            // this row's PTY id while list readers migrate to `currentAgent`.
            return yield* recorded.record(
              processes
                .create(
                  records.process({
                    id: processId,
                    sessionId,
                    sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                    sealantSessionId: pty.id,
                    sealantRunId,
                    launchCorrelationId: correlationId,
                    kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                    harness: interactiveShell ? "shell" : session.harness,
                    providerSessionId: interactiveShell
                      ? null
                      : (nativeImport?.providerSessionId ??
                        (manifest !== null && manifest.harness === session.harness
                          ? manifest.providerSessionId
                          : (protocolProviderSessionId ?? protocolResumeId)) ??
                        claudePin.providerSessionId),
                    protocolOptions:
                      protocolStart === null
                        ? null
                        : {
                            model: protocolStart.model ?? null,
                            effort: protocolStart.effort ?? null,
                            permissionMode: protocolStart.permissionMode ?? "bypass",
                          },
                    label: session.harness,
                    argv: shapedArgv,
                    // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                    runsAs: inConversation?.runsAs ?? (startAs === null ? null : ownerUserId),
                  }),
                )
                .pipe(
                  // Recorded: the row names the executor and the process, and holds the take; the
                  // launch's exit handler has nothing of them left to end. Cleared as the write
                  // lands, so no interruption between the two runs it.
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (Exit.isSuccess(exit)) unrecorded.cleanup = null;
                    }),
                  ),
                ),
            );
          }),
      );
      // The session runs this way from here on (SLNT-1235): its agent has started.
      const startedMode = launchModeOf(plan);
      if (startedMode !== null) yield* sessionLaunchRecords.setMode(sessionId, startedMode);
      if (inConversation !== null && inConversation.fence !== null) {
        // An agent its close did not end still runs: nothing settles while it does
        // (`endBrokenStart`), and its watcher settles the session when it ends.
        let stillRunning = false;
        yield* bindConversationProcess(launchedProcess, inConversation.fence).pipe(
          onFailureOrDefect((cause) =>
            endBrokenStart(
              launchedProcess,
              pty.id,
              // Refused: another start took this conversation. A bind that died is a failed
              // launch.
              Option.isSome(Cause.findErrorOption(cause))
                ? {
                    how: "stopped",
                    exitCode: null,
                    outcome: "stopped",
                    summary: "another start took this conversation",
                  }
                : {
                    how: "exited",
                    exitCode: null,
                    outcome: "failed",
                    summary: `launch failed: ${failureWords(cause)}`,
                  },
              () => Effect.void,
            ).pipe(
              Effect.tap((ended) =>
                Effect.sync(() => {
                  stillRunning = !ended;
                }),
              ),
              Effect.ignore({
                log: "Warn",
                message: "session engine: end broken start failed; skipped",
              }),
            ),
          ),
          Effect.tapCause((cause) =>
            stillRunning || Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)
              ? Effect.void
              : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle session failed; skipped",
                  }),
                ),
          ),
        );
      }
      return {
        opencodeAtLaunch,
        personal,
        bootstrapWaited,
        inConversation,
        nativeBootstrap,
        importedDelivery,
        records,
        onScreen,
        pty,
        sealantRunId,
        agentProcess: launchedProcess,
      } satisfies StartedAgent;
    });

    return FreshAgentStarts.of({ startAgent });
  });

  static readonly layerNoDeps: Layer.Layer<
    FreshAgentStarts,
    never,
    | LaunchSupervision
    | SealantPlatformServices
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | HotWorkspacesRepo
    | SessionProcessesRepo
    | SessionHistoryRepo
    | SessionPrincipals
    | SessionGates
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | DotfilesBootstraps
    | LaunchSteps
    | WorkspaceFiles
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | ProcessExits
    | ProcessWatch
  > = Layer.effect(this, this.make);
}
