import { randomUUID } from "node:crypto";

import {
  CommandId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadReadInput,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadProjection,
} from "@mend/t3-contracts";
import { DateTime, Effect, Schema } from "effect";

import { dispatchCommand } from "./commands.ts";
import type { PersonHub } from "./hub.ts";
import type { BearerSession } from "./state.ts";

const list = Schema.Struct({
  ...OrchestratorMcpThreadListInput.fields,
  allProjects: Schema.optionalKey(Schema.Boolean),
});
const projects = Schema.Struct({ cursor: list.fields.cursor, limit: list.fields.limit });
const read = Schema.Struct({
  ...OrchestratorMcpThreadReadInput.fields,
  afterPosition: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: list.fields.cursor,
});
const organize = Schema.Struct({
  threadId: ThreadId,
  action: Schema.Literals([
    "settle",
    "unsettle",
    "pin",
    "unpin",
    "snooze",
    "unsnooze",
    "mark_unread",
    "archive",
    "unarchive",
  ]),
  snoozedUntil: Schema.optionalKey(Schema.String),
});
const tool = (name: string, description: string, input: Schema.Top) => ({
  name,
  description,
  inputSchema: Schema.toJsonSchemaDocument(input).schema,
});
const reads = [
  tool("t3_project_list", "List visible Mend projects.", projects),
  tool("t3_thread_list", "List threads in a project or across all projects.", list),
  tool("t3_thread_read", "Read messages or activity in one thread.", read),
];
const writes = [tool("t3_thread_organize", "Organize a thread in your T3 Code sidebar.", organize)];
export const peerTools = (canOrganize: boolean) => (canOrganize ? [...reads, ...writes] : reads);
const invalid = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Check the tool name and arguments.",
  });
const missing = () =>
  new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such visible thread." });
const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
) =>
  Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
    Effect.mapError(invalid),
  );

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);
const summary = (thread: OrchestrationV2ThreadShell, now: number, environmentId: string) => ({
  threadId: thread.id,
  projectId: thread.projectId,
  title: thread.title,
  link: "[Thread](t3-thread://v2/" + environmentId + "/" + thread.id + ")",
  createdBy: thread.createdBy,
  creationSource: thread.creationSource,
  status: thread.status,
  latestRunId: thread.latestRunId,
  providerInstanceId: thread.providerInstanceId,
  model: thread.modelSelection.model,
  runtimeMode: thread.runtimeMode,
  interactionMode: thread.interactionMode,
  linkedPullRequest: thread.linkedPullRequest ?? null,
  settled: thread.settledOverride === "settled",
  settledAt: iso(thread.settledAt),
  snoozed: thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > now,
  snoozedUntil: iso(thread.snoozedUntil),
  pinned: thread.pinnedAt != null,
  parentThreadId: thread.lineage.parentThreadId,
  relationshipToParent: thread.lineage.relationshipToParent,
  itemCount: thread.itemCount,
  createdAt: iso(thread.createdAt),
  updatedAt: iso(thread.updatedAt),
});

const history = (projection: OrchestrationV2ThreadProjection, input: typeof read.Type) => {
  const after = input.afterPosition,
    before = input.beforePosition;
  const limit = input.limit ?? 20;
  const entries = projection.visibleTurnItems.filter(({ item }) =>
    input.itemId !== undefined
      ? item.id === input.itemId
      : input.view === "activity" ||
        item.type === "assistant_message" ||
        item.type === "user_message",
  );
  const from = after === undefined ? 0 : entries.findIndex(({ position }) => position > after);
  const start = from < 0 ? entries.length : from;
  const to =
    before === undefined ? entries.length : entries.findIndex(({ position }) => position >= before);
  const end = to < 0 ? entries.length : to;
  const page =
    after === undefined
      ? entries.slice(Math.max(0, end - limit), end)
      : entries.slice(start, start + limit);
  const last = page.at(-1),
    first = page[0];
  const items = page.map(({ item, position, visibility, sourceThreadId }) => {
    const full =
      "text" in item && typeof item.text === "string"
        ? item.text
        : item.type === "command_execution"
          ? (item.output ?? null)
          : null;
    const offset = input.textOffset ?? 0;
    const text =
      full?.slice(offset, offset + Math.min(input.maxCharsPerItem ?? 4000, 20000)) ?? null;
    const next = offset + (text?.length ?? 0);
    const more = full !== null && next < full.length;
    return {
      itemId: item.id,
      position,
      visibility,
      sourceThreadId,
      runId: item.runId,
      messageId: "messageId" in item ? item.messageId : null,
      createdBy: "createdBy" in item ? item.createdBy : null,
      creationSource: "creationSource" in item ? item.creationSource : null,
      type: item.type,
      status: item.status,
      title: item.title,
      text,
      textTruncated: more,
      nextTextOffset: more ? next : null,
      updatedAt: iso(item.updatedAt),
    };
  });
  return {
    items,
    hasMore: last !== undefined && last !== entries.at(-1),
    nextPosition: last?.position ?? null,
    earlierPosition: first !== undefined && first !== entries[0] ? first.position : null,
    recentRuns: projection.runs.slice(-(input.runLimit ?? 5)).map((run) => ({
      runId: run.id,
      ordinal: run.ordinal,
      status: run.status,
      providerInstanceId: run.providerInstanceId,
      model: run.modelSelection.model,
      requestedAt: iso(run.requestedAt),
      startedAt: iso(run.startedAt),
      completedAt: iso(run.completedAt),
    })),
  };
};

// Deliberately no launch, send, credentials, or forwarding. A peer can never create
// work outside its link or turn its link into another client session.
export const callPeerTool = Effect.fnUntraced(function* (
  hub: PersonHub,
  session: BearerSession,
  canOrganize: boolean,
  name: unknown,
  args: unknown,
  now: number,
  environmentId: string,
) {
  switch (name) {
    case "t3_project_list": {
      const { cursor = 0, limit = 50 } = yield* decode(projects, args);
      const shell = yield* hub.shellSnapshot;
      const page = shell.projects.slice(cursor, cursor + limit);
      return {
        projects: page.map((project) => ({ ...project, deletedAt: null })),
        nextCursor: cursor + limit < shell.projects.length ? cursor + limit : null,
      };
    }
    case "t3_thread_list": {
      const input = yield* decode(list, args);
      if ((input.projectId !== undefined) === (input.allProjects === true)) return yield* invalid();
      const shell = yield* hub.shellSnapshot;
      const rows = shell.threads
        .filter((thread) => input.allProjects || thread.projectId === input.projectId)
        .map((thread) => summary(thread, now, environmentId))
        .filter(
          (row) =>
            (input.includeSubagents || row.relationshipToParent !== "subagent") &&
            (input.statuses === undefined || input.statuses.includes(row.status)) &&
            (input.titleContains === undefined ||
              row.title.toLowerCase().includes(input.titleContains.toLowerCase())) &&
            (input.settled === undefined || row.settled === input.settled) &&
            (input.snoozed === undefined || row.snoozed === input.snoozed),
        );
      const start = input.cursor ?? 0,
        end = start + (input.limit ?? 50);
      return {
        projectId: input.projectId ?? null,
        currentThreadId: null,
        threads: rows.slice(start, end),
        total: rows.length,
        nextCursor: end < rows.length ? end : null,
      };
    }
    case "t3_thread_read": {
      const input = yield* decode(read, args);
      if (
        (input.beforePosition !== undefined && input.afterPosition !== undefined) ||
        (input.textOffset !== undefined && input.itemId === undefined)
      )
        return yield* invalid();
      const snapshot = yield* hub.threadSnapshot(input.threadId);
      if (!snapshot) return yield* missing();
      const shell = yield* hub.shellSnapshot;
      const thread =
        shell.threads.find((t) => t.id === input.threadId) ??
        (yield* hub.archivedShell).threads.find((t) => t.id === input.threadId);
      if (!thread) return yield* missing();
      const { projection } = snapshot;
      return {
        thread: {
          ...summary(thread, now, environmentId),
          activeRunId: thread.activeRunId,
          titleRegeneration: null,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          runCount: projection.runs.length,
          pendingRequestCount: projection.runtimeRequests.filter((r) => r.status === "pending")
            .length,
          archived: thread.archivedAt !== null,
        },
        ...history(projection, input),
      };
    }
    case "t3_thread_organize": {
      if (!canOrganize)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This link or call allows reads only.",
        });
      const { threadId, action, snoozedUntil } = yield* decode(organize, args);
      const common = { commandId: CommandId.make(randomUUID()), threadId };
      switch (action) {
        case "snooze":
          if (!snoozedUntil || !Number.isFinite(Date.parse(snoozedUntil))) return yield* invalid();
          return yield* dispatchCommand(hub, session, {
            ...common,
            type: "thread.snooze",
            snoozedUntil,
          });
        case "unsnooze":
        case "unsettle":
          return yield* dispatchCommand(hub, session, {
            ...common,
            type: `thread.${action}`,
            reason: "user",
          });
        case "mark_unread":
          return yield* dispatchCommand(hub, session, { ...common, type: "thread.mark-unread" });
        default:
          return yield* dispatchCommand(hub, session, { ...common, type: `thread.${action}` });
      }
    }
    default:
      return yield* invalid();
  }
});
