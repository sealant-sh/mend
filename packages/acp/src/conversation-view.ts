import { buildAgentConversation } from "@mend/agent-conversation/feed";
import { applyItemDelta } from "@mend/api-contracts/conversation-events";
import type { AgentItem } from "@mend/domain/workbench";

import type { TurnFacts } from "./mend-api.ts";
import type { SessionUpdate } from "./protocol.ts";
import { itemView, type Sent, updatesFor, type ViewContext } from "./updates.ts";

/** The words an `item.delta` adds, as the stream names its item. */
export interface ItemDelta {
  readonly processId: string;
  readonly providerItemId: string;
  readonly offset: number;
  readonly delta: string;
}

/**
 * What one ACP client holds of a Mend conversation, and the updates that bring it level with what
 * Mend says now. `emit: false` records what the client already has without sending it: a
 * resumed session, whose history the tool keeps itself.
 *
 * Every update is keyed by Mend's item id, which stays one across the agent's restarts; a delta
 * finds its item by the harness's id within its process.
 */
export interface ConversationView {
  /** A turn this client sent: its words are already the tool's. */
  readonly ownTurn: (turnId: string) => void;
  /** Whether a turn's words are accounted for: sent, or the tool's own. */
  readonly knowsTurn: (turnId: string) => boolean;
  /** Turns not yet accounted for, as user messages in turn order. */
  readonly turns: (turns: ReadonlyArray<TurnFacts>, emit: boolean) => ReadonlyArray<SessionUpdate>;
  readonly item: (item: AgentItem, emit: boolean) => ReadonlyArray<SessionUpdate>;
  readonly delta: (delta: ItemDelta) => ReadonlyArray<SessionUpdate>;
  /** Everything Mend holds, in conversation order: by turn, then by when each item began. */
  readonly replay: (
    conversation: {
      readonly turns: ReadonlyArray<TurnFacts>;
      readonly items: ReadonlyArray<AgentItem>;
    },
    emit: boolean,
  ) => ReadonlyArray<SessionUpdate>;
  /** The tool call id of the item the harness calls `providerItemId`, when this view holds it. */
  readonly toolCallIdOf: (providerItemId: string) => string | null;
}

const iso = (date: Date): string => date.toISOString();

const providerKey = (processId: string, providerItemId: string): string =>
  `${processId}\u0000${providerItemId}`;

export const makeConversationView = (context: ViewContext): ConversationView => {
  const held = new Map<string, AgentItem>();
  const byProvider = new Map<string, string>();
  const sent = new Map<string, Sent>();
  const accounted = new Set<string>();

  const send = (item: AgentItem, emit: boolean): ReadonlyArray<SessionUpdate> => {
    const next = updatesFor(item.id, itemView(item, context), sent.get(item.id));
    if (next.sent !== undefined) sent.set(item.id, next.sent);
    return emit ? next.updates : [];
  };

  const item = (incoming: AgentItem, emit: boolean): ReadonlyArray<SessionUpdate> => {
    const current = held.get(incoming.id);
    // An older copy never replaces a newer one; a stored copy of an item still streaming keeps
    // the words deltas added after it was written.
    if (current !== undefined && incoming.seq < current.seq) return [];
    const kept =
      current !== undefined &&
      incoming.status === "in-progress" &&
      (current.text ?? "").length > (incoming.text ?? "").length &&
      (current.text ?? "").startsWith(incoming.text ?? "")
        ? { ...incoming, text: current.text }
        : incoming;
    held.set(kept.id, kept);
    byProvider.set(providerKey(kept.processId, kept.providerItemId), kept.id);
    return send(kept, emit);
  };

  const delta = (event: ItemDelta): ReadonlyArray<SessionUpdate> => {
    const id = byProvider.get(providerKey(event.processId, event.providerItemId));
    const current = id === undefined ? undefined : held.get(id);
    // Words for an item not stored yet: its first stored copy brings them.
    if (current === undefined) return [];
    const text = applyItemDelta(current.text, event);
    if (text === null || text === current.text) return [];
    const grown = { ...current, text };
    held.set(grown.id, grown);
    return send(grown, true);
  };

  const turns = (list: ReadonlyArray<TurnFacts>, emit: boolean): ReadonlyArray<SessionUpdate> =>
    list
      .filter((turn) => !accounted.has(turn.id))
      .toSorted((a, b) => a.ordinal - b.ordinal)
      .flatMap((turn): ReadonlyArray<SessionUpdate> => {
        accounted.add(turn.id);
        return emit && turn.origin === "request" && /\S/.test(turn.input)
          ? [
              {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: turn.input },
                messageId: turn.id,
              },
            ]
          : [];
      });

  const replay: ConversationView["replay"] = (conversation, emit) => {
    const entries = buildAgentConversation({
      turns: conversation.turns.map((turn) => ({
        ...turn,
        createdAt: iso(turn.createdAt),
        steers: [],
      })),
      items: conversation.items.map((entry) => ({
        ...entry,
        createdAt: iso(entry.createdAt),
        updatedAt: iso(entry.updatedAt),
      })),
      requests: [],
    });
    const turnsById = new Map(conversation.turns.map((turn) => [turn.id, turn]));
    const itemsById = new Map(conversation.items.map((entry) => [entry.id, entry]));
    return entries.flatMap((entry): ReadonlyArray<SessionUpdate> => {
      if (entry.kind === "turn") {
        const turn = turnsById.get(entry.turn.id);
        return turn === undefined ? [] : turns([turn], emit);
      }
      if (entry.kind === "item") {
        const found = itemsById.get(entry.item.id);
        return found === undefined ? [] : item(found, emit);
      }
      return [];
    });
  };

  const toolCallIdOf = (providerItemId: string): string | null => {
    for (const [key, id] of byProvider) if (key.endsWith(`\u0000${providerItemId}`)) return id;
    return null;
  };

  return {
    ownTurn: (turnId) => {
      accounted.add(turnId);
    },
    knowsTurn: (turnId) => accounted.has(turnId),
    turns,
    item,
    delta,
    replay,
    toolCallIdOf,
  };
};
