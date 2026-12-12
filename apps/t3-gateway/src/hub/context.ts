import type { OrchestrationProjectShell, OrchestrationV2ThreadShell } from "@mend/t3-contracts";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

import type { GatedMend } from "../device-gate.ts";
import type { FindParser } from "../find-parser.ts";
import type { MendActiveSession } from "../mend-workbench.ts";
import * as Queueing from "../queue.ts";
import type { GatewayAuthStateShape } from "../state-auth.ts";
import type { GatewayChoiceStateShape } from "../state-choices.ts";
import type { GatewayImageStateShape } from "../state-images.ts";
import type { GatewayQueueStateShape } from "../state-queues.ts";
import type { GatewayThreadStateShape } from "../state-threads.ts";
import type { PersonTokens } from "./api.ts";
import { noSteersRead, type Printed } from "./model.ts";

/** What a person's hub is made from (`makePersonHub`). */
export interface PersonHubInput {
  /** The only way the hub reaches Mend (`device-gate.ts`). */
  readonly mend: GatedMend;
  /**
   * The person the hub reads for: the shared-workspace line names everyone else live in an
   * executor (docs/adr/0016, decision 13). Null reads as someone who runs nothing there.
   */
  readonly viewer: { readonly id: string; readonly name: string } | null;
  readonly authState: GatewayAuthStateShape;
  readonly threadState: GatewayThreadStateShape;
  readonly queueState: GatewayQueueStateShape;
  readonly imageState: GatewayImageStateShape;
  readonly choiceState: GatewayChoiceStateShape;
  readonly tokens: PersonTokens;
  readonly parser: FindParser["Service"];
  /** Lets go of the hub in the registry, once it has torn itself down. */
  readonly dispose?: Effect.Effect<void>;
  /**
   * Holds the hub (true) or lets it go (false) independently of sockets: while a message the
   * gateway accepted is queued or on its way, the hub must outlive every client.
   */
  readonly retain?: (busy: boolean) => Effect.Effect<void>;
  /** The queue's waits (`queue.ts`); Mend-sized defaults when unset. */
  readonly queueTimings?: Queueing.QueueTimings;
  /** Mend's API origin, for the terminal socket; terminals answer "not running" without it. */
  readonly mendUrl?: URL;
  /** The WebSocket client terminal sockets open with; terminals answer "not running" without it. */
  readonly webSocket?: Socket.WebSocketConstructor["Service"];
}

/**
 * The hub's values that change in place, shared by reference between its parts: each part reads
 * and writes them here, never through a copy.
 */
export interface HubCells {
  /**
   * The order reads of a conversation or its native history began in: a read never replaces one
   * that began after it.
   */
  readGeneration: number;
  /** Optional evidence never holds a conversation read or advances its turn/receipt state. */
  appReadGeneration: number;
  /**
   * Session id → its row of `GET /api/sessions` (docs/adr/0016, decisions 6, 13 and 14): the
   * people live in its executor, whether control is shared, whether its executor waits to be
   * replaced. The project read's sessions carry none of it. What it says decides whether the
   * waiting line and the retirement are read at all (`readsWaiting`, `readsRetirement`).
   */
  active: Map<string, MendActiveSession>;
  /** The latest sequence the hub stamped (`hub-state.ts` sets it once its first block is reserved). */
  sequence: number;
  shellProjects: Map<string, Printed<OrchestrationProjectShell>>;
  shellThreads: Map<string, Printed<OrchestrationV2ThreadShell>>;
  shellArchived: Map<string, Printed<OrchestrationV2ThreadShell>>;
  threadModels: ReadonlyMap<string, ReadonlySet<string>>;
  /** Set once every device of the person was refused: nothing reads Mend for them any more. */
  dead: boolean;
  readingQuietWork: boolean;
  /** Whether a message the gateway accepted can still reach Mend: what holds the hub alive. */
  busy: boolean;
  /** Whether the first full read finished. */
  loaded: boolean;
  lastPullRequestRefresh: number;
  refreshingPullRequests: boolean;
}

/**
 * What an early part of the hub runs, installed by the queue's owner once its machinery exists
 * (`makeHubQueue`): until then each does nothing.
 */
export interface HubHooks {
  /** A session's steers take each read of it (`steers.ts`, installed by the queue's owner). */
  steersRead: (sessionId: string, generation: number) => Effect.Effect<void>;
  /** Moves every queue on after a read (`queue-settle.ts`, installed by the queue's owner). */
  settleQueues: Effect.Effect<void>;
  /**
   * What else must end with the hub: the queue (`queue-settle.ts`, installed by the queue's
   * owner).
   */
  onTeardown: Effect.Effect<void>;
}

/** What every part of the hub is given: its input, how it reaches Mend and the state file. */
export interface HubBase {
  readonly input: PersonHubInput;
  readonly mend: GatedMend;
  readonly authState: GatewayAuthStateShape;
  readonly threadState: GatewayThreadStateShape;
  readonly queueState: GatewayQueueStateShape;
  readonly imageState: GatewayImageStateShape;
  readonly choiceState: GatewayChoiceStateShape;
  readonly tokens: PersonTokens;
  readonly retain: (busy: boolean) => Effect.Effect<void>;
  readonly timings: Queueing.QueueTimings;
  /** The hub's own scope: its background fibers run in it and end with it. */
  readonly hubScope: Scope.Scope;
  /**
   * Only the person's own launches: a client thread id names a session for its launcher alone,
   * and everyone else sees the session by its Mend id.
   */
  readonly launcher: string | null;
  /** The person whose queues, choices and images the state file keeps, if anyone's. */
  readonly keeper: PersonHubInput["viewer"];
  readonly cells: HubCells;
  readonly hooks: HubHooks;
}

export const makeHubBase = (input: PersonHubInput): Effect.Effect<HubBase, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { mend, tokens } = input;
    return {
      input,
      mend,
      authState: input.authState,
      threadState: input.threadState,
      queueState: input.queueState,
      imageState: input.imageState,
      choiceState: input.choiceState,
      tokens,
      retain: input.retain ?? (() => Effect.void),
      timings: input.queueTimings ?? Queueing.DEFAULT_QUEUE_TIMINGS,
      hubScope: yield* Scope.Scope,
      launcher: input.viewer?.id ?? null,
      keeper: input.viewer,
      cells: {
        readGeneration: 0,
        appReadGeneration: 0,
        active: new Map(),
        sequence: 0,
        shellProjects: new Map(),
        shellThreads: new Map(),
        shellArchived: new Map(),
        threadModels: new Map(),
        dead: false,
        readingQuietWork: false,
        busy: false,
        loaded: false,
        lastPullRequestRefresh: Number.NEGATIVE_INFINITY,
        refreshingPullRequests: false,
      },
      hooks: { steersRead: noSteersRead, settleQueues: Effect.void, onTeardown: Effect.void },
    };
  });
