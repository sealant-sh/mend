import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import type * as Scope from "effect/Scope";

import type { PersonHub } from "./api.ts";
import { type HubBase, makeHubBase, type PersonHubInput } from "./context.ts";
import { type ConversationReads, makeConversationReads } from "./conversation-reads.ts";
import { type FollowLive, makeFollowLive } from "./follow-live.ts";
import { type HubState, makeHubState } from "./hub-state.ts";
import { type ImageStore, makeImageStore } from "./image-store.ts";
import { type KeptChoices, makeKeptChoices } from "./kept-choices.ts";
import { type KeptQueues, makeKeptQueues } from "./kept-queues.ts";
import { type KeptThreads, makeKeptThreads } from "./kept-threads.ts";
import { makeNextChoices, type NextChoices } from "./next-choices.ts";
import { makePreparations, type Preparations } from "./preparations.ts";
import { makeProjectCommands, type ProjectCommands } from "./projects.ts";
import { makePublishAll, type PublishAll } from "./publish-all.ts";
import { makePublishing, type Publishing } from "./publish.ts";
import { makeQueueCommands, type QueueCommands } from "./queue-commands.ts";
import { makeQueueKeeping, type QueueKeeping } from "./queue-keeping.ts";
import { makeQueueSettle } from "./queue-settle.ts";
import { makeRefreshLoop, type RefreshLoop } from "./refresh-loop.ts";
import { makeRefresh, type Refresh } from "./refresh.ts";
import { type AuthorizedSends, makeAuthorizedSends } from "./send-authorized.ts";
import { makeSending, type Sending } from "./send.ts";
import { makeSettingsApi, type SettingsApi } from "./settings-api.ts";
import { makeShellViews, type ShellViews } from "./shell-views.ts";
import { makeSteers, type Steers } from "./steers.ts";
import { makeSurface } from "./surface.ts";
import { makeThreadHistory, type ThreadHistory } from "./thread-history.ts";
import { type Launches, makeLaunches } from "./thread-launch.ts";
import { makeThreadLifecycle, type ThreadLifecycle } from "./thread-lifecycle.ts";
import { makeThreadMarks, type ThreadMarks } from "./thread-marks.ts";
import { makeThreadSources, type ThreadSources } from "./thread-sources.ts";
import { makeThreadViews, type ThreadViews } from "./thread-views.ts";
import { makeTurnDelivery, type TurnDelivery } from "./turn-delivery.ts";
import { makeWorktrees, type Worktrees } from "./worktrees.ts";

/** What the state file kept for the person, and the state every part shares. */
type KeptState = HubBase & KeptThreads & KeptQueues & KeptChoices & HubState;

/** Mend's state projected for the person, published, and read again when it moves. */
type Projection = KeptState &
  ThreadSources &
  Publishing &
  PublishAll &
  FollowLive &
  ConversationReads &
  Refresh &
  RefreshLoop;

/** The queue: each thread's turns and steers kept, delivered and moved on, and its workspace prepared. */
type HubQueue = Projection & QueueKeeping & TurnDelivery & Steers & Preparations;

/** The commands a person's clients send. */
type Commands = HubQueue &
  NextChoices &
  ImageStore &
  AuthorizedSends &
  Sending &
  ThreadViews &
  QueueCommands &
  Launches &
  ThreadLifecycle &
  ThreadMarks &
  ThreadHistory &
  ProjectCommands;

/** Everything the hub serves from. */
type Served = Commands & ShellViews & Worktrees & SettingsApi;

/** Adds a part to the hub: it is given everything built so far and adds what it makes. */
const withPart =
  <In extends object, Part extends object>(make: (hub: In) => Part) =>
  <Hub extends In>(hub: Hub): Hub & Part => ({ ...hub, ...make(hub) });

/** `withPart` for a part built as an effect. */
const withPartEffect =
  <In extends object, Part extends object, E, R>(make: (hub: In) => Effect.Effect<Part, E, R>) =>
  <Hub extends In>(hub: Hub): Effect.Effect<Hub & Part, E, R> =>
    Effect.map(make(hub), (part) => ({ ...hub, ...part }));

const makeKeptState = (base: HubBase): Effect.Effect<KeptState, never, Scope.Scope> =>
  Effect.gen(function* () {
    const threads = yield* withPartEffect(makeKeptThreads)(base);
    const queues = yield* withPartEffect(makeKeptQueues)(threads);
    const choices = yield* withPartEffect(makeKeptChoices)(queues);
    return yield* withPartEffect(makeHubState)(choices);
  });

/** The refresh loop comes last: its fibers start reading once everything it reads exists. */
const makeProjection = (kept: KeptState): Effect.Effect<Projection, never, Scope.Scope> =>
  withPartEffect(makeRefreshLoop)(
    pipe(
      kept,
      withPart(makeThreadSources),
      withPart(makePublishing),
      withPart(makePublishAll),
      withPart(makeFollowLive),
      withPart(makeConversationReads),
      withPart(makeRefresh),
    ),
  );

/**
 * The queue's one owner. Parts built before it reach the queue only through `HubHooks`: a read
 * hands each session's steers what it saw, settles every queue, and a revoked person's teardown
 * fails what was queued. All three are installed here, in the same step that builds the queue,
 * before anything that runs them can.
 */
const makeHubQueue = (projection: Projection): HubQueue => {
  const queue = pipe(
    projection,
    withPart(makeQueueKeeping),
    withPart(makeTurnDelivery),
    withPart(makeSteers),
    withPart(makePreparations),
  );
  const { settleQueues, onTeardown } = makeQueueSettle(queue);
  queue.hooks.steersRead = queue.steersRead;
  queue.hooks.settleQueues = settleQueues;
  queue.hooks.onTeardown = onTeardown;
  return queue;
};

const makeCommands = (queue: HubQueue): Commands =>
  pipe(
    queue,
    withPart(makeNextChoices),
    withPart(makeImageStore),
    withPart(makeAuthorizedSends),
    withPart(makeSending),
    withPart(makeThreadViews),
    withPart(makeQueueCommands),
    withPart(makeLaunches),
    withPart(makeThreadLifecycle),
    withPart(makeThreadMarks),
    withPart(makeThreadHistory),
    withPart(makeProjectCommands),
  );

const makeServed = (commands: Commands): Effect.Effect<Served, never, Scope.Scope> =>
  Effect.map(withPartEffect(makeShellViews)(commands), (views) =>
    pipe(views, withPart(makeWorktrees), withPart(makeSettingsApi)),
  );

/**
 * One person's hub, built in its domains' order: the state file is read first, then Mend's state
 * is projected and its refresh loop started, then the queue, the commands and what the hub serves.
 * Each part is given every part before it and adds its own; a part that needs something a later
 * part builds reaches it through `HubHooks`, which the queue sets (`makeHubQueue`).
 */
export const makePersonHub = (
  input: PersonHubInput,
): Effect.Effect<PersonHub, never, Scope.Scope> =>
  Effect.gen(function* () {
    const kept = yield* makeKeptState(yield* makeHubBase(input));
    const projection = yield* makeProjection(kept);
    const commands = makeCommands(makeHubQueue(projection));
    const hub = yield* makeServed(commands);
    // A hub that goes ends its terminals' sockets.
    yield* Effect.addFinalizer(() => hub.terminals.closeAll);
    return makeSurface(hub);
  });
