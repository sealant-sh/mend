import type { OrganizationSettingsRepo } from "@mend/db";
import { SessionsRepo, SessionProcessesRepo, ServiceForwardsRepo, SetupRunsRepo } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  type CaptureReading,
  holdsWorkspace,
  isWakeShell,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { DeploymentConfig } from "@mend/store";
import { Effect, Duration, Deferred, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DrainWord, keptDrainReading, type DrainOutcome } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What DrainRegistry offers the rest of the engine. */
export interface DrainRegistryShape {
  readonly nextAsk: () => number;
  readonly stopUnderWayOn: (workspaceId: SealantWorkspaceId, ending: boolean) => boolean;
  readonly drains: Map<SealantWorkspaceId, Deferred.Deferred<DrainOutcome>>;
  readonly savedWhileDiscarding: Set<SealantWorkspaceId>;
  readonly workspaceHolds: Map<SealantWorkspaceId, number>;
  readonly adjustHold: (workspaceId: SealantWorkspaceId, by: 1 | -1) => void;
  readonly enterJoin: (workspaceId: SealantWorkspaceId) => Effect.Effect<void>;
  readonly leaveJoin: (workspaceId: SealantWorkspaceId) => Effect.Effect<void>;
  readonly lastReadings: Map<SealantWorkspaceId, CaptureReading>;
  readonly drainSaved: Map<
    SealantWorkspaceId,
    { readonly word: DrainWord; readonly captureN: number | null; readonly at: Date }
  >;
  readonly lastReadingAsks: Map<SealantWorkspaceId, { readonly ask: number; readonly at: Date }>;
  readonly terminating: Map<SealantWorkspaceId, number>;
  readonly discards: Set<SealantWorkspaceId>;
  readonly discardSealed: Map<SessionId, number>;
  readonly keptDrains: Map<
    SessionId,
    {
      readonly state: string;
      readonly reading: string;
      readonly waitMs: number;
      readonly nextAtMs: number;
    }
  >;
  readonly keptDrainState: (session: Session) => Effect.Effect<string>;
  readonly noteKeptDrain: (sessionId: SessionId) => Effect.Effect<void>;
  readonly workspaceInUse: (workspaceId: SealantWorkspaceId) => Effect.Effect<number>;
}

/**
 * The drains of this process and what each read: one drain per workspace, discards, joins and
 * holds, the asks in order, and drains that kept their workspace.
 */
export class DrainRegistry extends Context.Service<DrainRegistry, DrainRegistryShape>()(
  "@mend/sessions/engine/capture/DrainRegistry",
) {
  static readonly make: Effect.Effect<
    DrainRegistryShape,
    never,
    | SessionPrincipals
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const setupRuns = yield* SetupRunsRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const { capture } = yield* SessionPrincipals;

    /**
     * The asks of this process in order: a drain's FINAL and a checkpoint's look at a Stop each
     * take the next one. A sequence, not a clock: a wall clock set back, or two asks in one
     * millisecond, never orders an earlier answer after a later request (review of mend#649).
     */
    let asks = 0;

    const nextAsk = () => {
      asks += 1;
      return asks;
    };

    /**
     * A Stop is under way on the executor in `workspaceId`: Mend is stopping it, or a drain runs
     * on it and has sent it the final flush (`ending`). Nothing more is asked of it.
     */
    const stopUnderWayOn = (workspaceId: SealantWorkspaceId, ending: boolean) =>
      terminating.has(workspaceId) || (ending && drains.has(workspaceId));

    /** One drain per workspace in this process; a second ask waits on the first. */
    const drains = new Map<SealantWorkspaceId, Deferred.Deferred<DrainOutcome>>();

    /**
     * Workspaces a drain saved and stopped while a discard of them was under way (`discards`):
     * the discard then ended nothing unsaved.
     */
    const savedWhileDiscarding = new Set<SealantWorkspaceId>();

    /**
     * Joins under way into each executor, from just before the join's last look at its holder
     * until its process row exists, and recipe starts from their `[setup]` until their plan
     * ends (`runPlanSetup`): they count as in use (`workspaceInUse`), so a drain that
     * begins meanwhile yields to them instead of flushing the executor shut under them. Each
     * side writes first and reads second (the drain its durable intent, the join this count),
     * so one always sees the other (RC 0.36.0-next.761: a `mend run` that joined while the
     * previous run's slow harvest still ran was refused by the final flush that followed it).
     */
    const workspaceHolds = new Map<SealantWorkspaceId, number>();

    const adjustHold = (workspaceId: SealantWorkspaceId, by: 1 | -1) => {
      const held = (workspaceHolds.get(workspaceId) ?? 0) + by;
      if (held > 0) workspaceHolds.set(workspaceId, held);
      else workspaceHolds.delete(workspaceId);
    };

    const enterJoin = (workspaceId: SealantWorkspaceId) =>
      Effect.sync(() => adjustHold(workspaceId, 1));

    const leaveJoin = (workspaceId: SealantWorkspaceId) =>
      Effect.sync(() => adjustHold(workspaceId, -1));

    /** The last reading each running drain took of its executor (`runDeferred`). */
    const lastReadings = new Map<SealantWorkspaceId, CaptureReading>();

    /**
     * Each running drain's word once it read its executor saved (`saved · terminating`): the
     * executor's final flush, which admits nothing after it. A checkpoint asked meanwhile reads
     * it instead of asking the executor again (`drainWordFor`).
     */
    const drainSaved = new Map<
      SealantWorkspaceId,
      { readonly word: DrainWord; readonly captureN: number | null; readonly at: Date }
    >();

    /**
     * Where the drain's last reading (`lastReadings`) stands among the asks of this process
     * (`nextAsk`), and when Mend received it: a checkpoint takes it only when the drain asked
     * for it after the checkpoint was asked (`drainWordFor`). Zero for an earlier FINAL the drain
     * reused, asked before it began.
     */
    const lastReadingAsks = new Map<
      SealantWorkspaceId,
      { readonly ask: number; readonly at: Date }
    >();

    /**
     * Executors whose stop Mend is sending (`terminateWorkspace`): their evidence permit is held
     * for as long as the platform takes to answer, so nothing is asked of them.
     */
    const terminating = new Map<SealantWorkspaceId, number>();

    /** Workspaces whose owner asked to discard what is unsaved: a running drain yields. */
    const discards = new Set<SealantWorkspaceId>();

    /**
     * Sessions a discard has stopped itself, counted per discard under way: a Stop arriving now
     * is answered and starts nothing, and one discard's end never unseals another's.
     */
    const discardSealed = new Map<SessionId, number>();

    /**
     * Drains that kept their workspace, as the reaper last left them: what was observed then
     * (`keptDrainState`), what the last round read (`reading`), how long it waits, and when it
     * looks again. A kept drain is retried with a doubling wait while nothing changes: every
     * round is a final flush, and a final flush registers captures.
     */
    const keptDrains = new Map<
      SessionId,
      {
        readonly state: string;
        readonly reading: string;
        readonly waitMs: number;
        readonly nextAtMs: number;
      }
    >();

    /** Everything whose change between rounds is worth a look at once: that, and the head. */
    const keptDrainState = Effect.fnUntraced(function* (session: Session) {
      const chain = capture === null ? null : yield* capture.chains.headOf(sessionRootOf(session));
      return JSON.stringify([
        keptDrainReading(session),
        session.removalRequestedAt !== null,
        chain?.headN ?? null,
      ]);
    });

    /**
     * Record a round that kept its workspace: the first wait when the round read something new
     * (another reason, fewer pending), else the last wait doubled, up to the cap.
     */
    const noteKeptDrain = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.captureDrain === null) {
        keptDrains.delete(sessionId);
        return;
      }
      const previous = keptDrains.get(sessionId);
      const reading = keptDrainReading(session);
      const firstMs = Duration.toMillis(drainPolicy.keptRetryFirst);
      const waitMs =
        previous === undefined || previous.reading !== reading
          ? firstMs
          : Math.min(previous.waitMs * 2, Duration.toMillis(drainPolicy.keptRetryMax));
      keptDrains.set(sessionId, {
        state: yield* keptDrainState(session),
        reading,
        waitMs,
        nextAtMs: clock.currentTimeMillisUnsafe() + waitMs,
      });
    });

    /**
     * Whether anything Mend placed in the workspace still runs there: a live process or an open
     * Service forward. A drain that is not forced yields to it.
     */
    const workspaceInUse = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      return (
        (yield* processes.listLiveForWorkspace(workspaceId)).filter(
          (process) => holdsWorkspace(process.kind) && !isWakeShell(process),
        ).length +
        (yield* serviceForwards.listOpen()).filter(
          (forward) => forward.sealantWorkspaceId === workspaceId,
        ).length +
        (yield* setupRuns.runningIn(workspaceId)) +
        (workspaceHolds.get(workspaceId) ?? 0)
      );
    });

    return DrainRegistry.of({
      nextAsk,
      stopUnderWayOn,
      drains,
      savedWhileDiscarding,
      workspaceHolds,
      adjustHold,
      enterJoin,
      leaveJoin,
      lastReadings,
      drainSaved,
      lastReadingAsks,
      terminating,
      discards,
      discardSealed,
      keptDrains,
      keptDrainState,
      noteKeptDrain,
      workspaceInUse,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    DrainRegistry,
    never,
    | SessionPrincipals
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    DrainRegistry,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer)));
}
