import { PgClient } from "@effect/sql-pg";
import { ProjectId, SealantWorkspaceId, SessionId, Sha, WorktreeId } from "@mend/domain";
import { executorEndOf } from "@mend/domain/workbench";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { SessionReposLayer } from "../src/repos/agent-sessions/index.ts";
import { SessionCaptureDrainsRepo } from "../src/repos/agent-sessions/session-capture-drains.ts";
import { SessionCaptureObservationsRepo } from "../src/repos/agent-sessions/session-capture-observations.ts";
import { SessionExecutorEvidenceRepo } from "../src/repos/agent-sessions/session-executor-evidence.ts";
import { SessionExecutorsRepo } from "../src/repos/agent-sessions/session-executors.ts";
import { SessionLaunchRecordsRepo } from "../src/repos/agent-sessions/session-launch-records.ts";
import { SessionLifecycleRepo } from "../src/repos/agent-sessions/session-lifecycle.ts";
import { SessionsRepo } from "../src/repos/agent-sessions/sessions.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const ADMIN_URL = postgres.adminUrl;
const SCRATCH_DB = `mend_capture_drain_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(ADMIN_URL) });
const scratchLayer = PgClient.layer({ url: Redacted.make(scratchUrl) });
const reposLayer = SessionReposLayer.pipe(
  Layer.provideMerge(MendDB.layer.pipe(Layer.provideMerge(scratchLayer))),
);

const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionExecutorEvidenceRepo
    | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(reposLayer), Effect.scoped));

const PROJECT = ProjectId.make("p-web");
const WORKTREE = WorktreeId.make("wt-1");
const DRAINING = SessionId.make("s-draining");
const REMOVING = SessionId.make("s-removing");
const STOPPING = SessionId.make("s-stopping");
const FAILING = SessionId.make("s-failing");
const FENCED = SessionId.make("s-fenced");
const PICKUP = SessionId.make("s-pickup");
const REMOVED = SessionId.make("s-removed");

/** A reading with one capture pending, taken at `at`. */
const observed = (at: Date) => ({
  pending: 1,
  pendingBytes: null,
  refused: null,
  registeredAt: null,
  observedAt: at,
});

describe.skipIf(postgres.skip)("a session's capture drain, in Postgres", () => {
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    );
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionsRepo;
        const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
        yield* Effect.forEach(ordered, ([, migration]) => migration, { discard: true });
        yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES (${PROJECT}, 'web', '/store/p-web/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${WORKTREE}, ${PROJECT}, 'wt-1', 'wt-1', 'mend/wt-1', 'abc')`;
        for (const id of [DRAINING, REMOVING, STOPPING, FAILING, PICKUP, REMOVED]) {
          yield* sessions.create({
            id,
            projectId: PROJECT,
            worktreeId: WORKTREE,
            harness: "claude",
            label: null,
            worktree: "wt-1",
            branch: "mend/wt-1",
            baseSha: Sha.make("abc"),
            baseRef: "main",
            contextSnapshotId: null,
            ownerUserId: "alice",
            origin: "mend",
          });
        }
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      }),
    );
  });

  it("keeps a replacement's held-off pickup with no drain before it, and swaps a plan only from the one its writer read (SLNT-167)", async () => {
    const at = new Date("2026-10-20T10:00:00.000Z");
    const pickup = JSON.stringify({ kind: "pickup", harness: "claude", id: "pickup-1" });
    const launch = JSON.stringify({ kind: "launch", argv: ["claude"], id: "launch-1" });
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        const sessions = yield* SessionsRepo;
        const wrote = yield* sessionCaptureDrains.swapRelaunch(PICKUP, null, pickup);
        const planned = yield* sessions.byId(PICKUP);
        const listed = (yield* sessionCaptureDrains.listCaptureDrains()).map(
          (session) => session.id,
        );
        // A second writer that read nothing planned is refused: the pickup stands.
        const overNothing = yield* sessionCaptureDrains.swapRelaunch(PICKUP, null, launch);
        const relaunchOverNothing = yield* sessionCaptureDrains.planRelaunch(
          PICKUP,
          null,
          launch,
          at,
        );
        const afterRefused = yield* sessionCaptureDrains.relaunchOf(PICKUP);
        // One that read the pickup replaces it.
        const relaunchOverPickup = yield* sessionCaptureDrains.planRelaunch(
          PICKUP,
          pickup,
          launch,
          at,
        );
        const replaced = yield* sessionCaptureDrains.relaunchOf(PICKUP);
        // The pickup's own clear no longer matches: the launch's plan stands.
        const staleClear = yield* sessionCaptureDrains.swapRelaunch(PICKUP, pickup, null);
        const afterStaleClear = yield* sessionCaptureDrains.relaunchOf(PICKUP);
        const clear = yield* sessionCaptureDrains.swapRelaunch(PICKUP, launch, null);
        yield* sessionCaptureDrains.endCaptureDrain(PICKUP);
        const listedAfterClear = (yield* sessionCaptureDrains.listCaptureDrains()).map(
          (session) => session.id,
        );
        return {
          wrote,
          drain: planned.captureDrain,
          listed: listed.includes(PICKUP),
          overNothing,
          relaunchOverNothing,
          afterRefused,
          relaunchOverPickup,
          replaced,
          staleClear,
          afterStaleClear,
          clear,
          resumeAfterClear: yield* sessionCaptureDrains.relaunchOf(PICKUP),
          listedAfterClear: listedAfterClear.includes(PICKUP),
        };
      }),
    );
    expect(result).toEqual({
      wrote: "written",
      drain: null,
      listed: true,
      overNothing: "moved",
      relaunchOverNothing: "moved",
      afterRefused: pickup,
      relaunchOverPickup: "written",
      replaced: launch,
      staleClear: "moved",
      afterStaleClear: launch,
      clear: "written",
      resumeAfterClear: null,
      listedAfterClear: false,
    });
  });

  it("says a removed session's plan is gone, never moved, so a writer that read it stops asking (SLNT-167)", async () => {
    const at = new Date("2026-10-20T10:00:00.000Z");
    const pickup = JSON.stringify({ kind: "pickup", harness: "claude", id: "pickup-2" });
    const launch = JSON.stringify({ kind: "launch", argv: ["claude"], id: "launch-2" });
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        const sessions = yield* SessionsRepo;
        const planned = yield* sessionCaptureDrains.planRelaunch(REMOVED, null, launch, at);
        yield* sessions.remove(REMOVED);
        return {
          planned,
          read: yield* sessionCaptureDrains.relaunchOf(REMOVED),
          // What either writer would try next, from what it read before the removal or after.
          swapFromRead: yield* sessionCaptureDrains.swapRelaunch(REMOVED, launch, pickup),
          swapFromNothing: yield* sessionCaptureDrains.swapRelaunch(REMOVED, null, pickup),
          planFromRead: yield* sessionCaptureDrains.planRelaunch(REMOVED, launch, launch, at),
          planFromNothing: yield* sessionCaptureDrains.planRelaunch(REMOVED, null, launch, at),
        };
      }),
    );
    expect(result).toEqual({
      planned: "written",
      read: null,
      swapFromRead: "gone",
      swapFromNothing: "gone",
      planFromRead: "gone",
      planFromNothing: "gone",
    });
  });

  it("keeps a drain's first request and progress across a second ask, and records one stall", async () => {
    const t0 = new Date("2026-09-27T10:00:00.000Z");
    const t1 = new Date("2026-09-27T10:05:00.000Z");
    const t2 = new Date("2026-09-27T10:15:00.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        yield* sessionLaunchRecords.setExecutorStartedAt(DRAINING, t0);
        yield* sessionCaptureDrains.beginCaptureDrain(DRAINING, "stop", t0);
        // A relaunch behind the stop is asked explicitly; the drain's history stands.
        yield* sessionCaptureDrains.planRelaunch(DRAINING, null, "claude", t1);
        // A sweep's stop after it (a restart's settle) does not turn the relaunch into a stop.
        yield* sessionCaptureDrains.beginCaptureDrain(DRAINING, "stop", t2);
        const resumeAsked = yield* sessionCaptureDrains.relaunchOf(DRAINING);
        yield* sessionCaptureObservations.recordCaptureObservation(DRAINING, {
          pending: 3,
          pendingBytes: null,
          refused: null,
          registeredAt: t1,
          observedAt: t1,
        });
        const asked = yield* sessions.byId(DRAINING);
        const listed = (yield* sessionCaptureDrains.listCaptureDrains()).map(
          (session) => session.id,
        );
        const firstStall = yield* sessionCaptureObservations.markCaptureNotSaved(DRAINING, t2);
        const secondStall = yield* sessionCaptureObservations.markCaptureNotSaved(DRAINING, t2);
        const stalled = yield* sessions.byId(DRAINING);
        yield* sessionCaptureDrains.recordCaptureDrainProgress(DRAINING, t2);
        const moving = yield* sessions.byId(DRAINING);
        yield* sessionCaptureDrains.endCaptureDrain(DRAINING);
        const ended = yield* sessions.byId(DRAINING);
        // The drain ended; the relaunch is still to run, and the reaper lists it until it has.
        const listedAfterEnd = (yield* sessionCaptureDrains.listCaptureDrains()).map(
          (session) => session.id,
        );
        const resumeAfterEnd = yield* sessionCaptureDrains.relaunchOf(DRAINING);
        yield* sessionCaptureDrains.clearRelaunch(DRAINING);
        const listedAfterClear = (yield* sessionCaptureDrains.listCaptureDrains()).length;
        // Nothing to mark once no drain is under way.
        const afterEnd = yield* sessionCaptureObservations.markCaptureNotSaved(DRAINING, t2);
        return {
          asked,
          listed,
          firstStall,
          secondStall,
          stalled,
          moving,
          ended,
          afterEnd,
          resumeAsked,
          listedAfterEnd,
          resumeAfterEnd,
          listedAfterClear,
        };
      }),
    );
    expect(result.asked.captureDrain).toBe("relaunch");
    expect(result.asked.captureDrainRequestedAt).toEqual(t0);
    expect(result.asked.captureDrainProgressAt).toEqual(t0);
    expect(result.asked.capturePending).toBe(3);
    expect(result.asked.captureRegisteredAt).toEqual(t1);
    expect(result.asked.executorStartedAt).toEqual(t0);
    expect(result.listed).toEqual([DRAINING]);
    expect([result.firstStall, result.secondStall]).toEqual([true, false]);
    expect(result.stalled.captureNotSavedAt).toEqual(t2);
    expect(result.moving.captureNotSavedAt).toBeNull();
    expect(result.moving.captureDrainProgressAt).toEqual(t2);
    expect(result.ended.captureDrain).toBeNull();
    expect(result.ended.captureDrainRequestedAt).toBeNull();
    expect(result.ended.capturePending).toBe(3);
    expect(result.afterEnd).toBe(false);
    expect(result.resumeAsked).toBe("claude");
    expect(result.listedAfterEnd).toEqual([DRAINING]);
    expect(result.resumeAfterEnd).toBe("claude");
    expect(result.listedAfterClear).toBe(0);
  });

  it("keeps the first removal request, and lists what waits on its workspace", async () => {
    const first = new Date("2026-09-27T11:00:00.000Z");
    const later = new Date("2026-09-27T11:10:00.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionsRepo;
        yield* sessions.requestRemoval(REMOVING, first);
        yield* sessions.requestRemoval(REMOVING, later);
        const listed = yield* sessions.listRemovalRequested();
        yield* sessions.remove(REMOVING);
        return {
          listed: listed.map((session) => [session.id, session.removalRequestedAt]),
          after: (yield* sessions.listRemovalRequested()).length,
        };
      }),
    );
    expect(result.listed).toEqual([[REMOVING, first]]);
    expect(result.after).toBe(0);
  });
  it("a session whose stop drain holds its workspace reads `stopping` and is not settled until the drain ends", async () => {
    const t0 = new Date("2026-09-27T11:00:00.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionLifecycle = yield* SessionLifecycleRepo;
        const sessions = yield* SessionsRepo;
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        // Settled first (the agent's own exit), then the sweep's stop drain begins: unsettled.
        yield* sessionLifecycle.settle(STOPPING, "completed", "exited with code 0");
        const settledFirst = yield* sessions.byId(STOPPING);
        yield* sessionCaptureDrains.beginCaptureDrain(STOPPING, "stop", t0);
        const draining = yield* sessions.byId(STOPPING);
        // Any settle while the stop drain holds it keeps it `stopping`.
        yield* sessionLifecycle.settle(STOPPING, "stopped", null);
        const held = yield* sessions.byId(STOPPING);
        // The drain ends once the termination is observed: now it settles.
        yield* sessionCaptureDrains.endCaptureDrain(STOPPING);
        yield* sessionLifecycle.settle(STOPPING, "completed", "exited with code 0");
        const settled = yield* sessions.byId(STOPPING);
        // A relaunch drain is not a stop: a settle while it runs settles.
        yield* sessionLifecycle.reopen(STOPPING, "running");
        yield* sessionCaptureDrains.planRelaunch(STOPPING, null, "claude", t0);
        yield* sessionLifecycle.settle(STOPPING, "failed", "resume failed");
        const relaunching = yield* sessions.byId(STOPPING);
        // The owner's stop turns it into a stop drain: unsettled again.
        yield* sessionCaptureDrains.stopCaptureDrain(STOPPING);
        const stopped = yield* sessions.byId(STOPPING);
        return { settledFirst, draining, held, settled, relaunching, stopped };
      }),
    );
    expect(result.settledFirst.status).toBe("completed");
    expect(result.settledFirst.settledAt).not.toBeNull();
    expect(result.draining.status).toBe("stopping");
    expect(result.draining.settledAt).toBeNull();
    expect(result.held.status).toBe("stopping");
    expect(result.held.settledAt).toBeNull();
    expect(result.settled.status).toBe("completed");
    expect(result.settled.settledAt).not.toBeNull();
    expect(result.relaunching.status).toBe("failed");
    expect(result.relaunching.settledAt).not.toBeNull();
    expect(result.stopped.status).toBe("stopping");
    expect(result.stopped.settledAt).toBeNull();
  });

  it("keeps when a snap first failed and what sealantd said, clears it once snaps succeed or the executor is gone, and keeps a discard until the session runs again", async () => {
    const t0 = new Date("2026-09-27T16:29:51.000Z");
    const t1 = new Date("2026-09-27T16:30:36.000Z");
    const t2 = new Date("2026-09-27T16:40:02.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        const sessionLifecycle = yield* SessionLifecycleRepo;
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t0),
          failing: { since: t0, error: "EIO: tree/db.sqlite" },
        });
        // A later reading of the same failure keeps when it started, and its latest error.
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          failing: { since: t1, error: "EIO: tree/db.sqlite (2)" },
        });
        const failing = yield* sessions.byId(FAILING);
        // A reading that says nothing of snaps leaves it as it was.
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, observed(t1));
        const unsaid = yield* sessions.byId(FAILING);
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          failing: null,
        });
        const recovered = yield* sessions.byId(FAILING);
        // A final flush's incomplete reason carries what sealantd named behind it.
        yield* sessionCaptureDrains.beginCaptureDrain(FAILING, "stop", t1);
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          failing: { since: t1, error: "EACCES" },
          incompleteReason: "snapshot-failed",
          incompleteDetail: "EACCES · unreadable tree/secrets.pem",
        });
        const kept = yield* sessions.byId(FAILING);
        yield* sessionCaptureDrains.endCaptureDrain(FAILING, { at: t2, by: "Ada Lovelace" });
        const discarded = yield* sessions.byId(FAILING);
        yield* sessionLifecycle.reopen(FAILING, "running");
        const reopened = yield* sessions.byId(FAILING);
        return { failing, unsaid, recovered, kept, discarded, reopened };
      }),
    );
    expect(result.failing.captureFailingSince).toEqual(t0);
    expect(result.failing.captureFailingError).toBe("EIO: tree/db.sqlite (2)");
    expect(result.unsaid.captureFailingSince).toEqual(t0);
    expect(result.recovered.captureFailingSince).toBeNull();
    expect(result.recovered.captureFailingError).toBeNull();
    expect(result.kept.captureIncompleteReason).toBe("snapshot-failed");
    expect(result.kept.captureIncompleteDetail).toBe("EACCES · unreadable tree/secrets.pem");
    expect(result.discarded.captureDrain).toBeNull();
    expect(result.discarded.captureIncompleteDetail).toBeNull();
    expect(result.discarded.captureFailingSince).toBeNull();
    expect(result.discarded.captureDiscardedAt).toEqual(t2);
    expect(result.discarded.captureDiscardedBy).toBe("Ada Lovelace");
    expect(result.reopened.captureDiscardedAt).toBeNull();
    expect(result.reopened.captureDiscardedBy).toBeNull();
  });
  it("keeps the capture step past its bound as last observed, and clears it when a reading reports none or the executor is gone (0093, e2e8)", async () => {
    const t0 = new Date("2026-09-28T06:54:14.000Z");
    const t1 = new Date("2026-09-28T07:11:02.000Z");
    const overdue = {
      step: "small snap › git cat-file --batch-check",
      since: t0,
      runningMs: 1_008_000,
      boundMs: 120_000,
    };
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          overdue,
        });
        const shown = yield* sessions.byId(FAILING);
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, observed(t1));
        const unsaid = yield* sessions.byId(FAILING);
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          overdue: null,
        });
        const ended = yield* sessions.byId(FAILING);
        yield* sessionCaptureObservations.recordCaptureObservation(FAILING, {
          ...observed(t1),
          overdue,
        });
        yield* sessionCaptureDrains.beginCaptureDrain(FAILING, "stop", t1);
        yield* sessionCaptureDrains.endCaptureDrain(FAILING);
        const gone = yield* sessions.byId(FAILING);
        return { shown, unsaid, ended, gone };
      }),
    );
    expect(result.shown).toMatchObject({
      captureOverdueStep: "small snap › git cat-file --batch-check",
      captureOverdueSince: t0,
      captureOverdueRunningMs: 1_008_000,
      captureOverdueBoundMs: 120_000,
    });
    expect(result.unsaid.captureOverdueStep).toBe("small snap › git cat-file --batch-check");
    expect(result.ended.captureOverdueStep).toBeNull();
    expect(result.ended.captureOverdueSince).toBeNull();
    expect(result.gone.captureOverdueStep).toBeNull();
  });

  it("keeps an executor create's key until its answer is on the row, and the runtime identity beside it (0081, 0082)", async () => {
    const t0 = new Date("2026-09-28T10:00:00.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionExecutorsRepo;
        yield* sessions.recordExecutorCreate(STOPPING, "launch:k1");
        const pending = yield* sessions.executorCreateOf(STOPPING);
        const listed = yield* sessions.listExecutorCreates();
        // Another key does not clear it; its own does.
        yield* sessions.clearExecutorCreate(STOPPING, "launch:other");
        const kept = yield* sessions.executorCreateOf(STOPPING);
        yield* sessions.recordExecutorCreate(STOPPING, "launch:k2");
        yield* sessions.recordAcceptedWorkspace(
          STOPPING,
          SealantWorkspaceId.make("ws-9"),
          t0,
          "launch:k2",
        );
        const answered = yield* sessions.executorCreateOf(STOPPING);
        const launch = yield* sessions.executorLaunchOf(STOPPING);
        yield* sessions.recordExecutorResource(STOPPING, SealantWorkspaceId.make("ws-other"), "no");
        const notOther = yield* sessions.executorResourceOf(STOPPING);
        yield* sessions.recordExecutorResource(STOPPING, SealantWorkspaceId.make("ws-9"), "c0ffee");
        const resource = yield* sessions.executorResourceOf(STOPPING);
        return { pending, listed, kept, answered, launch, notOther, resource };
      }),
    );
    expect(result.pending).toBe("launch:k1");
    expect(result.listed).toEqual([{ sessionId: STOPPING, key: "launch:k1" }]);
    expect(result.kept).toBe("launch:k1");
    expect(result.answered).toBeNull();
    expect(result.notOther).toBeNull();
    expect(result.launch).toEqual({ workspaceId: "ws-9", launchId: "launch:k2" });
    expect(result.resource).toEqual({
      workspaceId: "ws-9",
      resourceId: "c0ffee",
      launchId: "launch:k2",
    });
  });
  it("keeps the executor's own word that its final flush completed, with its epoch (0079, 0081)", async () => {
    const t0 = new Date("2026-09-27T19:48:49.000Z");
    const t1 = new Date("2026-09-27T19:49:26.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        const before = yield* sessionCaptureObservations.captureSavedOf(STOPPING);
        yield* sessionCaptureObservations.recordCaptureSaved(STOPPING, {
          workspaceId: "ws-1",
          at: t0,
          n: 21,
          epoch: 3,
        });
        const first = yield* sessionCaptureObservations.captureSavedOf(STOPPING);
        yield* sessionCaptureObservations.recordCaptureSaved(STOPPING, {
          workspaceId: "ws-1",
          at: t1,
          n: null,
          epoch: null,
        });
        const latest = yield* sessionCaptureObservations.captureSavedOf(STOPPING);
        // Bookkeeping: the session row reads as it did.
        const row = yield* sessions.byId(STOPPING);
        return { before, first, latest, keys: Object.keys(row) };
      }),
    );
    expect(result.before).toBeNull();
    expect(result.first).toEqual({ workspaceId: "ws-1", at: t0, n: 21, epoch: 3 });
    expect(result.latest).toEqual({ workspaceId: "ws-1", at: t1, n: null, epoch: null });
    expect(result.keys).not.toContain("captureSavedAt");
    expect(result.keys).not.toContain("captureSavedEpoch");
  });
  it("keeps the executor's latest answer that it held unsaved work (0084, review 2026-09-28 (4) #9)", async () => {
    const t0 = new Date("2026-09-28T00:00:20.000Z");
    const t1 = new Date("2026-09-28T00:00:31.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        const before = yield* sessionCaptureObservations.captureUnsavedOf(STOPPING);
        yield* sessionCaptureObservations.recordCaptureUnsaved(STOPPING, {
          workspaceId: "ws-1",
          at: t0,
          words: "4.1 KB pending",
        });
        const first = yield* sessionCaptureObservations.captureUnsavedOf(STOPPING);
        yield* sessionCaptureObservations.recordCaptureUnsaved(STOPPING, {
          workspaceId: "ws-1",
          at: t1,
          words: "incomplete · changed",
        });
        const latest = yield* sessionCaptureObservations.captureUnsavedOf(STOPPING);
        const row = yield* sessions.byId(STOPPING);
        return { before, first, latest, keys: Object.keys(row) };
      }),
    );
    expect(result.before).toBeNull();
    expect(result.first).toEqual({ workspaceId: "ws-1", at: t0, words: "4.1 KB pending" });
    expect(result.latest).toEqual({ workspaceId: "ws-1", at: t1, words: "incomplete · changed" });
    expect(result.keys).not.toContain("captureUnsavedAt");
  });

  it("keeps a claimed standby's placeholder epoch, its creation in ms, wherever an epoch is kept (0223, SLNT-1053)", async () => {
    // A standby whose re-plan never took answers its final flush complete under its placeholder:
    // the epoch is its pool row's creation time in ms, past what an integer holds.
    const placeholder = 1_794_790_112_556;
    const at = new Date("2026-11-16T00:49:46.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
        const sql = yield* SqlClient.SqlClient;
        yield* sessionCaptureObservations.recordCaptureSaved(STOPPING, {
          workspaceId: "ws-standby",
          at,
          n: null,
          epoch: placeholder,
        });
        yield* sessionExecutorEvidence.recordExecutorEvidence("ws-standby", {
          worktreeId: WORKTREE,
          launchId: "standby:s-stopping",
          saved: {
            workspaceId: "ws-standby",
            at,
            n: null,
            epoch: placeholder,
            position: { ...stampAt(1, 0), epoch: placeholder, launchId: "standby:s-stopping" },
          },
        });
        yield* sql`
          INSERT INTO agent_memory_homes (worktree_id, pending_epoch, pending_n)
          VALUES (${WORKTREE}, ${placeholder}, 0)
          ON CONFLICT (worktree_id) DO UPDATE SET pending_epoch = EXCLUDED.pending_epoch`;
        const homes = yield* sql<{ readonly pending_epoch: string | number }>`
          SELECT pending_epoch FROM agent_memory_homes WHERE worktree_id = ${WORKTREE}`;
        return {
          session: yield* sessionCaptureObservations.captureSavedOf(STOPPING),
          evidence: yield* sessionExecutorEvidence.executorEvidenceOf("ws-standby"),
          home: Number(homes[0]?.pending_epoch),
        };
      }),
    );
    expect(result.session?.epoch).toBe(placeholder);
    expect(result.evidence?.saved?.epoch).toBe(placeholder);
    expect(result.home).toBe(placeholder);
  });

  it("keeps what an executor answered per executor, whoever asked, the latest of each kind as the executor ordered them, past the session that asked (0086, 0087, review 2026-09-28 (5) #3, (6) #6)", async () => {
    const sealed = new Date("2026-09-28T00:01:00.000Z");
    const later = new Date("2026-09-28T00:01:30.000Z");
    // The worker that took the late answer runs a clock ahead: its wall time orders nothing.
    const skewed = new Date("2026-09-28T00:05:00.000Z");
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionExecutorEvidenceRepo;
        const sql = yield* SqlClient.SqlClient;
        const before = yield* sessions.executorEvidenceOf("ws-shared");
        // The holder's own complete answer, then a joined session's unsaved answer of the same
        // executor, then an older answer of each kind arriving late under a clock ahead: the
        // executor's order decides, and every answer moves the version.
        const v1 = yield* sessions.recordExecutorEvidence("ws-shared", {
          worktreeId: WORKTREE,
          launchId: "launch-a",
          saved: { workspaceId: "ws-shared", at: sealed, n: 4, epoch: 2, position: stampAt(10, 4) },
        });
        const v2 = yield* sessions.recordExecutorEvidence("ws-shared", {
          worktreeId: WORKTREE,
          launchId: null,
          unsaved: {
            workspaceId: "ws-shared",
            at: later,
            words: "unreadable tree/after.txt",
            position: stampAt(20, 4),
          },
        });
        const v3 = yield* sessions.recordExecutorEvidence("ws-shared", {
          worktreeId: WORKTREE,
          launchId: null,
          unsaved: {
            workspaceId: "ws-shared",
            at: skewed,
            words: "1 pending",
            position: stampAt(5, 3),
          },
          saved: { workspaceId: "ws-shared", at: skewed, n: 3, epoch: 2, position: stampAt(4, 3) },
        });
        // A clean answer keeps what is kept and still moves the version.
        const v4 = yield* sessions.recordExecutorEvidence("ws-shared", {
          worktreeId: WORKTREE,
          launchId: null,
        });
        const kept = yield* sessions.executorEvidenceOf("ws-shared");
        // The sessions that asked go; what the executor said stays with its worktree.
        yield* sql`DELETE FROM agent_sessions WHERE id = ${FAILING}`;
        const afterRemoval = yield* sessions.executorEvidenceOf("ws-shared");
        // An answer nothing orders against the kept one (no stamp) is kept beside it: no save
        // stands over it.
        yield* sessions.recordExecutorEvidence("ws-shared", {
          worktreeId: WORKTREE,
          launchId: null,
          unsaved: { workspaceId: "ws-shared", at: sealed, words: "incomplete · changed" },
        });
        const unstamped = yield* sessions.executorEvidenceOf("ws-shared");
        return { before, versions: [v1, v2, v3, v4], kept, afterRemoval, unstamped };
      }),
    );
    expect(result.before).toBeNull();
    expect(result.versions).toEqual([1, 2, 3, 4]);
    expect(result.kept).toEqual({
      workspaceId: "ws-shared",
      launchId: "launch-a",
      saved: { workspaceId: "ws-shared", at: sealed, n: 4, epoch: 2, position: stampAt(10, 4) },
      unsaved: [
        {
          workspaceId: "ws-shared",
          at: later,
          words: "unreadable tree/after.txt",
          position: stampAt(20, 4),
        },
      ],
      version: 4,
    });
    expect(result.afterRemoval).toEqual(result.kept);
    // Kept beside the stamped answer, never over it (cross-repo decision 25): nothing orders the
    // two, and no save stands over the unstamped one.
    expect(result.unstamped?.unsaved).toEqual([
      {
        workspaceId: "ws-shared",
        at: later,
        words: "unreadable tree/after.txt",
        position: stampAt(20, 4),
      },
      {
        workspaceId: "ws-shared",
        at: sealed,
        words: "incomplete · changed",
        position: null,
      },
    ]);
    expect(result.unstamped?.version).toBe(5);
  });

  // Review 2026-09-28 (7) #3: the fence on an executor's evidence was the engine's memory, and an
  // answer was published in three writes. The fence is a row, written before the ask; the answer
  // — the session's reading and word, the executor's evidence — is published with the fence
  // deleted in one transaction. A publication that fails leaves nothing of it, and its fence
  // outlives the process that asked (each `run` below is a fresh repository over the database).
  it("fences an executor's evidence durably and publishes an answer with its fence in one transaction (0088, review 2026-09-28 (7) #3)", async () => {
    const at = new Date("2026-09-28T01:00:00.000Z");
    const reading = (ticket: number, holder: string, worktreeId: WorktreeId) => ({
      sessionId: FENCED,
      workspaceId: "ws-fenced",
      fence: { ticket, holder },
      observation: observed(at),
      position: stampAt(30, 5),
      saved: null,
      unsaved: {
        workspaceId: "ws-fenced",
        at,
        words: "unreadable tree/late.txt",
        position: stampAt(30, 5),
      },
      answer: {
        worktreeId,
        launchId: "launch-a",
        unsaved: {
          workspaceId: "ws-fenced",
          at,
          words: "unreadable tree/late.txt",
          position: stampAt(30, 5),
        },
      },
    });
    // Engine A asks; nothing comes back: the fence goes.
    const unanswered = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionsRepo;
        const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
        yield* sessions.create({
          id: FENCED,
          projectId: PROJECT,
          worktreeId: WORKTREE,
          harness: "claude",
          label: null,
          worktree: "wt-1",
          branch: "mend/wt-1",
          baseSha: Sha.make("abc"),
          baseRef: "main",
          contextSnapshotId: null,
          ownerUserId: "alice",
          origin: "mend",
        });
        const ticket = yield* sessionExecutorEvidence.openEvidenceFence("ws-fenced", "engine-a");
        const during = yield* sessionExecutorEvidence.evidenceFenced("ws-fenced");
        yield* sessionExecutorEvidence.closeEvidenceFence(ticket, "unanswered");
        return { during, after: yield* sessionExecutorEvidence.evidenceFenced("ws-fenced") };
      }),
    );
    expect(unanswered).toEqual({ during: true, after: false });
    // Engine A asks; the answer arrives and its publication fails (the executor's worktree is
    // gone): nothing of it is written, and the fence stays, unpublished.
    const failed = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionExecutorEvidenceRepo;
        const ticket = yield* sessions.openEvidenceFence("ws-fenced", "engine-a");
        const exit = yield* Effect.exit(
          sessions.publishExecutorReading(reading(ticket, "engine-a", WorktreeId.make("wt-gone"))),
        );
        yield* sessions.closeEvidenceFence(ticket, "unpublished");
        return { failed: exit._tag === "Failure", ticket };
      }),
    );
    expect(failed.failed).toBe(true);
    // Engine B, after a restart: the fence is still there; the session holds nothing of the
    // answer; the executor holds no evidence.
    const restarted = await run(
      Effect.gen(function* () {
        const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        return {
          fenced: yield* sessionExecutorEvidence.evidenceFenced("ws-fenced"),
          unsaved: yield* sessionCaptureObservations.captureUnsavedOf(FENCED),
          evidence: yield* sessionExecutorEvidence.executorEvidenceOf("ws-fenced"),
        };
      }),
    );
    expect(restarted).toEqual({ fenced: true, unsaved: null, evidence: null });
    // Engine B asks while one of its own asks is still in flight; the later answer is published:
    // the unpublished fence goes with it, its own in-flight one stays until it returns.
    const published = await run(
      Effect.gen(function* () {
        const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
        const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
        const sessions = yield* SessionsRepo;
        const inFlight = yield* sessionExecutorEvidence.openEvidenceFence("ws-fenced", "engine-b");
        const ticket = yield* sessionExecutorEvidence.openEvidenceFence("ws-fenced", "engine-b");
        const version = yield* sessionExecutorEvidence.publishExecutorReading(
          reading(ticket, "engine-b", WORKTREE),
        );
        const whileInFlight = yield* sessionExecutorEvidence.evidenceFenced("ws-fenced");
        yield* sessionExecutorEvidence.closeEvidenceFence(inFlight, "unanswered");
        return {
          version,
          whileInFlight,
          fenced: yield* sessionExecutorEvidence.evidenceFenced("ws-fenced"),
          unsaved: yield* sessionCaptureObservations.captureUnsavedOf(FENCED),
          position: yield* sessionCaptureObservations.captureObservedPositionOf(FENCED),
          evidence: yield* sessionExecutorEvidence.executorEvidenceOf("ws-fenced"),
          session: yield* sessions.byId(FENCED),
        };
      }),
    );
    expect(published.version).toBe(1);
    expect(published.whileInFlight).toBe(true);
    expect(published.fenced).toBe(false);
    expect(published.unsaved).toEqual({
      workspaceId: "ws-fenced",
      at,
      words: "unreadable tree/late.txt",
    });
    expect(published.position).toEqual(stampAt(30, 5));
    expect(published.evidence?.unsaved.map((answer) => answer.position)).toEqual([stampAt(30, 5)]);
    expect(published.session.capturePending).toBe(1);
    expect(published.session.captureObservedAt).toEqual(at);
  });

  // Review 2026-09-28 (9) #4 (the reviewer's sequence, cross-repo decision 25): the evidence kept
  // one unsaved answer, and an answer nothing ordered against it replaced it. A recovery boot's
  // failure (generation 0: incomparable with everything) was erased by a delayed answer of the
  // sealed boot made before its seal, and the seal read saved again. Every answer no kept one
  // was made after is kept; a save stands only over all of them.
  it("review 9 #4 a delayed older answer never erases a recovery boot's failure nothing orders against it: the save stays revoked", async () => {
    const workspaceId = "ws-r9-incomparable";
    const sealedAt = new Date("2026-09-28T00:01:00Z");
    const at = new Date("2026-09-28T00:05:00Z");
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionExecutorEvidenceRepo;
        // Boot A seals at observation 100 (its completed final flush).
        yield* sessions.recordExecutorEvidence(workspaceId, {
          worktreeId: WORKTREE,
          launchId: "launch-a",
          saved: { workspaceId, at: sealedAt, n: 4, epoch: 2, position: stampAt(100, 4) },
        });
        // Recovery boot B, generation 0 (its count could not be persisted): a failed snapshot.
        yield* sessions.recordExecutorEvidence(workspaceId, {
          worktreeId: WORKTREE,
          launchId: "launch-a",
          unsaved: {
            workspaceId,
            at,
            words: "unreadable tree/recovery-work.txt",
            position: { ...stampAt(1, 4), bootId: "boot-b", bootGeneration: 0 },
          },
        });
        const blocked = yield* sessions.executorEvidenceOf(workspaceId);
        // A delayed answer boot A made before its seal.
        yield* sessions.recordExecutorEvidence(workspaceId, {
          worktreeId: WORKTREE,
          launchId: "launch-a",
          unsaved: { workspaceId, at, words: "1 pending", position: stampAt(90, 3) },
        });
        const after = yield* sessions.executorEvidenceOf(workspaceId);
        // A later answer of boot A still made before its seal adds nothing: boot A's 90 is kept
        // until an answer of that boot made after it replaces it.
        yield* sessions.recordExecutorEvidence(workspaceId, {
          worktreeId: WORKTREE,
          launchId: "launch-a",
          unsaved: { workspaceId, at, words: "2 pending", position: stampAt(95, 3) },
        });
        const replaced = yield* sessions.executorEvidenceOf(workspaceId);
        return { blocked, after, replaced };
      }),
    );
    const ending = (evidence: typeof result.after) =>
      executorEndOf({
        head: { kind: "final", n: 4, registeredAt: sealedAt, bulkPending: false },
        executorStartedAt: null,
        reading: { pending: null, pendingBytes: null, observedAt: null },
        finalSaved: evidence?.saved ?? null,
        unsaved: evidence?.unsaved ?? null,
        settled: true,
      });
    expect(ending(result.blocked).kind).toBe("unconfirmed");
    // Boot B's failure is still kept beside the delayed answer: the seal does not stand.
    expect(JSON.stringify(result.after?.unsaved)).toContain("boot-b");
    expect(ending(result.after).kind).toBe("unconfirmed");
    expect(JSON.stringify(result.replaced?.unsaved)).toContain("boot-b");
    expect(JSON.stringify(result.replaced?.unsaved)).toContain("2 pending");
    expect(JSON.stringify(result.replaced?.unsaved)).not.toContain("1 pending");
    expect(ending(result.replaced).kind).toBe("unconfirmed");
  });
});

/** Where executor `launch-a` (epoch 2, boot `boot-a`) made an answer: sealantd's stamp. */
const stampAt = (observation: number, headN: number) => ({
  epoch: 2,
  launchId: "launch-a",
  bootId: "boot-a",
  bootGeneration: 1,
  observation,
  headN,
});

// Review 2026-09-28 (7) #3, rows written before 0088: a session could hold an unsaved answer whose
// executor-wide write failed. Migrating fences that executor until an answer asked after it is
// published — the failure already stored on its session keeps any older save from reading saved.
describe.skipIf(postgres.skip)("migration 0088 over rows written before it", () => {
  const LEGACY_DB = `mend_capture_fence_migration_${process.pid}_${Date.now()}`;
  const legacyUrl = (() => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${LEGACY_DB}`;
    return url.toString();
  })();
  const legacy = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(PgClient.layer({ url: Redacted.make(legacyUrl) })), Effect.scoped),
    );

  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${LEGACY_DB}`);
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${LEGACY_DB} WITH (FORCE)`);
      }),
    );
  });

  it("fences every executor whose session holds an unsaved answer later than its evidence keeps", async () => {
    const fenced = await legacy(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
        for (const [name, migration] of ordered) {
          if (name.localeCompare("0088") >= 0) continue;
          yield* migration;
        }
        yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES ('p-legacy', 'web', '/store/p/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-legacy', 'p-legacy', 'wt', 'wt', 'mend/wt', 'abc')`;
        // ws-partial: the session's unsaved answer never reached the executor's evidence.
        // ws-published: it did. ws-older: the executor keeps a later one.
        for (const [id, workspace, at] of [
          ["s-partial", "ws-partial", "2026-09-28T00:02:00Z"],
          ["s-published", "ws-published", "2026-09-28T00:02:00Z"],
          ["s-older", "ws-older", "2026-09-28T00:01:00Z"],
        ] as const) {
          yield* sql`
            INSERT INTO agent_sessions (id, project_id, worktree_id, harness, worktree, branch,
                                        base_sha, base_ref, capture_unsaved_workspace_id,
                                        capture_unsaved_at, capture_unsaved_detail)
            VALUES (${id}, 'p-legacy', 'wt-legacy', 'claude', 'wt', 'mend/wt', 'abc', 'main',
                    ${workspace}, ${at}, 'unreadable tree/x')`;
        }
        yield* sql`
          INSERT INTO executor_capture_evidence (workspace_id, worktree_id, unsaved_at, unsaved_detail)
          VALUES ('ws-published', 'wt-legacy', '2026-09-28T00:02:00Z', 'unreadable tree/x'),
                 ('ws-older', 'wt-legacy', '2026-09-28T00:03:00Z', 'unreadable tree/y')`;
        const [, fence] = ordered.find(([name]) => name.startsWith("0088")) ?? [];
        if (fence === undefined) return yield* Effect.die("no 0088");
        yield* fence;
        return yield* sql<{ readonly workspace: string; readonly unpublished: boolean }>`
          SELECT workspace_id AS workspace, unpublished
            FROM executor_evidence_fences ORDER BY workspace_id`;
      }),
    );
    expect(fenced.map((row) => ({ ...row }))).toEqual([
      { workspace: "ws-partial", unpublished: true },
    ]);
  });
});

// Review 2026-09-28 (9) #4, rows written before 0090: an executor's evidence kept one unsaved
// answer in `unsaved_*`. Migrating starts its kept answers from that one.
describe.skipIf(postgres.skip)("migration 0090 over rows written before it", () => {
  const LEGACY_DB = `mend_capture_unsaved_answers_${process.pid}_${Date.now()}`;
  const legacyUrl = (() => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${LEGACY_DB}`;
    return url.toString();
  })();
  const legacyLayer = SessionReposLayer.pipe(
    Layer.provideMerge(
      MendDB.layer.pipe(Layer.provideMerge(PgClient.layer({ url: Redacted.make(legacyUrl) }))),
    ),
  );
  const legacy = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | SessionsRepo
      | SessionCaptureDrainsRepo
      | SessionLaunchRecordsRepo
      | SessionCaptureObservationsRepo
      | SessionLifecycleRepo
      | SessionExecutorsRepo
      | SessionExecutorEvidenceRepo
      | SqlClient.SqlClient
    >,
  ) => Effect.runPromise(effect.pipe(Effect.provide(legacyLayer), Effect.scoped));

  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${LEGACY_DB}`);
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${LEGACY_DB} WITH (FORCE)`);
      }),
    );
  });

  it("keeps the one unsaved answer an executor's evidence held as its first kept answer", async () => {
    const result = await legacy(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionExecutorEvidenceRepo;
        const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
        for (const [name, migration] of ordered) {
          if (name.localeCompare("0090") >= 0) continue;
          yield* migration;
        }
        yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES ('p-legacy', 'web', '/store/p/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES ('wt-legacy', 'p-legacy', 'wt', 'wt', 'mend/wt', 'abc')`;
        yield* sql`
          INSERT INTO executor_capture_evidence (workspace_id, worktree_id, unsaved_at,
                                                 unsaved_detail, unsaved_position, version)
          VALUES ('ws-unsaved', 'wt-legacy', '2026-09-28T00:02:00Z', 'unreadable tree/x',
                  ${JSON.stringify(stampAt(7, 3))}::jsonb, 3),
                 ('ws-clean', 'wt-legacy', NULL, NULL, NULL, 1)`;
        const [, migration] = ordered.find(([name]) => name.startsWith("0090")) ?? [];
        if (migration === undefined) return yield* Effect.die("no 0090");
        yield* migration;
        const unsaved = yield* sessions.executorEvidenceOf("ws-unsaved");
        const clean = yield* sessions.executorEvidenceOf("ws-clean");
        // A later answer nothing orders against it joins it; it is not replaced.
        yield* sessions.recordExecutorEvidence("ws-unsaved", {
          worktreeId: WorktreeId.make("wt-legacy"),
          launchId: null,
          unsaved: {
            workspaceId: "ws-unsaved",
            at: new Date("2026-09-28T00:03:00Z"),
            words: "incomplete · changed",
            position: { ...stampAt(1, 3), bootId: "boot-b", bootGeneration: 0 },
          },
        });
        const joined = yield* sessions.executorEvidenceOf("ws-unsaved");
        return { unsaved, clean, joined };
      }),
    );
    expect(result.unsaved?.unsaved).toEqual([
      {
        workspaceId: "ws-unsaved",
        at: new Date("2026-09-28T00:02:00Z"),
        words: "unreadable tree/x",
        position: stampAt(7, 3),
      },
    ]);
    expect(result.unsaved?.version).toBe(3);
    expect(result.clean?.unsaved).toEqual([]);
    expect(result.joined?.unsaved.map((answer) => answer.words)).toEqual([
      "unreadable tree/x",
      "incomplete · changed",
    ]);
  });
});

// SLNT-1053: a launch that gave its claimed standby up before 0223 settled saying the standby
// "may hold work not yet saved". Sessions with no drain left say what is known instead; one whose
// drain is still kept keeps its words until that drain ends the standby.
describe.skipIf(postgres.skip)("migration 0223 over sessions settled before it", () => {
  const LEGACY_DB = `mend_capture_epochs_bigint_${process.pid}_${Date.now()}`;
  const legacyUrl = (() => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${LEGACY_DB}`;
    return url.toString();
  })();
  const legacyLayer = SessionReposLayer.pipe(
    Layer.provideMerge(
      MendDB.layer.pipe(Layer.provideMerge(PgClient.layer({ url: Redacted.make(legacyUrl) }))),
    ),
  );
  const legacy = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | SessionsRepo
      | SessionCaptureDrainsRepo
      | SessionLaunchRecordsRepo
      | SessionCaptureObservationsRepo
      | SessionLifecycleRepo
      | SessionExecutorsRepo
      | SessionExecutorEvidenceRepo
      | SqlClient.SqlClient
    >,
  ) => Effect.runPromise(effect.pipe(Effect.provide(legacyLayer), Effect.scoped));

  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${LEGACY_DB}`);
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${LEGACY_DB} WITH (FORCE)`);
      }),
    );
  });

  it("restates a failed claim's words once no drain is left, and leaves a kept drain's and anyone else's", async () => {
    const oldWords =
      "saving · the claimed standby may hold work not yet saved · start again once it saves, or discard unsaved and stop";
    const result = await legacy(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
        for (const [name, migration] of ordered) {
          if (name.localeCompare("0223") >= 0) continue;
          yield* migration;
        }
        yield* sql`
          INSERT INTO projects (id, name, store_path, default_branch, organization_id)
          VALUES (${PROJECT}, 'web', '/store/p-web/repo.git', 'main',
                  (SELECT id FROM organizations LIMIT 1))`;
        yield* sql`
          INSERT INTO worktrees (id, project_id, name, directory, branch, base_sha)
          VALUES (${WORKTREE}, ${PROJECT}, 'wt-1', 'wt-1', 'mend/wt-1', 'abc')`;
        const rows = [
          { id: "s-gave-up", summary: oldWords, drain: null },
          { id: "s-kept", summary: oldWords, drain: "relaunch" },
          { id: "s-other", summary: "launch failed: setup command exited 1", drain: null },
        ] as const;
        for (const row of rows) {
          // The columns the schema had before 0223: today's repo writes columns added since.
          yield* sql`
            INSERT INTO agent_sessions (id, project_id, worktree_id, owner_user_id, harness,
                                        worktree, branch, base_sha, base_ref, status)
            VALUES (${row.id}, ${PROJECT}, ${WORKTREE}, 'alice', 'claude', 'wt-1', 'mend/wt-1',
                    'abc', 'main', 'running')`;
          yield* sql`
            UPDATE agent_sessions
               SET status = 'failed', settled_at = now(), summary = ${row.summary},
                   capture_drain = ${row.drain},
                   capture_drain_requested_at = ${row.drain === null ? null : new Date()}
             WHERE id = ${row.id}`;
        }
        const [, migration] = ordered.find(([name]) => name.startsWith("0223")) ?? [];
        if (migration === undefined) return yield* Effect.die("no 0223");
        yield* migration;
        const after = yield* sql<{ readonly id: string; readonly summary: string | null }>`
          SELECT id, summary FROM agent_sessions ORDER BY id`;
        return Object.fromEntries(after.map((row) => [row.id, row.summary]));
      }),
    );
    expect(result["s-gave-up"]).toBe(
      "launch failed: the claimed standby was not confirmed on this session's worktree · this session's command never ran in it · start the session again",
    );
    expect(result["s-kept"]).toBe(oldWords);
    expect(result["s-other"]).toBe("launch failed: setup command exited 1");
  });
});
