import { fileChangesOf } from "@mend/agent-conversation/file-changes";
import { isShownAsPage } from "@mend/agent-conversation/pages";
import { proposedPlanContentOf, ProofRef } from "@mend/domain/workbench";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type ProviderThreadId,
  type ProviderTurnId,
  type ThreadId,
  type ChatAttachment,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalOption,
} from "@mend/t3-contracts";
import { HTML_RENDER_TOOL_NAME, readHtmlRenderReference } from "@mend/t3-contracts/html-render";
import { derivePendingBackgroundWork } from "@mend/t3-contracts/pending-background-work";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@mend/t3-contracts/tool-output";
import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { settleClaudeChildCommands } from "./claude-child-commands.ts";
import { claudeTaskListsOf } from "./claude-task-progress.ts";
import { compactionOf } from "./compaction.ts";
import { inheritedProjectionOf } from "./fork-history.ts";
import { harnessTurnNotification } from "./harness-turn-notice.ts";
import { wordsOf } from "./images.ts";
import { inheritedMcpAppsOf, withMcpApp } from "./mcp-app-projection.ts";
import {
  MendPageRef,
  type MendItem,
  type MendRequest,
  type MendTurn,
  type MendTurnSteer,
} from "./mend-workbench.ts";
import { mergeBackProjectionOf } from "./merge-back.ts";
import { nextEffortLineOf, nextModeLineOf, nextModelLineOf } from "./model-options.ts";
import { nativeTaskProjectionOf } from "./native-task-projection.ts";
import { planIdOf, proposedPlansOf } from "./planning.ts";
import { parseProofMediaPath, PROOF_MEDIA_PATH_PREFIX } from "./proof-media.ts";
import { completedContextOf } from "./recorded-usage.ts";
import { harnessProvider, harnessSteeringOf } from "./server-config.ts";
import {
  appThreadOf,
  byOrdinal,
  checkpointIdOf,
  isActiveRunStatus,
  providerSessionIdOf,
  providerThreadIdOf,
  requestKindOf,
  runIdOf,
  runsOf,
  turnGraphOf,
  turnNodeIdOf,
  providerTurnIdOf,
  runtimeRequestsOf,
  threadIdOf,
  threadModelOptionsOf,
  userMessageIdOf,
  utc,
  worktreePathOf,
  waitingTasksOf,
  type ThreadSource,
} from "./shell.ts";
import type { StoredImage } from "./state.ts";
import type { ShownSteer } from "./steering.ts";
import { todoListOf, todoPlansOf } from "./todo-projection.ts";
import { SHARED_CHAIN_NOTICE } from "./turn-checkpoints.ts";

/**
 * One thread in full (ADR 0012, "Concepts"): the session, a run per turn, the turn's input as a
 * user message, every agent item as a turn item, and every request as a runtime request with the
 * item that shows it. Items are ordered by turn, then by when Mend recorded them: each turn owns a
 * block of ordinals, its input first.
 *
 * Mend's items carry the harness's own item in `data` (a codex app-server item, a claude
 * `tool_use` block); what t3code needs is read from there with care, and anything unrecognised is
 * shown as a generic tool row rather than dropped.
 */

/** The ordinals one turn owns. Far more than any turn records. */
export const TURN_ORDINAL_STRIDE = 100_000;

/** What Mend's protocol sessions can do, in t3code's capability vocabulary. */
export const MEND_PROVIDER_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "none",
    nativeItemIds: "weak",
    nativeRequestIds: "strong",
  },
  runtimePolicy: { enforcement: "native" },
};

/** The approval choices Mend can pass on (`AgentApprovalDecision` in @mend/domain/workbench). */
const APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "accept", label: "Approve" },
  { decision: "acceptForSession", label: "Approve for this session" },
  { decision: "decline", label: "Decline" },
];

// ─── Reading the harness's item ──────────────────────────────────────────────

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at a path through nested objects, or undefined. */
const at = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const commandText = (value: unknown): string | undefined => {
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
    return value.join(" ");
  }
  return text(value);
};

const nonEmpty = (value: string | null | undefined, fallback: string): string => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : fallback;
};

const truncate = (value: string, limit: number): string =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

const itemStatusOf = (status: string): OrchestrationV2TurnItemStatus => {
  switch (status) {
    case "in-progress":
      return "running";
    case "completed":
      return "completed";
    case "declined":
      return "cancelled";
    default:
      return "failed";
  }
};

/**
 * Whether an item Mend still records in progress may really still run after its turn completed
 * (SLNT-1671). A turn completes only once its foreground tools have answered, so any other item
 * left in progress lost its end. These outlive a turn, and something else settles them:
 * - a background task (`task`), whose own lifecycle the native-task projection reads;
 * - a sub-agent launch (Claude's Agent, Task or Workflow tool; a Codex collaboration call), whose
 *   card follows the agent;
 * - a call made inside a sub-agent (`parentToolUseId`), settled when its agent ends
 *   (`settleClaudeChildCommands`);
 * - a Codex command: unified exec can return while its PTY runs on, and Codex ends the item when
 *   the process exits, even after a later turn started.
 */
const canOutliveTurn = (item: MendItem, harness: string): boolean => {
  if (item.kind === "task") return true;
  if (at(item.data, "parentToolUseId") != null) return true;
  const name = at(item.data, "name") ?? item.title;
  if (name === "Agent" || name === "Task" || name === "Workflow") return true;
  if (at(item.data, "type") === "collabAgentToolCall") return true;
  return harness === "codex" && item.kind === "command-execution";
};

/**
 * How an item left in progress shows once its turn completed and it cannot still run: text
 * as said, and a call with no recorded result failed, as T3 Code's own Claude driver ends the
 * calls still open when its turn completes.
 */
const settledInCompletedTurnOf = (item: MendItem): OrchestrationV2TurnItemStatus =>
  item.kind === "assistant-message" || item.kind === "reasoning" || item.kind === "plan"
    ? "completed"
    : "failed";

/** What a request's detail says, in a line a person can read. */
const detailText = (detail: unknown): string | undefined => {
  if (detail === null || detail === undefined) return undefined;
  if (typeof detail === "string") return text(detail);
  const command = commandText(at(detail, "command")) ?? commandText(at(detail, "input", "command"));
  if (command !== undefined) return command;
  // Claude's permission request: the tool and what it touches (`{ toolName, input }`).
  const path = text(at(detail, "input", "file_path")) ?? text(at(detail, "input", "path"));
  const tool = text(at(detail, "toolName"));
  if (path !== undefined) return tool === undefined ? path : `${tool} ${path}`;
  const url = text(at(detail, "input", "url"));
  if (url !== undefined) return tool === undefined ? url : `${tool} ${url}`;
  const reason = text(at(detail, "reason"));
  if (reason !== undefined) return reason;
  return truncate(JSON.stringify(detail), 2_000);
};

// ─── Entities ────────────────────────────────────────────────────────────────

/** The fields every turn item carries (`OrchestrationV2TurnItemBaseFields`). */
interface Base {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: null;
  readonly parentItemId: null;
  readonly ordinal: number;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string | null;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
}

const userItemIdOf = (runId: RunId): TurnItemId => TurnItemId.make(`input:${runId}`);

/** An image a message carries, as t3code shows it (`ChatImageAttachment`). */
const attachmentOf = (image: StoredImage): ChatAttachment => ({
  type: "image",
  id: image.id,
  name: image.name,
  mimeType: image.mimeType,
  sizeBytes: image.sizeBytes,
});

const decodePageRef = Schema.decodeUnknownOption(MendPageRef);
const decodeProofRef = Schema.decodeUnknownOption(ProofRef);

/** The turn item one Mend item is shown as, or null for one already shown another way. */
const turnItemOfMendItem = (item: MendItem, base: Base): OrchestrationV2TurnItem | null => {
  if (isShownAsPage(item)) return null;
  const compaction = compactionOf(item);
  if (compaction !== null) return { ...base, ...compaction };
  const streaming = base.status === "running";
  const proposal = proposedPlanContentOf(item);
  if (proposal !== null)
    return {
      ...base,
      type: "proposed_plan",
      planId: planIdOf(item.id),
      markdown: proposal.markdown,
      streaming,
    };
  const data = item.data;
  const todo = todoListOf(item);
  if (todo !== null) return { ...base, type: "todo_list", ...todo };
  switch (item.kind) {
    case "proof": {
      const decoded = decodeProofRef(data);
      if (Option.isNone(decoded)) break;
      const ref = decoded.value;
      const parts = [ref.label];
      if (ref.state !== "not-captured") parts.push(ref.caption);
      if (ref.state === "stored" && ref.mimeType !== null) {
        const path = `${PROOF_MEDIA_PATH_PREFIX}/${ref.artifactId}.${ref.mimeType === "image/png" ? "png" : "mp4"}`;
        if (parseProofMediaPath(path).kind !== "proof") break;
        // The pinned clients render Markdown media on assistant rows, but ignore attachments.
        parts.push(`![](${path})`);
      }
      return {
        ...base,
        // v0.1.2 folds all but a run's last assistant reply once it ends. Mend's retained
        // captures are independent output, so keep them outside that response and its attempt.
        runId: null,
        nodeId: null,
        type: "assistant_message",
        messageId: MessageId.make(`message:${item.id}`),
        text: parts.join("\n\n"),
        streaming: false,
      };
    }
    case "page": {
      const ref = decodePageRef(data);
      if (Option.isNone(ref)) return null;
      const page = readHtmlRenderReference({
        attachmentId: ref.value.id,
        title: ref.value.title,
        height: ref.value.height,
      });
      if (page === undefined) return null;
      return {
        ...base,
        type: "dynamic_tool",
        status: "completed",
        // t3code v0.1.2 recognizes the bare name, but not mcp__mend__html_render.
        toolName: HTML_RENDER_TOOL_NAME,
        input: { title: page.title, height: page.height },
        output: { htmlRender: page },
      };
    }
    // The turn's input is the user message; codex also records it as an item.
    case "user-message":
      return null;
    case "assistant-message":
      return {
        ...base,
        type: "assistant_message",
        messageId: MessageId.make(`message:${item.id}`),
        text: item.text ?? text(at(data, "text")) ?? "",
        streaming,
      };
    case "reasoning":
      return {
        ...base,
        type: "reasoning",
        text: item.text ?? text(at(data, "thinking")) ?? text(at(data, "text")) ?? "",
        streaming,
      };
    case "command-execution": {
      const exitCode = at(data, "exitCode");
      const output = item.text ?? text(at(data, "aggregatedOutput"));
      return {
        ...base,
        type: "command_execution",
        input:
          commandText(at(data, "input", "command")) ??
          commandText(at(data, "command")) ??
          item.title ??
          "",
        ...(output === undefined ? {} : { output }),
        ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
      };
    }
    case "file-change": {
      const changes = fileChangesOf(item);
      const details = changes.map(({ operation, path }) => ({ operation, path }));
      const diff = changes.length === 1 ? (changes[0]?.unifiedDiff ?? undefined) : undefined;
      return {
        ...base,
        type: "file_change",
        fileName: nonEmpty(details[0]?.path ?? text(at(data, "path")) ?? item.title, "file"),
        ...(diff === undefined ? {} : { diffStr: diff }),
        ...(details.length === 0 ? {} : { changes: details }),
      };
    }
    case "web-search": {
      const query =
        text(at(data, "query")) ??
        text(at(data, "input", "query")) ??
        text(at(data, "input", "url"));
      const pattern = query ?? item.title ?? undefined;
      return {
        ...base,
        type: "web_search",
        ...(pattern === undefined || pattern === null ? {} : { patterns: [pattern] }),
      };
    }
    case "error":
      return {
        ...base,
        type: "error",
        failure: {
          class: "unknown",
          message: truncate(
            nonEmpty(item.text ?? item.title, "The agent reported an error."),
            4_000,
          ),
          code: null,
          retryable: null,
        },
      };
    case "other":
      if (data === null || data === undefined) {
        const message = item.text ?? item.title;
        return message === null || message.trim().length === 0
          ? null
          : { ...base, type: "system_notice", message };
      }
      break;
    default:
      break;
  }
  // A tool call, a plan, a background task: a tool row named by the harness.
  const name = text(item.title) ?? text(at(data, "name")) ?? text(at(data, "type")) ?? item.kind;
  const input = at(data, "input");
  return {
    ...base,
    type: "dynamic_tool",
    toolName: name,
    input: input === undefined ? data : input,
    ...(item.text === null ? {} : { output: outputOfToolRow(name, item.text) }),
  };
};

/**
 * A tool row's output as the agent's harness reported it, unless t3code would read it as a page
 * reference: only Mend's own record of a publish names a page.
 */
const outputOfToolRow = (toolName: string, output: string): unknown =>
  htmlRenderFromToolItem({ toolName, output }) === undefined &&
  mcpAppFromToolItem({ toolName, output }) === undefined
    ? output
    : { text: output };

const questionsOf = (request: MendRequest): ReadonlyArray<OrchestrationV2UserInputQuestion> =>
  (request.questions ?? []).flatMap((question) => {
    const id = question.id.trim();
    const asked = question.question.trim();
    if (id.length === 0 || asked.length === 0) return [];
    return [
      {
        id,
        header: nonEmpty(question.header, "Question"),
        question: asked,
        options: question.options.flatMap((option) => {
          const label = option.label.trim();
          return label.length === 0
            ? []
            : [{ label, description: nonEmpty(option.description, label) }];
        }),
        multiSelect: question.multiSelect,
      },
    ];
  });

const requestItemStatusOf = (status: string): OrchestrationV2TurnItemStatus =>
  status === "pending" ? "waiting" : status === "resolved" ? "completed" : "cancelled";

const turnItemOfRequest = (request: MendRequest, base: Base): OrchestrationV2TurnItem => {
  const requestId = RuntimeRequestId.make(request.id);
  const kind = requestKindOf(request.kind);
  if (kind === "user_input") {
    const questions = questionsOf(request);
    return {
      ...base,
      type: "user_input_request",
      requestId,
      questions,
      ...(request.answers === null
        ? {}
        : {
            questionAnswer: {
              requestId: request.id,
              questionTextById: Object.fromEntries(
                questions.map((question) => [question.id, question.question]),
              ),
              answers: request.answers,
              attachmentsByQuestionId: {},
            },
          }),
    };
  }
  const prompt = [text(request.title), detailText(request.detail)]
    .filter((part): part is string => part !== undefined)
    .filter((part, index, parts) => parts.indexOf(part) === index)
    .join("\n");
  return {
    ...base,
    type: "approval_request",
    requestId,
    requestKind: kind === "dynamic_tool_call" || kind === "auth_refresh" ? "permission" : kind,
    ...(prompt.length === 0 ? {} : { prompt }),
    options: APPROVAL_OPTIONS,
  };
};

interface Recorded {
  readonly createdAt: string;
  readonly id: string;
  readonly sourceOrder?: number | undefined;
}

/** At the same timestamp prefer the order Mend recorded, using id as the final tie-breaker. */
const byRecorded = (left: Recorded, right: Recorded): number =>
  Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
  (left.sourceOrder ?? Number.POSITIVE_INFINITY) -
    (right.sourceOrder ?? Number.POSITIVE_INFINITY) ||
  left.id.localeCompare(right.id);

interface TurnEntries {
  readonly items: Array<OrchestrationV2TurnItem>;
  readonly messages: Array<OrchestrationV2ConversationMessage>;
}

const turnEntries = (
  source: ThreadSource,
  turn: MendTurn,
  _index: number,
  items: ReadonlyArray<MendItem>,
  requests: ReadonlyArray<MendRequest>,
): TurnEntries => {
  const threadId = threadIdOf(source);
  const providerThreadId = providerThreadIdOf(source.session);
  const runId = runIdOf(source, turn);
  const ordinalBase = (turn.ordinal + 1) * TURN_ORDINAL_STRIDE;
  const fromHarness = turn.origin === "harness";
  const userMessageId = userMessageIdOf(source, turn);
  const created = utc(turn.createdAt);
  const out: TurnEntries = { items: [], messages: [] };
  // A message the gateway sent with images: the person's words, and the images as attachments.
  const images = source.imagesOf(userMessageId);
  const adoptedSteer = source.steers.find(
    (steer) => steer.outcome.kind === "queued" && steer.outcome.turnId === turn.id,
  );
  const composer = source.messageContexts?.find((entry) => entry.messageId === userMessageId);
  const context = adoptedSteer?.context ?? composer?.context;
  const words =
    adoptedSteer?.text ??
    composer?.text ??
    wordsOf(
      turn.input,
      images.map((sent) => ({ name: sent.image.name, path: sent.path })),
    );
  const attachments = images.map((sent) => attachmentOf(sent.image));
  // A turn the harness opened itself has no one's words to show: like native T3's background
  // wake, its message carries a notification and its timeline entry is a notification row.
  const notification = fromHarness ? harnessTurnNotification(turn.input) : undefined;

  out.messages.push({
    createdBy: fromHarness ? "agent" : "user",
    creationSource: fromHarness ? "provider" : "web",
    id: userMessageId,
    threadId,
    runId,
    nodeId: turnNodeIdOf(turn.id),
    role: fromHarness ? "system" : "user",
    text: words,
    ...(notification === undefined ? {} : { notification }),
    ...(context === undefined ? {} : { context }),
    attachments,
    streaming: false,
    createdAt: created,
    updatedAt: created,
  });
  const inputItem = {
    id: userItemIdOf(runId),
    threadId,
    runId,
    nodeId: turnNodeIdOf(turn.id),
    providerThreadId,
    providerTurnId: providerTurnIdOf(turn),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ordinalBase,
    status: "completed",
    title: null,
    startedAt: created,
    completedAt: created,
    updatedAt: created,
  } as const;
  out.items.push(
    notification === undefined
      ? {
          ...inputItem,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: words,
          ...(context === undefined ? {} : { context }),
          attachments,
        }
      : { ...inputItem, type: "notification", ...notification },
  );

  type Entry =
    | {
        readonly kind: "steer";
        readonly createdAt: string;
        readonly id: string;
        readonly sourceOrder: number | undefined;
        readonly steer: ShownSteer | undefined;
        readonly receipt: MendTurnSteer | undefined;
      }
    | {
        readonly kind: "item";
        readonly createdAt: string;
        readonly id: string;
        readonly sourceOrder: number | undefined;
        readonly item: MendItem;
      }
    | {
        readonly kind: "request";
        readonly createdAt: string;
        readonly id: string;
        readonly request: MendRequest;
      };
  const receipts = new Map(
    (turn.steers ?? []).map((receipt) => [receipt.clientSteerId ?? receipt.id, receipt]),
  );
  const steering: Array<Entry> = [];
  for (const steer of source.steers) {
    if (steer.targetTurnId !== turn.id) continue;
    const receipt = receipts.get(steer.clientSteerId);
    receipts.delete(steer.clientSteerId);
    if (steer.outcome.kind === "queued" || steer.outcome.kind === "returned") continue;
    steering.push({
      kind: "steer",
      createdAt: receipt?.createdAt ?? steer.requestedAt,
      id: steer.clientSteerId,
      sourceOrder: receipt?.ordinal,
      steer,
      receipt,
    });
  }
  for (const receipt of receipts.values()) {
    if (receipt.delivery._tag !== "Queued")
      steering.push({
        kind: "steer",
        createdAt: receipt.createdAt,
        id: receipt.id,
        sourceOrder: receipt.ordinal,
        steer: undefined,
        receipt,
      });
  }
  const entries: Array<Entry> = [
    ...steering,
    ...items.map(
      (item): Entry => ({
        kind: "item",
        createdAt: item.createdAt,
        id: item.id,
        // Imported items share the transaction timestamp. Their sequence is the transcript order.
        // A live item's sequence changes as it streams, so it cannot order a live turn.
        sourceOrder: turn.imported ? item.seq : undefined,
        item,
      }),
    ),
    ...requests.map(
      (request): Entry => ({
        kind: "request",
        createdAt: request.createdAt,
        id: request.id,
        request,
      }),
    ),
  ].toSorted(byRecorded);

  let ordinal = ordinalBase;
  for (const entry of entries) {
    ordinal += 1;
    if (entry.kind === "steer") {
      const { steer, receipt } = entry;
      const messageId = MessageId.make(steer?.messageId ?? `message:steer:${entry.id}`);
      const id = TurnItemId.make(
        steer?.intent === "promoted_queued_to_steer"
          ? `input:${steer.runId}`
          : `steer-input:${entry.id}`,
      );
      const sent = source.imagesOf(messageId);
      const steerText =
        steer?.text ??
        wordsOf(
          receipt?.input ?? "",
          sent.map((image) => ({ name: image.image.name, path: image.path })),
        );
      const steerAttachments = sent.map((image) => attachmentOf(image.image));
      const started = utc(entry.createdAt);
      const updated = utc(receipt?.updatedAt ?? entry.createdAt);
      const error =
        steer?.outcome.kind === "failed"
          ? steer.outcome.reason
          : steer === undefined && receipt?.delivery._tag === "NotSent"
            ? `Mend did not send this message or queue a turn: ${receipt.delivery.reason}.`
            : null;
      const status =
        error !== null ? "failed" : steer?.outcome.kind === "pending" ? "pending" : "completed";
      out.messages.push({
        createdBy: "user",
        creationSource: "web",
        id: messageId,
        threadId,
        runId,
        nodeId: turnNodeIdOf(turn.id),
        role: "user",
        text: steerText,
        ...(steer?.context === undefined ? {} : { context: steer.context }),
        attachments: steerAttachments,
        streaming: false,
        createdAt: started,
        updatedAt: updated,
      });
      const base = {
        threadId,
        runId,
        nodeId: turnNodeIdOf(turn.id),
        providerThreadId,
        providerTurnId: providerTurnIdOf(turn),
        nativeItemRef: null,
        title: null,
        startedAt: started,
        completedAt: status === "pending" ? null : updated,
        updatedAt: updated,
      };
      out.items.push({
        ...base,
        id,
        parentItemId: null,
        ordinal,
        status,
        createdBy: "user",
        creationSource: "web",
        type: "user_message",
        messageId,
        inputIntent: steer?.intent ?? "steer",
        text: steerText,
        ...(steer?.context === undefined ? {} : { context: steer.context }),
        attachments: steerAttachments,
      });
      if (error !== null)
        out.items.push({
          ...base,
          id: TurnItemId.make(`steer-error:${entry.id}`),
          parentItemId: id,
          ordinal: ++ordinal,
          status: "failed",
          type: "error",
          failure: { class: "unknown", message: error, code: null, retryable: false },
        });
      continue;
    }
    if (entry.kind === "item") {
      const { item } = entry;
      const updated = utc(item.updatedAt);
      // Stop can end a turn without a final item notification. Preserve the recorded item,
      // while showing that its interrupted attempt is no longer running after reconnect. A
      // completed turn leaves running only what can outlive it (SLNT-1671).
      const status =
        item.status !== "in-progress"
          ? itemStatusOf(item.status)
          : turn.status === "interrupted" || turn.status === "cancelled" || turn.status === "failed"
            ? turn.status
            : turn.status === "completed" && !canOutliveTurn(item, source.session.harness)
              ? settledInCompletedTurnOf(item)
              : "running";
      const settled =
        status !== "running" && item.status === "in-progress"
          ? utc(turn.endedAt ?? item.updatedAt)
          : updated;
      const mapped = turnItemOfMendItem(item, {
        id: TurnItemId.make(item.id),
        threadId,
        runId,
        nodeId: turnNodeIdOf(turn.id),
        providerThreadId,
        providerTurnId: providerTurnIdOf(turn),
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title: item.title,
        startedAt: utc(item.createdAt),
        completedAt: status === "running" ? null : settled,
        updatedAt: settled,
      });
      if (mapped === null) continue;
      out.items.push(withMcpApp(mapped, source.mcpAppRefs?.get(item.id), item.data));
      if (mapped.type === "assistant_message") {
        out.messages.push({
          createdBy: "agent",
          creationSource: "provider",
          id: mapped.messageId,
          threadId,
          runId: mapped.runId,
          nodeId: mapped.nodeId,
          role: "assistant",
          text: mapped.text,
          attachments: [],
          streaming: mapped.streaming,
          createdAt: utc(item.createdAt),
          updatedAt: updated,
        });
      }
      continue;
    }
    const { request } = entry;
    const decided = request.decidedAt === null ? null : utc(request.decidedAt);
    out.items.push(
      turnItemOfRequest(request, {
        id: TurnItemId.make(`request:${request.id}`),
        threadId,
        runId,
        nodeId: turnNodeIdOf(turn.id),
        providerThreadId,
        providerTurnId: providerTurnIdOf(turn),
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: requestItemStatusOf(request.status),
        title: request.title,
        startedAt: utc(request.createdAt),
        completedAt: decided,
        updatedAt: decided ?? utc(request.createdAt),
      }),
    );
  }

  // A turn that failed says why, after everything it did.
  if (turn.status === "failed" && turn.error !== null && turn.error.trim().length > 0) {
    const ended = utc(turn.endedAt ?? turn.createdAt);
    out.items.push({
      id: TurnItemId.make(`turn-error:${turn.id}`),
      threadId,
      runId,
      nodeId: turnNodeIdOf(turn.id),
      providerThreadId,
      providerTurnId: providerTurnIdOf(turn),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal + 1,
      status: "failed",
      title: null,
      startedAt: ended,
      completedAt: ended,
      updatedAt: ended,
      type: "error",
      failure: {
        class: "unknown",
        message: truncate(turn.error.trim(), 4_000),
        code: null,
        retryable: null,
      },
    });
  }
  return out;
};

/**
 * A message in the gateway's queue: its user message, and why Mend refused it if it did. While it
 * waits behind a running turn it is composer state, not conversation history: t3code's own server
 * gives a queued run its message and no timeline item until the run starts, and shows it only in
 * the Queued panel (`deriveThreadQueueWorkflowState`). An item here drew it twice (SLNT-1672).
 */
const pendingEntries = (
  source: ThreadSource,
  entry: ThreadSource["pending"][number],
  index: number,
): TurnEntries => {
  const threadId = threadIdOf(source);
  const providerThreadId = providerThreadIdOf(source.session);
  const runId = RunId.make(entry.runId);
  const messageId = MessageId.make(entry.messageId);
  const ordinalBase = (index + 1) * TURN_ORDINAL_STRIDE;
  const requested = utc(entry.requestedAt);
  const out: TurnEntries = { items: [], messages: [] };
  out.messages.push({
    createdBy: "user",
    creationSource: "web",
    id: messageId,
    threadId,
    runId,
    nodeId: null,
    role: "user",
    text: entry.text,
    ...(entry.context === undefined ? {} : { context: entry.context }),
    attachments: entry.images.map(attachmentOf),
    streaming: false,
    createdAt: requested,
    updatedAt: requested,
  });
  if (entry.state === "queued") return out;
  out.items.push({
    id: userItemIdOf(runId),
    threadId,
    runId,
    nodeId: null,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ordinalBase,
    status: "completed",
    title: null,
    startedAt: requested,
    completedAt: requested,
    updatedAt: requested,
    createdBy: "user",
    creationSource: "web",
    type: "user_message",
    messageId,
    // Taken back, it stays hidden as t3code hides a cancelled queued run's input.
    inputIntent: entry.state === "cancelled" ? "queued_turn" : "turn_start",
    text: entry.text,
    ...(entry.context === undefined ? {} : { context: entry.context }),
    attachments: entry.images.map(attachmentOf),
  });
  if (entry.state === "failed") {
    out.items.push({
      id: TurnItemId.make(`run-error:${entry.runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinalBase + 1,
      status: "failed",
      // A failed preparation is t3code's own, which its timeline offers to retry.
      title: entry.preparationFailed ? "Workspace preparation failed" : null,
      startedAt: requested,
      completedAt: requested,
      updatedAt: requested,
      type: "error",
      failure: {
        class: "unknown",
        message: truncate(nonEmpty(entry.error, "Mend did not take this message."), 4_000),
        code: entry.preparationFailed ? ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE : null,
        retryable: null,
      },
    });
  }
  return out;
};

/**
 * What Mend says about people sharing the session's workspace (docs/adr/0016, decisions 6, 13 and
 * 14), as system notices: the waiting line right after the input of the turn that waits (it has
 * done nothing yet), and the shared-workspace and retirement lines after everything else, where
 * the thread stands now. A notice that no longer applies goes, and the client gets a snapshot.
 */
const noticeItems = (
  source: ThreadSource,
  turns: ReadonlyArray<MendTurn>,
): ReadonlyArray<OrchestrationV2TurnItem> => {
  const { notices } = source;
  const threadId = threadIdOf(source);
  const providerThreadId = providerThreadIdOf(source.session);
  // The block after every turn and every queued message.
  const endBase =
    (Math.max(0, ...turns.map((turn) => turn.ordinal + 1)) + source.pending.length + 1) *
    TURN_ORDINAL_STRIDE;
  const notice = (
    key: string,
    message: string,
    runId: RunId | null,
    ordinal: number,
    when: DateTime.Utc,
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make(`notice:${key}:${source.session.id}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: when,
    completedAt: when,
    updatedAt: when,
    type: "system_notice",
    message,
  });
  const out: Array<OrchestrationV2TurnItem> = [];
  const sessionAt = utc(source.session.updatedAt);
  if (source.nativeHistory?.fork?.operation.progress.kind === "awaitingNative") {
    out.push(
      notice(
        "fork-preparation",
        `Files restored from checkpoint ${source.nativeHistory.fork.provenance.sourceCheckpointId}. Native conversation will be prepared on your first message.`,
        null,
        endBase + 7,
        sessionAt,
      ),
    );
  }
  if (source.nextMode !== null) {
    out.push(notice("next-mode", nextModeLineOf(source.nextMode), null, endBase + 4, sessionAt));
  }
  if (source.nextEffort !== null && source.nextEffort !== source.agent.protocolOptions?.effort) {
    const line = nextEffortLineOf(source.nextEffort, source.agent.protocolOptions?.effort ?? null);
    out.push(notice("next-effort", line, null, endBase + 5, sessionAt));
  }
  if (source.nextModel !== null && source.nextModel !== threadModelOptionsOf(source).runningModel) {
    const line = nextModelLineOf(threadModelOptionsOf(source), source.nextModel);
    out.push(notice("next-model", line, null, endBase + 6, sessionAt));
  }
  if (source.sharedWorktree && source.turnCheckpoints.size > 0) {
    out.push(notice("shared-worktree", SHARED_CHAIN_NOTICE, null, endBase + 3, sessionAt));
  }
  if (notices.sharedWorkspace !== null) {
    out.push(notice("shared-workspace", notices.sharedWorkspace, null, endBase, sessionAt));
  }
  if (notices.retirement !== null) {
    out.push(notice("workspace-retirement", notices.retirement, null, endBase + 1, sessionAt));
  }
  const { waiting } = notices;
  if (waiting !== null) {
    const index = turns.findIndex((turn) => turn.id === waiting.turnId);
    const turn = turns[index];
    out.push(
      turn === undefined
        ? notice("waiting", waiting.line, null, endBase + 2, utc(waiting.since))
        : notice(
            "waiting",
            waiting.line,
            runIdOf(source, turn),
            // The last ordinal of the waiting turn's block: after its input, before anything
            // the turn does once it starts (by then the line is gone).
            (turn.ordinal + 2) * TURN_ORDINAL_STRIDE - 1,
            utc(waiting.since),
          ),
    );
  }
  return out;
};

const providerSessionOf = (
  source: ThreadSource,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2ProviderSession => {
  const provider = harnessProvider(source.session.harness);
  const active = runs.findLast((run) => isActiveRunStatus(run.status));
  const status: OrchestrationV2ProviderSession["status"] =
    source.agent.exitedAt !== null
      ? "stopped"
      : source.agent.status === "starting"
        ? "starting"
        : active?.status === "waiting"
          ? "waiting"
          : active !== undefined
            ? "running"
            : "ready";
  const thread = appThreadOf(source);
  const steering = harnessSteeringOf(source.session.harness);
  const rollback =
    (source.session.harness === "codex" || source.session.harness === "claude") &&
    source.nativeHistory?.position !== undefined &&
    source.nativeHistory.fence == null &&
    source.nativeHistory.observations.some(
      (observation) =>
        observation.kind === "ready" && observation.boundary.sessionId === source.session.id,
    );
  return {
    id: providerSessionIdOf(source.session),
    driver: provider?.driver ?? ProviderDriverKind.make(source.session.harness),
    providerInstanceId: thread.providerInstanceId,
    status,
    cwd: worktreePathOf(source.project, source.session),
    // Per-turn selections are requests. Mend has no observed resolved live-model field.
    model: null,
    capabilities: {
      ...MEND_PROVIDER_CAPABILITIES,
      threads: {
        ...MEND_PROVIDER_CAPABILITIES.threads,
        canForkThread:
          source.nativeHistory?.observations.some((item) => item.kind === "ready") ?? false,
        canForkFromTurn:
          source.nativeHistory?.observations.some((item) => item.kind === "ready") ?? false,
        canRollbackThread: rollback,
      },
      checkpointing: {
        ...MEND_PROVIDER_CAPABILITIES.checkpointing,
        appCanCheckpointFilesystem: rollback,
        providerCanRollbackConversation: rollback,
        providerRollbackReturnsSnapshot: rollback,
        providerCanReadConversationSnapshot: rollback,
      },
      turns: { ...MEND_PROVIDER_CAPABILITIES.turns, ...steering },
      streaming: {
        ...MEND_PROVIDER_CAPABILITIES.streaming,
        streamsPlanText: source.session.harness === "codex",
      },
      subagents: {
        ...MEND_PROVIDER_CAPABILITIES.subagents,
        canCloseSubagents: source.session.harness === "claude",
      },
      tools: {
        ...MEND_PROVIDER_CAPABILITIES.tools,
        supportsDynamicToolCallbacks: source.session.harness === "codex",
      },
      planning: {
        ...MEND_PROVIDER_CAPABILITIES.planning,
        planDeltasHaveItemIds: source.session.harness === "codex",
      },
      identity: {
        ...MEND_PROVIDER_CAPABILITIES.identity,
        nativeTurnIds: steering.exposesNativeTurnId ? "strong" : "none",
      },
    },
    createdAt: utc(source.agent.createdAt),
    updatedAt: thread.updatedAt,
    lastError: null,
  };
};

const providerThreadOf = (
  source: ThreadSource,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2ProviderThread => {
  const provider = harnessProvider(source.session.harness);
  const thread = appThreadOf(source);
  const driver = provider?.driver ?? ProviderDriverKind.make(source.session.harness);
  const nativeId =
    (source.nativeHistory?.providerSessionId ?? source.agent.providerSessionId)?.trim() ?? "";
  const activeOrdinals = runs
    .filter((run) => run.status !== "rolled_back")
    .map((run) => run.ordinal);
  return {
    id: providerThreadIdOf(source.session),
    driver,
    providerInstanceId: thread.providerInstanceId,
    providerSessionId: providerSessionIdOf(source.session),
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: nativeId.length === 0 ? null : { driver, nativeId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: runs.some((run) => isActiveRunStatus(run.status))
      ? "active"
      : source.agent.exitedAt === null
        ? "idle"
        : "not_loaded",
    firstRunOrdinal: activeOrdinals.length === 0 ? null : Math.min(...activeOrdinals),
    lastRunOrdinal: activeOrdinals.length === 0 ? null : Math.max(...activeOrdinals),
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: completedContextOf(source.turns),
    nativeMetadata: null,
    createdAt: utc(source.agent.createdAt),
    updatedAt: thread.updatedAt,
  };
};

const inTimelineOrder = (left: OrchestrationV2TurnItem, right: OrchestrationV2TurnItem) =>
  left.ordinal - right.ordinal || left.id.localeCompare(right.id);

/** Every turn item in timeline order, as t3code's projection keeps `visibleTurnItems`. */
const visibleOf = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> => {
  const withdrawn = new Set(
    runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const cancelled = new Set(runs.filter((run) => run.status === "cancelled").map((run) => run.id));
  return items
    .filter(
      (item) =>
        (item.runId === null || !withdrawn.has(item.runId)) &&
        !(
          item.type === "user_message" &&
          item.inputIntent === "queued_turn" &&
          item.runId !== null &&
          cancelled.has(item.runId)
        ),
    )
    .toSorted(inTimelineOrder)
    .map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    }));
};

/**
 * Each ended turn's checkpoint, in t3code's terms: one root scope for the thread, and a `ready`
 * checkpoint per turn whose files Mend read, numbered by its run, so the changed-files card shows
 * under the turn's last assistant message.
 */
const checkpointsOf = (
  source: ThreadSource,
  turns: ReadonlyArray<MendTurn>,
): Pick<OrchestrationV2ThreadProjection, "checkpointScopes" | "checkpoints"> => {
  const boundaries = (source.nativeHistory?.observations ?? []).flatMap((observation) =>
    observation.kind === "ready" && observation.boundary.sessionId === source.session.id
      ? [observation.boundary]
      : [],
  );
  if (source.turnCheckpoints.size === 0 && boundaries.length === 0)
    return { checkpointScopes: [], checkpoints: [] };
  const threadId = threadIdOf(source);
  const scopeId = CheckpointScopeId.make(`scope:${source.threadId}`);
  const scope: OrchestrationV2CheckpointScope = {
    id: scopeId,
    threadId,
    runId: null,
    nodeId: NodeId.make(`root:${source.threadId}`),
    parentScopeId: null,
    providerThreadId: providerThreadIdOf(source.session),
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: worktreePathOf(source.project, source.session),
    createdAt: utc(source.session.createdAt),
  };
  const checkpoints: Array<OrchestrationV2Checkpoint> = [];
  turns.forEach((turn) => {
    const checkpoint = source.turnCheckpoints.get(turn.id);
    if (checkpoint === undefined) return;
    const runId = runIdOf(source, turn);
    checkpoints.push({
      id: checkpointIdOf(checkpoint.id),
      threadId,
      scopeId,
      runId,
      nodeId: turnNodeIdOf(turn.id),
      parentCheckpointId: checkpoints.at(-1)?.id ?? null,
      ordinalWithinScope: checkpoints.length + 1,
      appRunOrdinal: turn.ordinal + 1,
      ref: CheckpointRef.make(checkpoint.ref),
      status: turn.withdrawnHistoryRevision != null ? "stale" : "ready",
      files: checkpoint.files.filter((file) => file.path.trim().length > 0),
      capturedAt: utc(checkpoint.capturedAt),
    });
  });
  for (const boundary of boundaries) {
    const turn =
      boundary.anchor.kind === "turn"
        ? turns.find(
            (candidate) =>
              boundary.anchor.kind === "turn" && candidate.id === boundary.anchor.turnId,
          )
        : null;
    if (boundary.anchor.kind === "turn" && turn == null) continue;
    const prior = turn == null ? undefined : source.turnCheckpoints.get(turn.id);
    if (turn != null) {
      const duplicate = checkpoints.findIndex(
        (checkpoint) => checkpoint.runId === runIdOf(source, turn),
      );
      if (duplicate >= 0) checkpoints.splice(duplicate, 1);
    }
    checkpoints.push({
      id: CheckpointId.make(`boundary:${boundary.id}`),
      threadId,
      scopeId,
      runId: turn == null ? null : runIdOf(source, turn),
      nodeId: turn == null ? scope.nodeId : turnNodeIdOf(turn.id),
      parentCheckpointId: null,
      ordinalWithinScope: turn == null ? 0 : turn.ordinal + 1,
      appRunOrdinal: turn == null ? null : turn.ordinal + 1,
      ref: CheckpointRef.make(boundary.checkpointSha),
      status: turn?.withdrawnHistoryRevision != null ? "stale" : "ready",
      files: prior?.id === boundary.checkpointId ? prior.files : [],
      capturedAt: utc(boundary.observedAt.toISOString()),
    });
  }
  checkpoints.sort(
    (a, b) => a.ordinalWithinScope - b.ordinalWithinScope || a.id.localeCompare(b.id),
  );
  return {
    checkpointScopes: [scope],
    checkpoints: checkpoints.map((checkpoint, index) => ({
      ...checkpoint,
      parentCheckpointId: index === 0 ? null : (checkpoints[index - 1]?.id ?? null),
    })),
  };
};

export const threadProjectionOf = (
  source: ThreadSource,
  items: ReadonlyArray<MendItem>,
): OrchestrationV2ThreadProjection => {
  const inherited = inheritedMcpAppsOf(source, inheritedProjectionOf(source.nativeHistory));
  const mergeBack = mergeBackProjectionOf(source);
  const runs = runsOf(source).map((run) => ({
    ...run,
    contextHandoffId:
      mergeBack.handoffs.find((handoff) => handoff.targetRunId === run.id)?.id ?? null,
  }));
  const itemsByTurn = new Map<string, Array<MendItem>>();
  for (const item of items) {
    const list = itemsByTurn.get(item.turnId) ?? [];
    list.push(item);
    itemsByTurn.set(item.turnId, list);
  }
  const requestsByTurn = new Map<string, Array<MendRequest>>();
  for (const request of source.requests) {
    const list = requestsByTurn.get(request.turnId) ?? [];
    list.push(request);
    requestsByTurn.set(request.turnId, list);
  }
  const recordedItems: Array<OrchestrationV2TurnItem> = [];
  const messages: Array<OrchestrationV2ConversationMessage> = [];
  const turns = source.turns.toSorted(byOrdinal);
  turns.forEach((turn, index) => {
    const entries = turnEntries(
      source,
      turn,
      index,
      itemsByTurn.get(turn.id) ?? [],
      requestsByTurn.get(turn.id) ?? [],
    );
    recordedItems.push(...entries.items);
    messages.push(...entries.messages);
  });
  source.pending.forEach((entry, index) => {
    const entries = pendingEntries(
      source,
      entry,
      Math.max(0, ...turns.map((turn) => turn.ordinal + 1)) + index,
    );
    recordedItems.push(...entries.items);
    messages.push(...entries.messages);
  });
  const checklists = claudeTaskListsOf(items, recordedItems);
  recordedItems.push(...checklists);
  // A compact snapshot restores visible items in timeline order. Put generated checklists
  // with their turns on import, leaving the raw order of notices and live sessions alone.
  if (checklists.length > 0 && source.session.importedConversationWaiting)
    recordedItems.sort(inTimelineOrder);
  recordedItems.push(...noticeItems(source, turns), ...mergeBack.items);
  const native = nativeTaskProjectionOf(source, items, recordedItems);
  const turnItems =
    source.session.harness === "claude"
      ? settleClaudeChildCommands(items, turns, native.turnItems)
      : native.turnItems;
  const graph = turnGraphOf(source);
  const thread = appThreadOf(source);
  const latestItem = items.reduce<DateTime.Utc>((latest, item) => {
    const updated = utc(item.updatedAt);
    return updated.epochMilliseconds > latest.epochMilliseconds ? updated : latest;
  }, thread.updatedAt);
  return {
    thread,
    runs,
    ...graph,
    nodes: [...graph.nodes, ...native.nodes],
    subagents: native.subagents,
    providerSessions: [providerSessionOf(source, runs)],
    providerThreads: [
      {
        ...providerThreadOf(source, runs),
        pendingBackgroundTasks: [
          ...new Map(
            [...native.pendingBackgroundTasks, ...waitingTasksOf(source.notices)].map((task) => [
              task.taskId,
              task,
            ]),
          ).values(),
        ],
        handoffIds: mergeBack.handoffs.map((handoff) => handoff.id),
      },
    ],
    runtimeRequests: runtimeRequestsOf(source),
    messages: messages.filter(
      (message) =>
        message.runId === null ||
        !runs.some((run) => run.id === message.runId && run.status === "rolled_back"),
    ),
    plans: [...proposedPlansOf(source, items), ...todoPlansOf(turnItems)],
    turnItems,
    ...checkpointsOf(source, turns),
    contextHandoffs: mergeBack.handoffs,
    contextTransfers: mergeBack.transfers,
    visibleTurnItems: [
      ...inherited,
      ...visibleOf(turnItems, runs).map((item, index) => ({
        ...item,
        position: inherited.length + index,
      })),
    ],
    updatedAt: latestItem,
  };
};

/**
 * The background work a thread's items hold open, as t3code's own server derives it for the
 * shell (`derivePendingBackgroundWork` over the projection's runs and turn items): a background
 * agent, a task or a tool the harness still reports in progress.
 */
export const backgroundWorkOf = (source: ThreadSource, items: ReadonlyArray<MendItem>) => {
  const { runs, turnItems, providerThreads } = threadProjectionOf(source, items);
  return derivePendingBackgroundWork({
    latestRun: runs.at(-1) ?? null,
    providerThreads,
    turnItems,
    runs,
  });
};

/** The newest turn ordinal in a projection: what t3code's bounded snapshot calls its watermark. */
export const latestLocalTurnOrdinalOf = (
  projection: OrchestrationV2ThreadProjection,
): number | null =>
  projection.turnItems.reduce<number | null>(
    (latest, item) => (latest === null || item.ordinal > latest ? item.ordinal : latest),
    null,
  );

/**
 * A client opting into compact snapshots restores local timeline rows at the start of
 * turnItems. Only omit that prefix when every object will be restored in the same order.
 */
export const snapshotItems = (projection: OrchestrationV2ThreadProjection, compact: boolean) => {
  if (!compact) return { projection };
  let prefix = 0;
  for (const row of projection.visibleTurnItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    if (projection.turnItems[prefix] !== row.item) return { projection };
    prefix += 1;
  }
  if (prefix === 0) return { projection };
  return {
    projection: { ...projection, turnItems: projection.turnItems.slice(prefix) },
    turnItemsOmitLocalVisible: true as const,
  };
};
