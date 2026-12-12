import { randomBytes } from "node:crypto";

import {
  newerItemCopy,
  type ConversationEvent,
  applyItemDelta,
} from "@mend/api-contracts/conversation-events";
import type { AgentItem } from "@mend/domain/workbench";
import type { OrchestrationV2AppThread } from "@mend/t3-contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Result from "effect/Result";

import type { MessageImage } from "../images.ts";
import { autoSettledAt, activityAtOf } from "../lifecycle.ts";
import type { MendHarnessCatalog } from "../mend-client.ts";
import type { MendTurn } from "../mend-workbench.ts";
import type {
  MendLocalWorktree,
  MendProject,
  MendSession,
  MendSessionAnnotation,
  MendRequest,
  MendConversationWait,
  MendItem,
  MendCheckpoint,
  MendProcess,
} from "../mend-workbench.ts";
import type { NextChoice } from "../model-options.ts";
import type { ReplayLog } from "../replay.ts";
import {
  type ThreadSource,
  settlementCandidateOf,
  type SettlementCandidate,
  isProjectable,
  byOrdinal,
  type TurnCheckpoint,
} from "../shell.ts";
import type { LaunchedThread, StoredImage, ThreadLaunchOptions } from "../state.ts";
import * as Steering from "../steering.ts";
import { turnSlicesOf } from "../turn-checkpoints.ts";
import type { ThreadChange } from "./api.ts";
import type { HubReadError } from "./errors.ts";
import { ENVELOPE_BYTES } from "./limits.ts";

export interface ProjectEntry {
  readonly localWorktree?: MendLocalWorktree | null;
  readonly project: MendProject;
  readonly sessions: ReadonlyArray<MendSession>;
  readonly annotations: ReadonlyMap<string, MendSessionAnnotation>;
}

export interface Conversation {
  /** Which read of Mend this is, counting up: an older read never replaces a newer one. */
  readonly readGeneration: number;
  readonly turns: ReadonlyArray<MendTurn>;
  readonly requests: ReadonlyArray<MendRequest>;
  /** What holds the next sender's turn (docs/adr/0016, decision 6); null when nothing waits. */
  readonly wait: MendConversationWait | null;
}

export const isOpenTurn = (turn: MendTurn): boolean =>
  turn.status === "queued" || turn.status === "running";

/** A session Stop reaches every turn of its process, including one not observed terminal yet. */
export const cancelOpenTurn = (turn: MendTurn, endedAt: string): MendTurn =>
  isOpenTurn(turn) ? { ...turn, status: "cancelled", error: null, endedAt } : turn;

export const keepObservedReceipts = (
  previous: Conversation | undefined,
  read: Conversation,
): Conversation => ({
  ...read,
  turns: read.turns.map((turn) => {
    const old = previous?.turns.find((candidate) => candidate.id === turn.id);
    const receipts = new Map((old?.steers ?? []).map((receipt) => [receipt.id, receipt]));
    for (const receipt of turn.steers ?? []) {
      const known = receipts.get(receipt.id);
      if (known === undefined || Steering.isLaterReceipt(known, receipt))
        receipts.set(receipt.id, receipt);
    }
    // A delayed read of an open turn cannot undo a cancellation already observed from Mend's
    // session Stop. Keep it across the relaunch too: that starts a different turn, not this id.
    return {
      ...(old?.status === "cancelled" && isOpenTurn(turn) ? old : turn),
      steers: Array.from(receipts.values()),
    };
  }),
});

export interface Printed<A> {
  readonly value: A;
  /** The entity as t3code reads it, encoded: what changed, and proof that it encodes. */
  readonly print: string;
}

/** A thread someone is watching: its items, kept current, and what was last sent of it. */
export interface Watch {
  count: number;
  /** Unique to the most recent departure, so a stale timer cannot end another watch. */
  idle: number;
  readonly items: Map<string, MendItem>;
  /** The highest item change-feed cursor read so far. */
  cursor: number;
  /** Replay size of the last full projection, used to budget idle watches. */
  bytes: number;
  /** Entity key → digest of its last send, null until the first subscriber's snapshot. */
  prints: Map<string, string> | null;
  /** The thread as last sent, for the `thread.deleted` event if it goes. */
  thread: OrchestrationV2AppThread | null;
  /** What was published for it since its baseline, for a client resuming after a sequence. */
  log: ReplayLog<ThreadChange> | null;
  /** The worktree's checkpoint chain as last read; null until it is (`turn-checkpoints.ts`). */
  chain: ReadonlyArray<MendCheckpoint> | null;
  /** How many of its turns had ended when the chain was last read: a new end reads it again. */
  endedTurns: number;
  /** When the chain was last read (epoch ms): a turn still waiting for its checkpoint reads again. */
  chainReadAt: number;
  /** How many times the chain was read again for a turn's missing checkpoint since a turn ended. */
  chainRetries: number;
  /** A read again is already set for when the last one is `CHAIN_REREAD_MS` old. */
  chainRecheck: boolean;
  /** Its session's conversation stream, followed while the session is live; null otherwise. */
  following: Fiber.Fiber<void> | null;
}

/**
 * A quiet thread's items still in progress, as last read from Mend: a background agent can outlast
 * its turn by days, so the settlement sweep reads them before it settles a thread on its own.
 */
export interface QuietWork {
  /** The highest item change-feed cursor read so far. */
  cursor: number;
  readonly open: Map<string, MendItem>;
  /** When the last read began (epoch ms): one from before the thread's latest turn is stale. */
  readAt: number;
}

/** The thread's shell, when the sweep would settle it but for the work its items hold. */
export const settleableShellOf = (source: ThreadSource, nowMs: number) => {
  const { lifecycle } = source;
  // Passed over before its shell is built: most threads are settled, and this runs on every read.
  if (
    source.archivedAt !== null ||
    lifecycle.settledOverride !== null ||
    lifecycle.pinnedAt !== null ||
    lifecycle.autoSettleDisabledAt !== null
  ) {
    return null;
  }
  const shell = settlementCandidateOf(source);
  return autoSettledAt(shell, nowMs) === null ? null : shell;
};

export const isCurrent = (work: QuietWork, shell: SettlementCandidate) =>
  work.readAt > (activityAtOf(shell) ?? Number.NEGATIVE_INFINITY);

export const EMPTY_CONVERSATION: Conversation = {
  readGeneration: 0,
  turns: [],
  requests: [],
  wait: null,
};

export const NO_IDS: ReadonlyMap<string, string> = new Map();

export const projectableSessionIds = (
  entry: ProjectEntry,
  launched: ReadonlyMap<string, LaunchedThread>,
): ReadonlyArray<string> =>
  entry.sessions
    .filter((session) =>
      isProjectable(
        session,
        entry.annotations.get(session.id)?.currentAgent ?? null,
        launched.has(session.id),
      ),
    )
    .map((session) => session.id);

export const entryOf = (detail: {
  readonly localWorktree?: MendLocalWorktree | null;
  readonly project: MendProject;
  readonly sessions: ReadonlyArray<MendSession>;
  readonly annotations: ReadonlyArray<MendSessionAnnotation>;
}): ProjectEntry => ({
  localWorktree: detail.localWorktree ?? null,
  project: detail.project,
  sessions: detail.sessions,
  annotations: new Map(detail.annotations.map((annotation) => [annotation.sessionId, annotation])),
});

export const mergeItems = (watch: Watch, read: ReadonlyArray<MendItem>) => {
  for (const item of read) {
    takeStreamedItem(watch, item);
    watch.cursor = Math.max(watch.cursor, item.seq);
  }
};

/**
 * One item into the watch: its newer copy, keeping the words a conversation stream added past a
 * stored copy. The cursor is the reads' alone: an item the stream carried says nothing of items
 * stored meanwhile that no stream carries (a page, a proof).
 */
export const takeStreamedItem = (watch: Watch, item: MendItem) => {
  const known = watch.items.get(item.id);
  watch.items.set(item.id, known === undefined ? item : newerItemCopy(known, item));
};

/** One `item.delta` into the item it names; whether its text changed. */
export const takeStreamedDelta = (
  watch: Watch,
  delta: Extract<ConversationEvent, { readonly type: "item.delta" }>,
): boolean => {
  for (const item of watch.items.values()) {
    if (item.processId !== delta.processId || item.providerItemId !== delta.providerItemId)
      continue;
    const text = applyItemDelta(item.text, delta);
    if (text === null || text === item.text) return false;
    watch.items.set(item.id, { ...item, text });
    return true;
  }
  return false;
};

/** An item as Mend's conversation stream carries it, as the gateway reads one. */
export const mendItemOf = (item: AgentItem): MendItem => ({
  id: item.id,
  processId: item.processId,
  providerItemId: item.providerItemId,
  turnId: item.turnId,
  seq: item.seq,
  kind: item.kind,
  status: item.status,
  title: item.title,
  text: item.text,
  data: item.data,
  createdAt: item.createdAt.toISOString(),
  updatedAt: item.updatedAt.toISOString(),
});

/** The mode an agent started with; a launch that named none ran `bypass`. */
export const modeOf = (agent: MendProcess): "bypass" | "ask" =>
  agent.protocolOptions?.permissionMode === "ask" ? "ask" : "bypass";

export const isLive = (agent: MendProcess): boolean =>
  agent.exitedAt === null && agent.status === "running";

/**
 * Mend's model catalog as one command read it: its typed refusal is an answer (nothing changes),
 * a defect fails the command; null when the command needed none.
 */
export type CatalogRead = Result.Result<ReadonlyArray<MendHarnessCatalog>, HubReadError> | null;

export const keptValueOf = (choice: NextChoice): string | null | undefined =>
  choice._tag === "Unchanged" ? undefined : choice._tag === "Chosen" ? choice.value : null;

export const remember = (
  chosen: Map<string, string>,
  sessionId: string,
  value: string | null | undefined,
) => {
  if (value === null) chosen.delete(sessionId);
  else if (value !== undefined) chosen.set(sessionId, value);
};

export const messageImageOf = (image: StoredImage): MessageImage => ({
  id: image.id,
  name: image.name,
  mimeType: image.mimeType,
  sizeBytes: image.sizeBytes,
});

/** Whether the last ended turn has no checkpoint in `chain` yet. */
export const awaitsCheckpoint = (
  sessionId: string,
  turns: ReadonlyArray<MendTurn>,
  chain: ReadonlyArray<MendCheckpoint>,
): boolean => {
  const last = turns
    .filter((turn) => turn.endedAt !== null)
    .toSorted(byOrdinal)
    .at(-1);
  return last !== undefined && !turnSlicesOf(sessionId, turns, chain).has(last.id);
};

/**
 * A replayed change's size as it goes out: its print's UTF-8 bytes and its envelope (review
 * 595-R2-N1), never the print's length in UTF-16 units, which counts a CJK character as one.
 */
export const replayBytes = (print: string): number =>
  Buffer.byteLength(print, "utf8") + ENVELOPE_BYTES;

export const noSteersRead = () => Effect.void;

export const nativeLaunchOptions = (options: ThreadLaunchOptions) => ({
  ...(options.model === undefined ? {} : { model: options.model }),
  ...(options.effort === undefined ? {} : { effort: options.effort }),
  ...(options.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
});

export const ANSWERED = { kind: "answered" } as const;

const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Six random characters of `[a-z0-9]`: what makes a new worktree's name its own. */
export const worktreeSuffix = (): string =>
  Array.from(randomBytes(6), (byte) => SUFFIX_ALPHABET[byte % SUFFIX_ALPHABET.length]).join("");

export const NO_TURN_CHECKPOINTS: ReadonlyMap<string, TurnCheckpoint> = new Map();

/** What t3code's server appends to output it cut (`OUTPUT_TRUNCATED_MARKER`). */
export const TRUNCATED_MARKER = "\n\n[truncated]";

/** The queue's clock (`queue.ts`): monotonic milliseconds, never wall time. */
export const queueNow = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000);
