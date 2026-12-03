/**
 * A protocol-mode session read as a conversation: the durable authored turns, the items the agent
 * said or did during each, and what it asked a person to decide. The shapes here are the least
 * any client needs; the phone parses its own DTOs into them and the desktop passes the contract's
 * wire types, which carry more. Nothing here may use newer Array prototype methods: the phone's
 * runtime does not have all of them.
 */

import { sortedCopy } from "./order.ts";

export type AgentSteerDeliveryDto =
  | { readonly _tag: "Sending" }
  | { readonly _tag: "Accepted"; readonly evidence: "provider-acknowledged" | "transport-written" }
  | { readonly _tag: "Queued"; readonly turnId: string; readonly reason: string }
  | { readonly _tag: "Unknown"; readonly reason: string }
  | { readonly _tag: "NotSent"; readonly reason: string };

export interface AgentTurnSteerDto {
  readonly id: string;
  readonly turnId: string;
  readonly ordinal: number;
  readonly author: string;
  readonly input: string;
  readonly createdAt: string;
  readonly delivery: AgentSteerDeliveryDto;
  /** When the agent took the words into its turn; null until it did, absent from older servers. */
  readonly takenAt?: string | null;
  /** The key its message was sent under; absent from older servers. */
  readonly clientMessageId?: string | null;
}

export interface AgentTurnDto {
  readonly id: string;
  readonly ordinal: number;
  /** `request` (sent by Mend) or `harness` (the agent opened it); absent from older servers. */
  readonly origin?: string;
  /** Who sent it: a Mend user id, or null for a turn Mend sent itself. */
  readonly author?: string | null;
  /** Whose login it ran on (docs/adr/0013); absent from older servers. See `turnPayerWords`. */
  readonly billedUserId?: string | null;
  readonly billedAccountName?: string | null;
  readonly steerSender?: string | null;
  readonly steers?: ReadonlyArray<AgentTurnSteerDto>;
  readonly fromSteer?: string | null;
  /** The key the message that opened it was sent under; absent from older servers. */
  readonly clientMessageId?: string | null;
  readonly input: string;
  readonly status: string;
  readonly error: string | null;
  readonly createdAt: string;
}

export interface AgentItemDto {
  readonly id: string;
  /** Session-wide update cursor. It changes when an in-progress item grows. */
  readonly seq: number;
  readonly turnId: string;
  readonly kind: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string | null;
  /** The item's structured record; a `task` item's is read by `agentTaskOf`. */
  readonly data?: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * The harness's id of the item within its process: what a conversation stream's `item.delta`
   * names. Absent where a client does not follow the stream.
   */
  readonly processId?: string | undefined;
  readonly providerItemId?: string | undefined;
}

export interface AgentInputOptionDto {
  readonly label: string;
  readonly description: string | null;
}

export interface AgentInputQuestionDto {
  readonly id: string;
  readonly header: string | null;
  readonly question: string;
  readonly options: ReadonlyArray<AgentInputOptionDto>;
  readonly multiSelect: boolean;
}

export interface AgentRequestDto {
  readonly id: string;
  readonly turnId: string;
  readonly kind: string;
  readonly title: string | null;
  readonly detail: unknown;
  readonly questions: ReadonlyArray<AgentInputQuestionDto> | null;
  readonly status: string;
  readonly decision: string | null;
  readonly answers: Readonly<Record<string, ReadonlyArray<string>>> | null;
  readonly createdAt: string;
}

export interface AgentConversation<
  T extends AgentTurnDto = AgentTurnDto,
  I extends AgentItemDto = AgentItemDto,
  R extends AgentRequestDto = AgentRequestDto,
> {
  readonly turns: ReadonlyArray<T>;
  readonly items: ReadonlyArray<I>;
  readonly requests: ReadonlyArray<R>;
}

export type AgentConversationDto = AgentConversation;

export type AgentConversationEntry<
  T extends AgentTurnDto = AgentTurnDto,
  I extends AgentItemDto = AgentItemDto,
  R extends AgentRequestDto = AgentRequestDto,
> =
  | {
      readonly kind: "turn";
      readonly key: string;
      readonly turn: T;
      readonly fromSteer?: AgentTurnSteerDto;
    }
  | { readonly kind: "steer"; readonly key: string; readonly steer: AgentTurnSteerDto }
  | { readonly kind: "item"; readonly key: string; readonly item: I }
  | { readonly kind: "request"; readonly key: string; readonly request: R };

export const EMPTY_CONVERSATION: AgentConversation<never, never, never> = {
  turns: [],
  items: [],
  requests: [],
};

const lastMatching = <T>(
  values: ReadonlyArray<T>,
  predicate: (value: T) => boolean,
): T | undefined => {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return value;
  }
  return undefined;
};

/** Apply cursor-delivered item updates without duplicating provider items. */
export const mergeAgentItems = <I extends AgentItemDto>(
  current: ReadonlyArray<I>,
  updates: ReadonlyArray<I>,
): ReadonlyArray<I> => {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of updates) {
    byId.set(item.id, item);
  }
  return [...byId.values()];
};

/** The item cursor to read on from: the highest `seq` already held, 0 for none. */
export const latestItemSeq = (items: ReadonlyArray<AgentItemDto>): number =>
  items.reduce((latest, item) => Math.max(latest, item.seq), 0);

/**
 * Render authored turns first, then each turn's ordered items and human requests. A steer sits
 * among its turn's items at `steerAt` (an ISO time, or `END_OF_TURN`), when it was sent unless the
 * client says otherwise.
 */
export const buildAgentConversation = <
  T extends AgentTurnDto,
  I extends AgentItemDto,
  R extends AgentRequestDto,
>(
  conversation: AgentConversation<T, I, R>,
  steerAt: (steer: AgentTurnSteerDto, turn: T) => string = (steer) => steer.createdAt,
): ReadonlyArray<AgentConversationEntry<T, I, R>> => {
  const entries: Array<AgentConversationEntry<T, I, R>> = [];
  const turns = sortedCopy(conversation.turns, (a, b) => a.ordinal - b.ordinal);
  const seenItems = new Set<string>();
  const seenRequests = new Set<string>();
  const carried = new Map(
    turns.flatMap((turn) => turn.steers ?? []).map((steer) => [steer.id, steer]),
  );

  for (const turn of turns) {
    const fromSteer = turn.fromSteer == null ? undefined : carried.get(turn.fromSteer);
    entries.push({
      kind: "turn",
      key: `turn:${turn.id}`,
      turn,
      ...(fromSteer === undefined ? {} : { fromSteer }),
    });
    const children = [
      ...(turn.steers ?? [])
        .filter((steer) => steer.delivery._tag !== "Queued")
        .map((steer) => ({
          kind: "steer" as const,
          at: steerAt(steer, turn),
          id: steer.id,
          steer,
        })),
      ...conversation.items
        .filter((item) => item.turnId === turn.id && item.kind !== "user-message")
        .map((item) => ({
          kind: "item" as const,
          at: item.createdAt,
          id: item.id,
          seq: item.seq,
          item,
        })),
      ...conversation.requests
        .filter((request) => request.turnId === turn.id)
        .map((request) => ({
          kind: "request" as const,
          at: request.createdAt,
          id: request.id,
          request,
        })),
    ];
    // Items written in one transaction share a time (history imported from a transcript):
    // their cursor keeps the order they were written in, where their ids are random.
    const orderedChildren = sortedCopy(
      children,
      (a, b) =>
        a.at.localeCompare(b.at) ||
        (a.kind === "item" && b.kind === "item" ? a.seq - b.seq : 0) ||
        a.id.localeCompare(b.id),
    );

    for (const child of orderedChildren) {
      if (child.kind === "item") {
        seenItems.add(child.item.id);
        entries.push({ kind: "item", key: `item:${child.item.id}`, item: child.item });
      } else if (child.kind === "steer") {
        entries.push({ kind: "steer", key: `steer:${child.steer.id}`, steer: child.steer });
      } else {
        seenRequests.add(child.request.id);
        entries.push({
          kind: "request",
          key: `request:${child.request.id}`,
          request: child.request,
        });
      }
    }
  }

  for (const item of conversation.items) {
    if (seenItems.has(item.id) || item.kind === "user-message") {
      continue;
    }
    entries.push({ kind: "item", key: `item:${item.id}`, item });
  }
  for (const request of conversation.requests) {
    if (seenRequests.has(request.id)) {
      continue;
    }
    entries.push({ kind: "request", key: `request:${request.id}`, request });
  }
  return entries;
};

/** A `steerAt` that places a steer after everything its turn holds so far: a time none reaches. */
export const END_OF_TURN = "9999-12-31T23:59:59.999Z";

/** Turn statuses that still occupy, or will occupy, the agent. */
export const isOpenTurn = (turn: AgentTurnDto): boolean =>
  turn.status === "queued" || turn.status === "running";

/** The newest turn still queued or running in ascending ordinal input: what Stop interrupts. */
export const openTurnOf = <T extends AgentTurnDto>(turns: ReadonlyArray<T>): T | undefined =>
  lastMatching(turns, isOpenTurn);

/** The first request still waiting on a person. */
export const pendingRequestOf = <R extends AgentRequestDto>(
  requests: ReadonlyArray<R>,
): R | undefined => requests.find((request) => request.status === "pending");

/** A background task (a workflow, a background agent or command) the agent reports running. */
const isRunningTask = (item: AgentItemDto): boolean =>
  item.kind === "task" && item.status === "in-progress";

/**
 * What a live conversation is doing: waiting on a person's answer, or working — on a turn, or on
 * a workflow or other background task that runs on after its turn ended. Null when none is
 * observed. Each client words it for who is looking.
 */
export const conversationActivity = (
  conversation: AgentConversation,
): "waiting" | "working" | null => {
  if (pendingRequestOf(conversation.requests) !== undefined) return "waiting";
  if (openTurnOf(conversation.turns) !== undefined) return "working";
  if (conversation.items.some(isRunningTask)) return "working";
  return null;
};
