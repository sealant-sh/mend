import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { PersonHub } from "./api.ts";
import { makeHubBase, type PersonHubInput } from "./context.ts";
import { makeConversationReads } from "./conversation-reads.ts";
import { makeFollowLive } from "./follow-live.ts";
import { makeHubState } from "./hub-state.ts";
import { makeImageStore } from "./image-store.ts";
import { makeKeptChoices } from "./kept-choices.ts";
import { makeKeptQueues } from "./kept-queues.ts";
import { makeKeptThreads } from "./kept-threads.ts";
import { makeNextChoices } from "./next-choices.ts";
import { makePreparations } from "./preparations.ts";
import { makeProjectCommands } from "./projects.ts";
import { makePublishAll } from "./publish-all.ts";
import { makePublishing } from "./publish.ts";
import { makeQueueCommands } from "./queue-commands.ts";
import { makeQueueKeeping } from "./queue-keeping.ts";
import { makeQueueSettle } from "./queue-settle.ts";
import { makeRefreshLoop } from "./refresh-loop.ts";
import { makeRefresh } from "./refresh.ts";
import { makeAuthorizedSends } from "./send-authorized.ts";
import { makeSending } from "./send.ts";
import { makeSettingsApi } from "./settings-api.ts";
import { makeShellViews } from "./shell-views.ts";
import { makeSteers } from "./steers.ts";
import { makeSurface } from "./surface.ts";
import { makeThreadHistory } from "./thread-history.ts";
import { makeLaunches } from "./thread-launch.ts";
import { makeThreadLifecycle } from "./thread-lifecycle.ts";
import { makeThreadMarks } from "./thread-marks.ts";
import { makeThreadSources } from "./thread-sources.ts";
import { makeThreadViews } from "./thread-views.ts";
import { makeTurnDelivery } from "./turn-delivery.ts";
import { makeWorktrees } from "./worktrees.ts";

/**
 * One person's hub, built part by part: each part is given every part before it and adds its
 * own. The order is the hub's construction order: the state file is read first, then the hub's
 * shared state, then its reads, its refresh loop and the fibers that run it, then the queue, the
 * commands and what the hub serves. A part that needs something a later part builds reaches it
 * through `HubHooks`, which that later part sets.
 */
export const makePersonHub = (
  input: PersonHubInput,
): Effect.Effect<PersonHub, never, Scope.Scope> =>
  Effect.gen(function* () {
    const base = yield* makeHubBase(input);

    // What the state file kept for the person, and the state every part shares.
    const h1 = { ...base, ...(yield* makeKeptThreads(base)) };
    const h2 = { ...h1, ...(yield* makeKeptQueues(h1)) };
    const h3 = { ...h2, ...(yield* makeKeptChoices(h2)) };
    const h4 = { ...h3, ...(yield* makeHubState(h3)) };

    // Projecting Mend's state, publishing it, and reading it again when it moves.
    const h5 = { ...h4, ...makeThreadSources(h4) };
    const h6 = { ...h5, ...makePublishing(h5) };
    const h7 = { ...h6, ...makePublishAll(h6) };
    const h8 = { ...h7, ...makeFollowLive(h7) };
    const h9 = { ...h8, ...makeConversationReads(h8) };
    const h10 = { ...h9, ...makeRefresh(h9) };
    const h11 = { ...h10, ...(yield* makeRefreshLoop(h10)) };

    // The queue: delivering turns and steers, preparing workspaces, moving each thread on.
    const h12 = { ...h11, ...makeQueueKeeping(h11) };
    const h13 = { ...h12, ...makeTurnDelivery(h12) };
    const h14 = { ...h13, ...makeSteers(h13) };
    const h15 = { ...h14, ...makePreparations(h14) };
    makeQueueSettle(h15);

    // The commands.
    const h16 = { ...h15, ...makeNextChoices(h15) };
    const h17 = { ...h16, ...makeImageStore(h16) };
    const h18 = { ...h17, ...makeAuthorizedSends(h17) };
    const h19 = { ...h18, ...makeSending(h18) };
    const h20 = { ...h19, ...makeThreadViews(h19) };
    const h21 = { ...h20, ...makeQueueCommands(h20) };
    const h22 = { ...h21, ...makeLaunches(h21) };
    const h23 = { ...h22, ...makeThreadLifecycle(h22) };
    const h24 = { ...h23, ...makeThreadMarks(h23) };
    const h25 = { ...h24, ...makeThreadHistory(h24) };
    const h26 = { ...h25, ...makeProjectCommands(h25) };

    // What the hub serves.
    const h27 = { ...h26, ...(yield* makeShellViews(h26)) };
    const h28 = { ...h27, ...makeWorktrees(h27) };
    const h29 = { ...h28, ...makeSettingsApi(h28) };
    // A hub that goes ends its terminals' sockets.
    yield* Effect.addFinalizer(() => h29.terminals.closeAll);
    return makeSurface(h29);
  });
