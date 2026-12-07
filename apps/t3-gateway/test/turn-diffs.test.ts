import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2ThreadStreamItem,
} from "@mend/t3-contracts";
import { assert, describe, it, TestClock } from "@mend/test-ci/effect-vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import type { MendCheckpoint, MendTurn } from "../src/mend-workbench.ts";
import { isSharedChain, SHARED_CHAIN_NOTICE, turnSlicesOf } from "../src/turn-checkpoints.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";
import { GatewayTimers, withGatewayTimers } from "./support/timers.ts";

/**
 * Per-turn diffs (ADR 0012, phase 3): each ended turn's checkpoint, correlated by session and
 * time, with its files on t3code's card, and `getTurnDiff` / `getFullThreadDiff` from Mend's
 * `GET /api/worktrees/:id/diff`.
 */

const withGateway = <A, E, R>(test: (mend: FakeMend) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(mend.url)));
  });

type Item = OrchestrationV2ThreadStreamItem;
const THREAD = ThreadId.make("session-1");

const tagOf = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : undefined;
};

describe("per-turn diffs", () => {
  it.effect("shows each ended turn's files, and serves its diff and the thread's", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const timers = yield* GatewayTimers;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        const start = mend.workbench.addCheckpoint("session-1", "session-start");
        const first = mend.workbench.addTurn("session-1", "Add a parser");
        mend.workbench.setTurn(first, "completed");
        const one = mend.workbench.addCheckpoint("session-1");
        mend.workbench.ranges.set(`${start}..${one}`, {
          diff: "diff --git a/parser.ts b/parser.ts\n",
          files: [{ path: "parser.ts", status: "added", additions: 12, deletions: 0 }],
        });

        const { rpc } = yield* pairAndConnect(mend, "TURNS");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId: THREAD }),
        );
        // The card arrives once the gateway read the turn's files: a checkpoint of run 1.
        const captured = yield* TestClock.withLive(
          thread.next(
            (item): item is Extract<Item, { kind: "event" }> =>
              item.kind === "event" && item.event.type === "checkpoint.captured",
          ),
        );
        assert.isTrue(
          captured.event.type === "checkpoint.captured" &&
            captured.event.payload.appRunOrdinal === 1 &&
            captured.event.payload.status === "ready" &&
            captured.event.payload.files[0]?.path === "parser.ts" &&
            captured.event.payload.files[0]?.kind === "added",
        );

        const full = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]({
          threadId: THREAD,
          toTurnCount: 1,
        });
        assert.strictEqual(full.diff, "diff --git a/parser.ts b/parser.ts\n");

        // A second turn: its diff runs from the first turn's checkpoint.
        const second = mend.workbench.addTurn("session-1", "Test it");
        mend.workbench.setTurn(second, "completed");
        const two = mend.workbench.addCheckpoint("session-1");
        mend.workbench.ranges.set(`${one}..${two}`, {
          diff: "diff --git a/parser.test.ts b/parser.test.ts\n",
          files: [{ path: "parser.test.ts", status: "added", additions: 30, deletions: 0 }],
        });
        mend.workbench.emit({
          type: "agent-conversation",
          sessionId: "session-1",
          projectId: "project-1",
        });
        // The chain was read a moment ago: it is read again once that read is two seconds old.
        yield* timers.runOut("2 seconds", "the turn chain's re-read");
        yield* TestClock.withLive(
          thread.next(
            (item): item is Extract<Item, { kind: "event" }> =>
              item.kind === "event" &&
              item.event.type === "checkpoint.captured" &&
              item.event.payload.appRunOrdinal === 2,
          ),
        );
        const turn = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
          threadId: THREAD,
          fromTurnCount: 1,
          toTurnCount: 2,
        });
        assert.strictEqual(turn.diff, "diff --git a/parser.test.ts b/parser.test.ts\n");

        // A slice Mend rendered only in part says so, as t3code's server does of output it cut.
        mend.workbench.ranges.set(`${one}..${two}`, {
          diff: "diff --git a/parser.test.ts b/parser.test.ts\n",
          files: [{ path: "parser.test.ts", status: "added", additions: 30, deletions: 0 }],
          truncated: true,
        });
        const cut = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
          threadId: THREAD,
          fromTurnCount: 1,
          toTurnCount: 2,
        });
        assert.isTrue(cut.diff.endsWith("\n\n[truncated]"));

        // A turn Mend has no checkpoint for is the method's own error.
        const missing = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
            threadId: THREAD,
            fromTurnCount: 2,
            toTurnCount: 3,
          }),
        );
        assert.strictEqual(tagOf(missing), "OrchestrationGetTurnDiffError");
      }),
    ).pipe(withGatewayTimers),
  );
});

describe("per-turn diffs while Mend catches up", () => {
  it.effect("a checkpoint that lands after the turn ended is read when it lands", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const timers = yield* GatewayTimers;
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        const start = mend.workbench.addCheckpoint("session-1", "session-start");
        const first = mend.workbench.addTurn("session-1", "Edit it");
        mend.workbench.setTurn(first, "completed");
        const { rpc } = yield* pairAndConnect(mend, "LATE");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId: THREAD }),
        );
        yield* TestClock.withLive(
          thread.next(
            (item): item is Extract<Item, { kind: "snapshot" }> => item.kind === "snapshot",
          ),
        );
        // Mend told of the turn's end before it took the checkpoint.
        const early = yield* Effect.exit(
          rpc[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
            threadId: THREAD,
            fromTurnCount: 0,
            toTurnCount: 1,
          }),
        );
        assert.strictEqual(tagOf(early), "OrchestrationGetTurnDiffError");
        // Then it lands, and Mend says the worktree moved.
        const end = mend.workbench.addCheckpoint("session-1");
        mend.workbench.ranges.set(`${start}..${end}`, {
          diff: "diff --git a/a.ts b/a.ts\n",
          files: [{ path: "a.ts", status: "modified", additions: 1, deletions: 1 }],
        });
        mend.workbench.emit({
          type: "session-change",
          sessionId: "session-1",
          projectId: "project-1",
        });
        // The chain was read a moment ago: it is read again once that read is two seconds old.
        yield* timers.runOut("2 seconds", "the turn chain's re-read");
        yield* TestClock.withLive(
          thread.next(
            (item): item is Extract<Item, { kind: "event" }> =>
              item.kind === "event" && item.event.type === "checkpoint.captured",
          ),
        );
        const turn = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
          threadId: THREAD,
          fromTurnCount: 0,
          toTurnCount: 1,
        });
        assert.strictEqual(turn.diff, "diff --git a/a.ts b/a.ts\n");
      }),
    ).pipe(withGatewayTimers),
  );

  it.live("says the worktree is shared when another session works in it with no checkpoint", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({ id: "session-1", projectId: "project-1" });
        // Bea's session joined the worktree, and its start checkpoint failed: none of hers.
        mend.workbench.addSession({ id: "session-2", projectId: "project-1", joins: "session-1" });
        const start = mend.workbench.addCheckpoint("session-1", "session-start");
        const first = mend.workbench.addTurn("session-1", "A edits");
        mend.workbench.addTurn("session-2", "B edits alongside");
        mend.workbench.setTurn(first, "completed");
        const end = mend.workbench.addCheckpoint("session-1");
        mend.workbench.ranges.set(`${start}..${end}`, {
          diff: "diff --git a/from-b b/from-b\n",
          files: [{ path: "from-b", status: "added", additions: 1, deletions: 0 }],
        });
        const { rpc } = yield* pairAndConnect(mend, "SHARED-NO-CHECKPOINT");
        const thread = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId: THREAD }),
        );
        yield* thread.next(
          (item): item is Extract<Item, { kind: "event" }> =>
            item.kind === "event" && item.event.type === "checkpoint.captured",
        );
        const projection = yield* rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: THREAD,
        });
        assert.isTrue(JSON.stringify(projection).includes(SHARED_CHAIN_NOTICE));
      }),
    ),
  );
});

const turn = (id: string, ordinal: number, start: string, end: string | null): MendTurn => ({
  id,
  sessionId: "s",
  ordinal,
  author: null,
  input: id,
  status: end === null ? "running" : "completed",
  error: null,
  createdAt: start,
  startedAt: start,
  endedAt: end,
});
const checkpoint = (
  ordinal: number,
  sessionId: string | null,
  trigger: string,
  createdAt: string,
): MendCheckpoint => ({
  id: `c${ordinal}`,
  sessionId,
  ordinal,
  ref: `refs/c/${ordinal}`,
  trigger,
  createdAt,
});
const T = (second: number) => `2026-10-10T09:00:${String(second).padStart(2, "0")}.000Z`;

describe("correlating checkpoints with turns", () => {
  it("takes a turn's last turn-boundary of its session, and starts it where the worktree stood", () => {
    const turns = [
      turn("t1", 0, T(10), T(20)),
      turn("t2", 1, T(30), T(40)),
      turn("t3", 2, T(50), null),
    ];
    const chain = [
      checkpoint(0, null, "session-start", T(1)),
      checkpoint(1, "s", "command-settle", T(15)),
      checkpoint(2, "s", "turn-boundary", T(21)),
      checkpoint(3, "other", "turn-boundary", T(25)),
      checkpoint(4, "s", "turn-boundary", T(41)),
    ];
    const slices = turnSlicesOf("s", turns, chain);
    assert.deepStrictEqual(
      Array.from(slices, ([id, slice]) => [id, slice.from?.id ?? "base", slice.to.id]),
      [
        ["t1", "c0", "c2"],
        // Another session's checkpoint between the turns is where t2 started.
        ["t2", "c3", "c4"],
      ],
    );
    assert.isTrue(isSharedChain("s", chain));
    assert.isFalse(
      isSharedChain(
        "s",
        chain.filter((c) => c.sessionId !== "other"),
      ),
    );
    assert.isAbove(SHARED_CHAIN_NOTICE.length, 0);
  });

  it("takes the checkpoint that names the turn, even when it landed after the next turn began", () => {
    // SLNT-1263: the next message was sent as t1 ended; t1's checkpoint was written after t2 began.
    const turns = [turn("t1", 0, T(10), T(20)), turn("t2", 1, T(21), T(40))];
    const chain = [
      checkpoint(0, null, "session-start", T(1)),
      checkpoint(1, "s", "turn-boundary", T(5)),
      { ...checkpoint(2, "s", "turn-boundary", T(22)), turnId: "t1" },
      { ...checkpoint(3, "s", "turn-boundary", T(41)), turnId: "t2" },
    ];
    assert.deepStrictEqual(
      Array.from(turnSlicesOf("s", turns, chain), ([id, slice]) => [
        id,
        slice.from?.id ?? "base",
        slice.to.id,
      ]),
      [
        ["t1", "c1", "c2"],
        // t2 started where t1's checkpoint left the files, though that one landed later.
        ["t2", "c2", "c3"],
      ],
    );
  });
});
