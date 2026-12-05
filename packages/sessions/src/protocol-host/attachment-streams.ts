import {
  AgentOutputGap,
  AgentProtocolError,
  ITEM_TEXT_LIMIT,
  type AgentRehydrateOptions,
} from "@mend/agent-protocol";
import type { AgentTransport } from "@mend/agent-protocol";
import { ConversationTurnsRepo } from "@mend/db";
import type { AgentEvent } from "@mend/domain/workbench";
import {
  forkSealantBackground,
  currentSealantRequestPriority,
  type SealantRequestPriority,
} from "@mend/sealant";
import { currentOrigin, inOwnTrace, traced, untraced } from "@mend/telemetry";
import { Cause, Clock, Deferred, Effect, Exit, Layer, Schedule, Scope, Stream } from "effect";
import * as Context from "effect/Context";
import * as Semaphore from "effect/Semaphore";

import type { ConversationLiveEvent } from "../engine/conversation-feed.ts";
import { ProtocolProcessError } from "../engine/refusals.ts";
import { SessionScopeRegistry } from "../engine/session-scope-registry.ts";
import { failureName } from "../protocol-steer.ts";
import { openResumableAttachment } from "../resumable-attachment.ts";
import type { ResumableAttachment } from "../resumable-attachment.ts";
import { failedForStorage } from "../storage-retry.ts";
import { ProtocolEventProjection } from "./event-projection.ts";
import { HostedProcesses } from "./registry.ts";
import {
  type AttachProtocolProcessInput,
  type ProviderEventPosition,
  type HostedProcess,
  STREAMED_ITEM_WRITE_DELAY,
  aborted,
  withItemTextCapped,
  adapterNameOf,
  protocolFailed,
  SETTLED,
  AGAIN,
  isSettled,
  PROJECTION_RETRY,
  providerTurnOf,
} from "./shared.ts";

/** Where one attachment stands: the adapter's start and the replay watcher read it as it moves. */
export interface AttachmentState {
  /** The process's entry once it is hosted; events wait in `pendingEvents` until then. */
  activeEntry: HostedProcess | null;
  /** The record the adapter is handling now. */
  currentOutputSequence: bigint;
  /** The last record the adapter handled to a line boundary: its state is whole there. */
  acknowledgedSequence: bigint | null;
  /** The next event's index within the record it came from. */
  currentEventIndex: number;
  /** When the adapter last asked for the next record; null while it handles one. */
  waitingSince: number | null;
  /** A rehydrate's replay is still running: none of what it brings back is news. */
  replaying: boolean;
  /** The sequence the next record should carry; a record past it means records went missing. */
  expectedSequence: bigint;
  /** The output skipped records: items begun before the gap keep their stored text. */
  skippedOutput: boolean;
  /** Buffered events were projected: later ones are projected as they come. */
  flushed: boolean;
}

/** A process's output and input, opened before its adapter starts: what the attach goes on with. */
export interface OpenedAttachment {
  readonly abort: AbortController;
  /** Ends the attachment's own scope: its pipe is held exactly as long as the process is hosted. */
  readonly release: Effect.Effect<void>;
  /** Provider turns of this process still running at the attach. */
  readonly activeTurns: Set<string>;
  readonly progressPriority: () => SealantRequestPriority;
  readonly attached: ResumableAttachment;
  /** Whether the first record came after a gap: the replay lost the output's start. */
  readonly startLost: Deferred.Deferred<boolean>;
  readonly transport: AgentTransport;
  /** Writes every waiting item snapshot, in order. */
  readonly flushItems: Effect.Effect<void>;
  /** What this process streams, to whoever watches the conversation; nothing during a replay. */
  readonly live: (event: ConversationLiveEvent) => Effect.Effect<void>;
  readonly onEvent: (event: AgentEvent) => Effect.Effect<void>;
  /** Events reported before the process was hosted, projected once it is. */
  readonly pendingEvents: Array<{
    readonly event: AgentEvent;
    readonly position: ProviderEventPosition;
  }>;
  /** One event's projection, saved again while storage is away and the process is hosted. */
  readonly projectDurably: (
    entry: HostedProcess,
    event: AgentEvent,
    position: ProviderEventPosition,
  ) => Effect.Effect<void>;
  readonly state: AttachmentState;
}

/** A protocol process's attachment to its pipe, opened before its adapter starts. */
export interface ProtocolAttachmentStreamsShape {
  /**
   * The attachment to the process's pipe, opened from its first record under its own scope: the
   * output read record by record, item snapshots written on their own schedule, events projected
   * durably, and what the process streams published to the conversation's feed.
   */
  readonly open: (
    input: AttachProtocolProcessInput,
    rehydrateInput: AgentRehydrateOptions | null,
  ) => Effect.Effect<OpenedAttachment, ProtocolProcessError>;
}

/** A protocol process's attachment to its pipe: its output read, its items and events written. */
export class ProtocolAttachmentStreams extends Context.Service<
  ProtocolAttachmentStreams,
  ProtocolAttachmentStreamsShape
>()("@mend/sessions/protocol-host/ProtocolAttachmentStreams") {
  static readonly make: Effect.Effect<
    ProtocolAttachmentStreamsShape,
    never,
    | ConversationTurnsRepo
    | SessionScopeRegistry
    | Scope.Scope
    | HostedProcesses
    | ProtocolEventProjection
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const sessionScopes = yield* SessionScopeRegistry;
    const scope = yield* Effect.scope;
    const { turnTraces, hosted, requestPriority } = yield* HostedProcesses;
    const { projectEvent } = yield* ProtocolEventProjection;

    const open = Effect.fnUntraced(function* (
      input: AttachProtocolProcessInput,
      rehydrateInput: AgentRehydrateOptions | null,
    ) {
      const abort = new AbortController();
      const activeTurns = new Set(
        (yield* conversationTurns.openTurns(input.process.sessionId))
          .filter((turn) => turn.processId === input.process.id && turn.status === "running")
          .flatMap((turn) => (turn.providerTurnId === null ? [] : [turn.providerTurnId])),
      );
      const initializationPriority =
        activeTurns.size > 0 ? "interactive" : yield* currentSealantRequestPriority;
      // Where the attachment stands, which the adapter's start and the replay watcher read too.
      const state: AttachmentState = {
        activeEntry: null,
        currentOutputSequence: 0n,
        acknowledgedSequence: null,
        currentEventIndex: 0,
        waitingSince: null,
        replaying: rehydrateInput !== null,
        expectedSequence: 0n,
        skippedOutput: false,
        flushed: false,
      };
      const progressPriority = (): SealantRequestPriority =>
        abort.signal.aborted
          ? "normal"
          : state.activeEntry === null
            ? initializationPriority
            : requestPriority(input.process.id);
      // The process's own scope: the attachment to its pipe lives exactly as long as it is hosted,
      // and ends when it is detached, stopped or ends (`release`).
      const processScope = yield* Scope.fork(scope, "sequential");
      const release = Scope.close(processScope, Exit.void);
      // Always replay from 0: delta text accumulates in the adapter's in-memory items, so a
      // partial replay would rebuild an item from its tail alone. Replaying everything is
      // idempotent — upsertItem skips positions at or below what a row already carries — and
      // rebuilds the accumulation state exactly. One socket carries stdin and stdout both ways;
      // a cut reopens it from the next sequence, so each output record arrives once, in order,
      // and an attachment that fails (a reader behind a long replay, sealant away for longer
      // than the SDK reconnects) is opened again from the next record (`resumable-attachment`).
      // Each is opened under a span of its own, a trace linked to the launch, so it never keeps
      // the launch's trace open: sealant serves the attachment under the span current when it
      // opens (SLNT-1393).
      const origin = yield* currentOrigin;
      const attached = yield* openResumableAttachment({
        scope: processScope,
        open: (fromSequence) =>
          input.pipe.attach(fromSequence).pipe(
            inOwnTrace("mend.session.open_output", {
              origin,
              attributes: { "mend.session_id": input.process.sessionId },
            }),
            traced,
          ),
        status: input.pipe.status,
        stopped: () => abort.signal.aborted || state.activeEntry?.stopping === true,
        about: { processId: input.process.id, sessionId: input.process.sessionId },
      }).pipe(
        Effect.onError(() => release),
        Effect.mapError((cause) => protocolFailed("attach", cause)),
      );
      // The last record the adapter handled to a line boundary: its state is whole there.
      // When the adapter last finished handling a record and asked for the next one; null while
      // it handles one. A rehydrate's replay is over once the adapter has waited long enough.
      state.waitingSince = yield* Clock.currentTimeMillis;
      const handled = Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => {
          state.waitingSince = now;
        }),
      );
      // A rehydrate's replay is still running: none of what it brings back is news.
      // The sequence the next record should carry. A record past it means the journal no longer
      // held the records between (a cold prefix it dropped): the adapter rebuilds an item that
      // began before the gap from its tail alone, which must not replace the fuller text stored.
      // Whether the first record came after a gap: the replay lost the output's start.
      const startLost = yield* Deferred.make<boolean>();
      const output = attached.output.pipe(
        // One record per stream element, so the position mutation stays aligned with the
        // element being handled.
        Stream.rechunk(1),
        Stream.mapEffect((chunk) =>
          Effect.gen(function* () {
            const gap = chunk.skippedFrom !== undefined || chunk.sequence > state.expectedSequence;
            yield* Deferred.succeed(startLost, gap);
            if (gap && !state.skippedOutput) {
              state.skippedOutput = true;
              yield* Effect.logWarning(
                "protocol host: the agent's output skipped records; items begun before the gap keep their stored text",
              ).pipe(
                Effect.annotateLogs({
                  processId: input.process.id,
                  expectedSequence: String(state.expectedSequence),
                  firstSequence: String(chunk.sequence),
                }),
              );
            }
            state.waitingSince = null;
            state.currentOutputSequence = chunk.sequence;
            if (chunk.sequence >= state.expectedSequence)
              state.expectedSequence = chunk.sequence + 1n;
            state.currentEventIndex = 0;
            // The adapter is told where records went missing, so it never joins the half line
            // before the gap to the half line after it.
            return gap ? [AgentOutputGap, chunk.data] : [chunk.data];
          }),
        ),
        // The empty tail after each record runs when the adapter asks for the next one, so only
        // once it has handled this one: a record still being handled never reads as quiet.
        Stream.flatMap((parts) =>
          Stream.fromIterable(parts).pipe(Stream.concat(Stream.fromEffectDrain(handled))),
        ),
        // A detached process stops reading at once, whatever the socket is doing.
        Stream.interruptWhen(aborted(abort.signal)),
      );
      const transportError = (operation: string, cause: { readonly message: string }) =>
        new AgentProtocolError({
          adapter: adapterNameOf(input.process.harness),
          operation,
          message: cause.message,
          cause,
        });
      // Stop must prevent a write still waiting for the socket to reopen.
      const stopped = () =>
        abort.signal.aborted || state.activeEntry?.stopping === true
          ? Effect.fail(
              new AgentProtocolError({
                adapter: adapterNameOf(input.process.harness),
                operation: "transport.send",
                message: "The agent process stopped before input could be written.",
                cause: null,
              }),
            )
          : Effect.void;
      const transport = {
        send: (bytes: Uint8Array) =>
          Effect.suspend(stopped).pipe(
            Effect.andThen(attached.write(bytes)),
            Effect.mapError((cause) =>
              cause instanceof AgentProtocolError ? cause : transportError("transport.send", cause),
            ),
          ),
        output: output.pipe(Stream.mapError((cause) => transportError("transport.output", cause))),
        // Items are written on their own schedule (`queueItem`), during a rehydrate's replay too:
        // what is waiting is written before each lifecycle event and once the replay is over,
        // before the turn gate opens. A write of every record's items as it was handled took one
        // locked transaction per record, tens of seconds for a long session's restart.
        acknowledgeOutput: () =>
          Effect.sync(() => {
            state.acknowledgedSequence = state.currentOutputSequence;
          }),
        close: () => Effect.sync(() => abort.abort()).pipe(Effect.andThen(release)),
      };
      const pendingEvents: Array<{
        readonly event: AgentEvent;
        readonly position: ProviderEventPosition;
      }> = [];
      // What this process streams reaches whoever watches the conversation, for as long as it
      // runs: the feed is held open until the process is aborted (a stop, a detach, its end).
      const conversation = yield* sessionScopes.holdConversation(
        input.process.sessionId,
        `conversation/${input.process.id}`,
        aborted(abort.signal),
      );
      // A rehydrate replays the process's whole output to rebuild its state: none of it is news.
      const live = (event: ConversationLiveEvent): Effect.Effect<void> =>
        state.replaying ? Effect.void : conversation.publish(event);
      // Each item's text length as its adapter last reported it: where its next delta goes.
      const textLengths = new Map<string, number>();
      // Items whose latest snapshot only added a delta's text: their write may wait.
      const grown = new Set<string>();
      // Streaming items this process has queued a snapshot of: the first snapshot writes at once.
      const queued = new Set<string>();

      // Whole-item snapshots supersede earlier pending snapshots of the same item. Keep decoding
      // while one store write is out, so a long reply cannot queue hundreds of obsolete writes
      // ahead of a steer. A snapshot that only grew a streaming item's text waits
      // `STREAMED_ITEM_WRITE_DELAY` for the snapshots after it (`urgent: false`); any other starts
      // a write now, which takes every snapshot waiting with it, in the order they came.
      const itemPermit = yield* Semaphore.make(1);
      interface PendingItem {
        readonly event: Extract<AgentEvent, { readonly _tag: "item.updated" }>;
        readonly position: ProviderEventPosition;
        readonly urgent: boolean;
      }
      const pendingItems = new Map<string, PendingItem>();
      const urgentPending = () => {
        for (const pending of pendingItems.values()) if (pending.urgent) return true;
        return false;
      };
      let writingItems = false;
      let delayedWrite = false;
      /**
       * One item's write, again a second apart until it lands or its process is gone: a write
       * that fails while storage is away (a restart, a failover, a statement timeout) lands once
       * it is back, and the items after it follow. A failed write used to be kept and replayed to
       * every later one, so one blip left the turn reading "running" with nothing new until Stop.
       */
      const saveItem = (entry: HostedProcess, pending: PendingItem): Effect.Effect<void> => {
        const about = {
          processId: entry.process.id,
          providerItemId: pending.event.item.providerItemId,
        };
        const stillHosted = () => hosted.get(entry.process.id) === entry && !entry.stopping;
        return projectEvent(entry, pending.event, pending.position).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            failedForStorage(cause)
              ? Effect.logError("protocol host: a streamed item was not saved · retrying").pipe(
                  Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) }),
                )
              : Effect.void,
          ),
          Effect.retry({
            schedule: Schedule.spaced("1 second"),
            while: (cause) => failedForStorage(cause) && stillHosted(),
          }),
          Effect.catch((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : failedForStorage(cause)
                ? // Stopped or handed over meanwhile: whoever detached the process settles its turns.
                  Effect.logWarning(
                    "protocol host: a streamed item was not saved before its process ended",
                  ).pipe(Effect.annotateLogs(about))
                : // A failure storage did not cause fails this snapshot every time. It is dropped,
                  // so the items behind it still land, and a later snapshot of the item may.
                  Effect.logError(
                    "protocol host: a streamed item was dropped: saving it failed, not for storage",
                  ).pipe(Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) })),
          ),
        );
      };
      /**
       * Writes waiting snapshots in order: all of them, or (`all: false`, a writer an urgent
       * snapshot started) until only snapshots that may wait are left, which the delayed write
       * takes.
       */
      const drainItems = (all: boolean): Effect.Effect<void> =>
        Effect.gen(function* () {
          const next = pendingItems.values().next().value;
          if (next === undefined || state.activeEntry === null || (!all && !urgentPending())) {
            // Clear this before releasing the permit. An enqueue after this check starts
            // another writer rather than leaving its snapshot without a wake.
            writingItems = false;
            if (next !== undefined && state.activeEntry !== null) yield* delayWrite;
            return SETTLED;
          }
          pendingItems.delete(next.event.item.providerItemId);
          yield* saveItem(state.activeEntry, next);
          return AGAIN;
        }).pipe(Effect.repeat({ until: isSettled }), Effect.asVoid);
      const flushItems = itemPermit.withPermits(1)(drainItems(true));
      /** One write of everything waiting, `STREAMED_ITEM_WRITE_DELAY` from now, unless one is due. */
      const delayWrite: Effect.Effect<void> = Effect.suspend(() => {
        if (delayedWrite) return Effect.void;
        delayedWrite = true;
        return Effect.sleep(STREAMED_ITEM_WRITE_DELAY).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delayedWrite = false;
            }),
          ),
          Effect.andThen(flushItems),
          forkSealantBackground(scope),
          Effect.asVoid,
        );
      });
      const queueItem = (
        event: Extract<AgentEvent, { readonly _tag: "item.updated" }>,
        position: ProviderEventPosition,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const id = event.item.providerItemId;
          const streaming = event.item.status === "in-progress";
          const urgent = !streaming || !queued.has(id) || !grown.has(id);
          grown.delete(id);
          // Forgotten once it ends: a later snapshot of it (a task reporting on) writes at once.
          if (streaming) queued.add(id);
          else queued.delete(id);
          pendingItems.set(id, { event, position, urgent });
          if (!urgent) return yield* delayWrite;
          if (writingItems) return;
          writingItems = true;
          yield* itemPermit
            .withPermits(1)(drainItems(false))
            .pipe(
              // A writer cut short leaves its snapshots queued: the next item starts another.
              Effect.onError(() =>
                Effect.sync(() => {
                  writingItems = false;
                }),
              ),
              forkSealantBackground(scope),
            );
        });
      /**
       * Where the adapter's next delta of this item goes, from the text it reported, and so what
       * a watcher applies it to (`applyItemDelta`).
       */
      const trackText = (event: AgentEvent): void => {
        if (event._tag === "item.updated") {
          const id = event.item.providerItemId;
          if (event.item.status === "in-progress")
            textLengths.set(id, event.item.text?.length ?? 0);
          else textLengths.delete(id);
        }
      };
      const delta = (
        event: Extract<AgentEvent, { readonly _tag: "content.delta" }>,
      ): Effect.Effect<void> => {
        const offset = textLengths.get(event.providerItemId) ?? 0;
        textLengths.set(event.providerItemId, offset + event.delta.length);
        grown.add(event.providerItemId);
        // Past the limit the adapter keeps the item's start and its latest end, not every
        // character: a delta would land on text a watcher does not hold. The item's next write
        // brings the text as kept.
        if (offset + event.delta.length > ITEM_TEXT_LIMIT) return Effect.void;
        return live({
          type: "item.delta",
          processId: input.process.id,
          providerTurnId: event.providerTurnId,
          providerItemId: event.providerItemId,
          offset,
          delta: event.delta,
        });
      };
      /**
       * One event's projection, saved again with backoff (`PROJECTION_RETRY`) while it fails only
       * because storage is away and the process is still hosted. A blip as a turn ended used to
       * kill the output reader, and with it the process and its turn. Once the retries run out it
       * fails as before: the reader ends and only this process ends, its turns settled by the
       * runtime.error path, logged with the event that could not be saved.
       */
      const projectDurably = (
        entry: HostedProcess,
        event: AgentEvent,
        position: ProviderEventPosition,
      ): Effect.Effect<void> => {
        const providerTurnId = providerTurnOf(event);
        const about = {
          processId: entry.process.id,
          event: event._tag,
          ...(providerTurnId === null ? {} : { providerTurnId }),
        };
        const stillHosted = () => hosted.get(entry.process.id) === entry;
        return projectEvent(entry, event, position).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            failedForStorage(cause) && stillHosted()
              ? Effect.logWarning("protocol host: an agent event was not saved · retrying").pipe(
                  Effect.annotateLogs({ ...about, failure: failureName(cause) }),
                )
              : Effect.void,
          ),
          Effect.retry({
            schedule: PROJECTION_RETRY,
            while: (cause) => failedForStorage(cause) && stillHosted(),
          }),
          Effect.catch((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            // Stopped or handed over meanwhile: whoever detached the process settles its turns.
            if (failedForStorage(cause) && !stillHosted())
              return Effect.logWarning(
                "protocol host: an agent event was not saved before its process ended",
              ).pipe(Effect.annotateLogs(about));
            return Effect.logError(
              failedForStorage(cause)
                ? "protocol host: an agent event was not saved after its retries; its process ends"
                : "protocol host: an agent event could not be saved, not for storage; its process ends",
            ).pipe(
              Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) }),
              Effect.andThen(Effect.failCause(cause)),
            );
          }),
          Effect.orDie,
        );
      };
      // Each event is projected untraced: an agent reports many per turn, and a span each would
      // be one per token. The turn's own stages are spans of its trace (turn-trace.ts).
      const onEvent = (event: AgentEvent): Effect.Effect<void> =>
        projectUntraced(event).pipe(untraced);
      const projectUntraced = (reported: AgentEvent): Effect.Effect<void> => {
        // Whatever an adapter reports, no item is stored or sent whole past the limit.
        const event = withItemTextCapped(reported);
        const position = {
          outputSequence: state.currentOutputSequence,
          eventIndex: state.currentEventIndex,
          afterSkippedOutput: state.skippedOutput,
        } satisfies ProviderEventPosition;
        state.currentEventIndex += 1;
        // Deltas are never stored: the whole-item update beside each one is. They go to whoever
        // watches at once, attached yet or not.
        if (event._tag === "content.delta") return delta(event);
        trackText(event);
        // Buffer until the flush below drains the queue: an event landing between
        // `activeEntry = entry` and the drain must not jump ahead of buffered ones.
        if (state.activeEntry === null || !state.flushed) {
          return Effect.sync(() => pendingEvents.push({ event, position })).pipe(Effect.asVoid);
        }
        if (event._tag === "item.updated")
          return turnTraces
            .output(event.item.providerTurnId)
            .pipe(Effect.andThen(queueItem(event, position)));
        const entry = state.activeEntry;
        // Requests, completions and other lifecycle events cannot overtake their items.
        return itemPermit.withPermits(1)(
          drainItems(true).pipe(Effect.andThen(projectDurably(entry, event, position))),
        );
      };
      // Only Claude replays its controls; Codex acknowledges a steer on the wire.
      return {
        abort,
        activeTurns,
        state,
        progressPriority,
        release,
        attached,
        startLost,
        transport,
        pendingEvents,
        live,
        flushItems,
        projectDurably,
        onEvent,
      } satisfies OpenedAttachment;
    });

    return ProtocolAttachmentStreams.of({ open });
  });

  static readonly layerNoDeps: Layer.Layer<
    ProtocolAttachmentStreams,
    never,
    ConversationTurnsRepo | SessionScopeRegistry | HostedProcesses | ProtocolEventProjection
  > = Layer.effect(this, this.make);
}
