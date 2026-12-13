import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2Command,
  type OrchestrationV2DispatchCommandResult,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
} from "@mend/t3-contracts";
import * as Effect from "effect/Effect";

import type { PersonHub, ThreadCommandFailure } from "./hub.ts";
import type { MendRequestResponse } from "./mend-client.ts";
import { MEND_EFFORTS } from "./model-options.ts";
import { harnessOfInstance, isHarnessOwnModel } from "./server-config.ts";
import { speedOfOptions } from "./service-tier.ts";
import type { BearerSession } from "./state.ts";

/**
 * `orchestration.dispatchCommand` (ADR 0012, "The surface", phase 1): the commands Mend can back,
 * each through the person's hub, and every other command refused with the method's own typed
 * error, naming the command.
 *
 * - `message.dispatch`: queued by the gateway and sent as a turn once nothing is open, or as the
 *   opening turn of a relaunch when the session's agent has stopped. A model or reasoning effort
 *   changed on the picker applies from the agent's next start; the Fast tier or another provider
 *   is refused (`model-options.ts`).
 * - `run.interrupt`, `queued-run.cancel`, `queue.resume`: Mend's interrupt and the gateway's queue.
 * - `queued-run.start`: on a stopped thread, a waiting message sent first and the queue resumed
 *   behind it; refused while a turn runs or a message is on its way, as t3code's server refuses it.
 * - `queued-run.edit`, `queued-run.reorder`: a message still waiting in the gateway's queue; one on
 *   its way to Mend is never rewritten.
 * - `runtime-request.respond`, `thread.user-input.dismiss`: Mend's request answers; a dismissal
 *   answers `cancel`.
 * - `thread.metadata.update` with only a title: the session's name in Mend (its owner's to set).
 * - `provider-session.detach`: Mend's stop. t3code sends it before deleting a thread with a live
 *   agent; what is still queued is held.
 * - `thread.delete`: Mend's delete, after a stop when Mend says the session is live. The worktree
 *   and its change stay in Mend.
 * - `thread.runtime-mode.set`: the permission mode for the next new turn; an active turn keeps
 *   its captured policy.
 * - `thread.model-selection.set`: the model and effort for the agent's next start, weighed as a
 *   message's are.
 * - `thread.archive`, `thread.unarchive`: the person's archive, kept by the gateway; Mend has none.
 * - `thread.settle`, `thread.unsettle`, `thread.snooze`, `thread.unsnooze`, `thread.pin`,
 *   `thread.unpin`, `thread.pin.reorder`, `thread.active.reorder`, `thread.auto-settle.set`: the
 *   person's settle, snooze, pins, order and auto-settle opt-out, kept by the gateway the same way
 *   (`lifecycle.ts`). A settle also stops the session when the person chose that in Mend and its
 *   agent is not working (`stopAfterSettle`).
 * - `thread.visit`, `thread.mark-unread`: when the person last saw the thread, kept by the gateway
 *   the same way (`visits.ts`).
 * - `prepared-run.retry`: prepares again the worktree of an opening message whose preparation
 *   failed (`worktree-setup.ts`), then sends it.
 */

const RENAME_FIELDS: ReadonlySet<string> = new Set(["type", "commandId", "threadId", "title"]);

const BRANCH_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "commandId",
  "threadId",
  "branch",
  "worktreePath",
  "expectedBranch",
]);
const isBranchConfirmation = (command: object): boolean =>
  Object.entries(command).every(
    ([key, value]) =>
      BRANCH_FIELDS.has(key) ||
      value === undefined ||
      (key === "regenerateTitle" && value === false),
  );

const isRenameOnly = (command: object): boolean =>
  Object.entries(command).every(
    ([key, value]) =>
      RENAME_FIELDS.has(key) ||
      value === undefined ||
      (key === "regenerateTitle" && value === false),
  );

/** t3code's approval decisions as Mend's; Mend has no "always", so it is "for this session". */
export const mendDecisionOf = (
  decision: ProviderApprovalDecision,
): "accept" | "accept-for-session" | "decline" | "cancel" => {
  switch (decision) {
    case "accept":
      return "accept";
    case "acceptForSession":
    case "acceptAlways":
      return "accept-for-session";
    case "decline":
      return "decline";
    case "cancel":
      return "cancel";
  }
};

const answerValues = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return value.length === 0 ? [] : [value];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => (typeof entry === "string" ? [entry] : answerValues(entry)));
  }
  if (typeof value === "object" && value !== null) {
    if ("answers" in value) return answerValues(value.answers);
    if ("value" in value) return answerValues(value.value);
    if ("label" in value) return answerValues(value.label);
  }
  return typeof value === "number" || typeof value === "boolean" ? [String(value)] : [];
};

/** t3code's answers (a string, a list, or an object per question) as Mend's lists of strings. */
export const mendAnswersOf = (
  answers: ProviderUserInputAnswers,
): Readonly<Record<string, ReadonlyArray<string>>> =>
  Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => [questionId, answerValues(value)]),
  );

type DispatchFailure = OrchestrationV2DispatchCommandError | EnvironmentAuthorizationError;

export const dispatchCommand = (
  hub: PersonHub,
  session: BearerSession,
  command: OrchestrationV2Command,
): Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure> => {
  const refuse = (message: string) =>
    Effect.fail(
      new OrchestrationV2DispatchCommandError({
        commandId: command.commandId,
        commandType: command.type,
        message,
      }),
    );

  /** Not theirs to steer is t3code's authorization error; anything else is the command's. */
  const failed = (error: ThreadCommandFailure): DispatchFailure =>
    (error._tag === "ThreadCommandRefused" && error.authorization) ||
    error._tag === "MendDeviceRefused"
      ? new EnvironmentAuthorizationError({
          message: error.message,
          requiredScope: AuthOrchestrationOperateScope,
        })
      : new OrchestrationV2DispatchCommandError({
          commandId: command.commandId,
          commandType: command.type,
          message: error.message,
          cause: error,
        });

  const answered = (effect: Effect.Effect<number, ThreadCommandFailure>) =>
    effect.pipe(
      Effect.map((sequence) => ({ sequence })),
      Effect.mapError(failed),
    );

  const respond = (threadId: string, requestId: string, response: MendRequestResponse) =>
    answered(hub.commands.respond({ session, threadId, requestId, response }));

  // The socket's own device token, checked on every command: a revoked device steers nothing.
  if (hub.isRefused(session.deviceToken)) {
    return Effect.fail(
      new EnvironmentAuthorizationError({
        message: "Mend no longer accepts this device. Pair again from Mend.",
        requiredScope: AuthOrchestrationOperateScope,
      }),
    );
  }
  if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
    return Effect.fail(
      new EnvironmentAuthorizationError({
        message: `The authenticated token is missing required scope: ${AuthOrchestrationOperateScope}.`,
        requiredScope: AuthOrchestrationOperateScope,
      }),
    );
  }

  switch (command.type) {
    case "thread.merge_back":
      return answered(
        hub.commands.mergeBack({
          session,
          commandId: command.commandId,
          sourceThreadId: command.sourceThreadId,
          targetThreadId: command.targetThreadId,
          sourcePoint: command.sourcePoint,
        }),
      );
    case "checkpoint.rollback":
      return answered(
        hub.commands.rollback({
          session,
          commandId: command.commandId,
          threadId: command.threadId,
          scopeId: command.scopeId,
          checkpointId: command.checkpointId,
          ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
        }),
      );
    case "thread.fork":
      return answered(
        hub.commands.fork({
          session,
          commandId: command.commandId,
          sourceThreadId: command.sourceThreadId,
          targetThreadId: command.targetThreadId,
          sourcePoint: command.sourcePoint,
          title: command.title,
        }),
      );
    case "message.dispatch": {
      if (command.attachments.some((attachment) => attachment.type !== "image")) {
        return refuse("Mend's t3code gateway sends images, not other files.");
      }
      if (command.dispatchMode.type === "defer_start") {
        return refuse("Mend's t3code gateway does not hold a message back for later.");
      }
      if (command.text.trim().length === 0 && command.attachments.length === 0) {
        return refuse("The message is empty.");
      }
      return answered(
        hub.commands.send({
          session,
          threadId: command.threadId,
          commandId: command.commandId,
          messageId: command.messageId,
          text: command.text,
          context: command.context,
          imageIds: command.attachments.map((attachment) => attachment.id),
          modelSelection: command.modelSelection,
          dispatchMode: command.dispatchMode,
          deliveryIntent: command.deliveryIntent,
          ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        }),
      );
    }
    case "queued-message.promote-to-steer":
      return answered(
        hub.commands.promote({
          session,
          threadId: command.threadId,
          queuedRunId: command.queuedRunId,
          targetRunId: command.targetRunId,
        }),
      );
    case "subagent.stop":
      return answered(
        hub.stopNativeTask(session, command.threadId, command.subagentId, command.runId),
      );
    case "run.interrupt":
      return answered(
        hub.commands.interrupt({
          session,
          threadId: command.threadId,
          runId: command.runId,
          holdQueue: command.holdQueue === true,
        }),
      );
    case "queued-run.cancel":
      return answered(hub.commands.cancelQueued(command.threadId, command.runId));
    case "queue.resume":
      return answered(hub.commands.resumeQueue(command.threadId));
    case "queued-run.start":
      return answered(hub.commands.startQueued(command.threadId, command.runId));
    case "queued-run.edit": {
      const attachments = command.attachments;
      if (attachments?.some((attachment) => attachment.type !== "image") === true) {
        return refuse("Mend's t3code gateway sends images, not other files.");
      }
      if (command.text.trim().length === 0 && (attachments?.length ?? 0) === 0) {
        return refuse("The message is empty.");
      }
      return answered(
        hub.commands.editQueued(
          command.threadId,
          command.runId,
          command.text,
          attachments?.map((attachment) => attachment.id),
          command.context,
        ),
      );
    }
    case "queued-run.reorder":
      return answered(
        hub.commands.reorderQueued(command.threadId, command.runId, command.beforeRunId),
      );
    case "runtime-request.respond":
      if (command.decision !== undefined) {
        return respond(command.threadId, command.requestId, {
          decision: mendDecisionOf(command.decision),
        });
      }
      if (command.answers !== undefined) {
        return respond(command.threadId, command.requestId, {
          answers: mendAnswersOf(command.answers),
        });
      }
      return refuse("An answer needs a decision or answers.");
    case "thread.user-input.dismiss":
      return respond(command.threadId, command.requestId, { decision: "cancel" });
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
      return answered(hub.commands.pullRequestLink(command));
    case "thread.metadata.update": {
      if (typeof command.branch === "string" && isBranchConfirmation(command)) {
        return answered(
          hub.commands.confirmBranch({
            session,
            threadId: command.threadId,
            branch: command.branch,
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            ...(command.expectedBranch === undefined
              ? {}
              : { expectedBranch: command.expectedBranch }),
          }),
        );
      }
      // Title edits retain their existing owner-only behavior.
      const { threadId, title } = command;
      if (title === undefined || !isRenameOnly(command)) {
        return refuse(
          "Mend's t3code gateway renames a thread and nothing else: its branch, worktree and pull request are Mend's.",
        );
      }
      return answered(hub.commands.rename({ session, threadId, title }));
    }
    case "prepared-run.retry":
      return answered(
        hub.commands.retryPreparation({
          session,
          threadId: command.threadId,
          runId: command.runId,
        }),
      );
    case "provider-session.detach":
      return answered(hub.commands.stop({ session, threadId: command.threadId }));
    case "thread.delete":
      return answered(hub.commands.remove({ session, threadId: command.threadId }));
    case "thread.archive":
      return answered(hub.commands.setArchived({ threadId: command.threadId, archived: true }));
    case "thread.unarchive":
      return answered(hub.commands.setArchived({ threadId: command.threadId, archived: false }));
    case "thread.settle":
      return answered(
        hub.commands
          .setLifecycle({
            commandId: command.commandId,
            threadId: command.threadId,
            change: { kind: "settle" },
          })
          // The person's choice in Mend: a settle can stop the session too (`stopAfterSettle`).
          .pipe(
            Effect.tap(() => hub.commands.stopAfterSettle({ session, threadId: command.threadId })),
          ),
      );
    case "thread.unsettle":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "unsettle" },
        }),
      );
    case "thread.snooze":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "snooze", until: command.snoozedUntil },
        }),
      );
    case "thread.unsnooze":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "unsnooze" },
        }),
      );
    case "thread.pin":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "pin", orderKey: command.orderKey },
        }),
      );
    case "thread.unpin":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "unpin" },
        }),
      );
    case "thread.pin.reorder":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "reorder-pinned", orderKey: command.orderKey },
        }),
      );
    case "thread.active.reorder":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "reorder-active", orderKey: command.orderKey },
        }),
      );
    case "thread.auto-settle.set":
      return answered(
        hub.commands.setLifecycle({
          commandId: command.commandId,
          threadId: command.threadId,
          change: { kind: "auto-settle-set", enabled: command.enabled },
        }),
      );
    case "thread.visit":
      return answered(
        hub.commands.setVisited({
          threadId: command.threadId,
          change: { kind: "visit", at: command.visitedAt },
        }),
      );
    case "thread.mark-unread":
      return answered(
        hub.commands.setVisited({ threadId: command.threadId, change: { kind: "unread" } }),
      );
    case "thread.interaction-mode.set":
      return answered(
        hub.commands.setInteractionMode({
          session,
          threadId: command.threadId,
          commandId: command.commandId,
          interactionMode: command.interactionMode,
        }),
      );
    case "thread.create": {
      if (command.importedNativeThread !== undefined || command.worktreePath === null)
        return refuse("An empty Mend thread must join an existing project worktree.");
      const provider = harnessOfInstance(command.modelSelection.instanceId);
      if (provider === null) return refuse("Mend runs Codex and Claude sessions.");
      const speed = speedOfOptions(command.modelSelection.options ?? []);
      if (speed === null)
        return refuse("Mend supports Standard, Fast and Ultrafast service tiers.");
      if (speed !== "standard" && provider.harness !== "codex")
        return refuse("Fast is available for Codex turns only.");
      const effort = command.modelSelection.options?.find(
        (option) => option.id === provider.effortOptionId,
      )?.value;
      return hub.commands
        .launch({
          session,
          commandId: command.commandId,
          threadId: command.threadId,
          projectId: command.projectId,
          label: command.title,
          harness: provider.harness,
          workspace: { kind: "join", worktreePath: command.worktreePath },
          options: {
            ...(speed !== "standard" ? { speed } : {}),
            interactionMode: command.interactionMode,
            permissionMode: command.runtimeMode === "full-access" ? "bypass" : "ask",
            ...(isHarnessOwnModel(provider.harness, command.modelSelection.model)
              ? {}
              : { model: command.modelSelection.model }),
            ...(typeof effort === "string" && MEND_EFFORTS.has(effort) ? { effort } : {}),
          },
          message: null,
        })
        .pipe(
          Effect.flatMap(() =>
            hub.shellSnapshot.pipe(
              Effect.map((snapshot) => ({ sequence: snapshot.snapshotSequence })),
            ),
          ),
          Effect.mapError(failed),
        );
    }
    case "thread.runtime-mode.set": {
      const mode =
        command.runtimeMode === "approval-required"
          ? "ask"
          : command.runtimeMode === "full-access"
            ? "bypass"
            : null;
      if (mode === null) {
        return refuse(
          "Mend runs a session either asking before acting or skipping permission prompts; it has nothing in between.",
        );
      }
      return answered(hub.commands.setNextMode({ session, threadId: command.threadId, mode }));
    }
    case "thread.model-selection.set":
      return answered(
        hub.commands.setNextSelection({
          session,
          threadId: command.threadId,
          modelSelection: command.modelSelection,
        }),
      );
    default:
      return refuse(`Mend's t3code gateway does not accept ${command.type}.`);
  }
};
