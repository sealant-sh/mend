import {
  type BusSignal,
  MendPointer,
  ConversationTurnsRepo,
  ConversationRequestsRepo,
  ConversationItemsRepo,
  AuditEventsRepo,
  ChangeLandingsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionNotFoundError,
  SessionsRepo,
  SessionListsRepo,
  SettingsRepo,
  SlackInstallsRepo,
  SlackThreadsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  type NewAuditEvent,
  LinearRepo,
  ProjectSettingsRepo,
} from "@mend/db";
import { oneCheckout, repositoryOf } from "@mend/db/testing";
import {
  AgentTurnId,
  ChangeId,
  ChangeLandingId,
  CheckpointId,
  defaultSettings,
  OrganizationId,
  ProjectId,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { AgentTurn, Change, ChangeLanding, Project, Worktree } from "@mend/domain/workbench";
import { RequestIntentReader } from "@mend/inference";
import { Landing, type LandInput, LandingPullRequests } from "@mend/landing";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import {
  WorkspaceGitHooks,
  WorktreeReads,
  WORKTREE_STAMP,
  ChangeActions,
  LaunchActions,
} from "@mend/sessions";
import { AgentBridge, makeSourcePolicy, MendKeys, SourcePolicy } from "@mend/store";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";
import { describe, expect, it } from "vitest";

import { makeProject, makeSession } from "../test/support/tenancy-harness.ts";
import { ProjectAccess } from "./access.ts";
import { automaticLanding } from "./automatic-landing.ts";
import { OwnerLanding } from "./owner-landing.ts";

const BASE = Sha.make("a".repeat(40));
const unused = (): never => {
  throw new Error("unused automatic-landing fixture capability");
};
const makeSlot = (name: string) => {
  const now = new Date();
  const sessionId = SessionId.make(`session-${name}`);
  const projectId = ProjectId.make(`project-${name}`);
  const worktreeId = WorktreeId.make(`worktree-${name}`);
  const owner = `owner-${name}`;
  const session = makeSession(sessionId, projectId, worktreeId, owner);
  const project = new Project({
    ...makeProject({
      id: projectId,
      organizationId: OrganizationId.make(`org-${name}`),
      visibility: "shared",
      createdByUserId: owner,
      storePath: `/owned-fixture/${name}/repo.git`,
    }),
    originUrl: "git@github.com:fixture/project.git",
    autoLand: "on",
  });
  const worktree = new Worktree({
    id: worktreeId,
    projectId,
    name,
    directory: name,
    branch: `mend/${name}`,
    baseSha: BASE,
    baseRef: "main",
    handoff: null,
    createdAt: now,
    updatedAt: now,
  });
  const change = new Change({
    id: ChangeId.make(`change-${name}`),
    projectId,
    worktreeId,
    sessionId,
    branch: worktree.branch,
    baseSha: BASE,
    headSha: null,
    createdAt: now,
    updatedAt: now,
  });
  let turn = new AgentTurn({
    id: AgentTurnId.make(`turn-${name}`),
    sessionId,
    processId: SessionProcessId.make(`process-${name}`),
    ordinal: 0,
    author: owner,
    origin: "request",
    input: `fix ${name}`,
    status: "completed",
    providerTurnId: null,
    error: null,
    usage: null,
    intent: "change",
    intentSource: "read",
    createdAt: now,
    startedAt: now,
    endedAt: now,
  });
  return {
    session,
    project,
    worktree,
    change,
    owner,
    turn: () => turn,
    replace: (next: AgentTurn) => {
      turn = next;
    },
  };
};
type Slot = ReturnType<typeof makeSlot>;
interface SignalRecord {
  readonly signal: BusSignal;
  readonly handled: Deferred.Deferred<void>;
}
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(MendPointer));
interface Events {
  readonly records: Queue.Queue<SignalRecord>;
  readonly ready: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  readonly stream: Stream.Stream<BusSignal>;
  readonly publish: (payload: string) => Effect.Effect<void, Cause.TimeoutError>;
  readonly resync: Effect.Effect<void, Cause.TimeoutError>;
}
/**
 * The worker's subscription to the events bus, one signal per pull: the next pull acknowledges
 * the one before, so `publish` and `resync` return once the worker has handled theirs. A payload
 * the bus could not decode never reaches a subscriber, so it is dropped here as the bus drops it.
 */
const makeEvents: Effect.Effect<Events> = Effect.gen(function* () {
  const records = yield* Queue.unbounded<SignalRecord>();
  const ready = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const stream: Stream.Stream<BusSignal> = Stream.fromPull(
    Effect.sync(() => {
      let previous: Deferred.Deferred<void> | undefined;
      return Effect.gen(function* () {
        yield* Deferred.succeed(ready, undefined);
        if (previous !== undefined) yield* Deferred.succeed(previous, undefined);
        const record = yield* Queue.take(records);
        previous = record.handled;
        return [record.signal] as const;
      });
    }),
  ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
  const offer = (signal: BusSignal) =>
    Effect.gen(function* () {
      const handled = yield* Deferred.make<void>();
      yield* Queue.offer(records, { signal, handled });
      yield* Deferred.await(handled);
    }).pipe(Effect.timeout("2 seconds"));
  const publish = (payload: string) =>
    Option.match(decodeEvent(payload), {
      onNone: () => Effect.void,
      onSome: (event) => offer({ kind: "event", seq: 0, event, payload }),
    });
  return {
    records,
    ready,
    closed,
    stream,
    publish,
    resync: offer({ kind: "resync", seq: 0, reason: "listen-resumed" }),
  };
});
const makeWorld = Effect.fn(function* (events: Events, startup: boolean) {
  const a = makeSlot("a");
  const b = makeSlot("b");
  const slots = [a, b];
  const decisions = yield* Queue.unbounded<AgentTurn>();
  const reads = yield* Queue.unbounded<SessionId>();
  const flushStarted = yield* Deferred.make<void>();
  const flushRelease = yield* Deferred.make<void>();
  let flushExit: Exit.Exit<void> | undefined;
  const claimed = new Set<string>();
  const counts = new Map<SessionId, number>();
  const lands: Array<LandInput> = [];
  const audits: Array<NewAuditEvent> = [];
  const logs: Array<string> = [];
  let holdA = false;
  let failA = false;
  // What `sessions.listActive` answers: session a at startup, or once its turn ended unheard.
  let activeA = startup;
  const bySession = (id: SessionId) => slots.find((slot) => slot.session.id === id);
  const dependencies = Layer.mergeAll(
    Logger.layer([
      Logger.make((options) => {
        logs.push(String(options.message));
      }),
    ]),
    Layer.mergeAll(
      Layer.mock(ConversationTurnsRepo, {
        listTurns: (id) =>
          Effect.gen(function* () {
            counts.set(id, (counts.get(id) ?? 0) + 1);
            yield* Queue.offer(reads, id);
            if (failA && id === a.session.id) return yield* Effect.die("owned session read failed");
            const slot = bySession(id);
            return slot === undefined ? [] : [slot.turn()];
          }),
        claimTurnLanding: (id) =>
          Effect.sync(() => {
            const slot = slots.find((candidate) => candidate.turn().id === id);
            if (slot === undefined || claimed.has(id) || slot.turn().landing !== null) return null;
            claimed.add(id);
            return slot.turn();
          }),
        decideTurnLanding: (id, landing, landingId) =>
          Effect.gen(function* () {
            const slot = slots.find((candidate) => candidate.turn().id === id);
            if (slot === undefined) return yield* Effect.die("unknown fixture turn");
            const next = new AgentTurn({ ...slot.turn(), landing, landingId });
            slot.replace(next);
            yield* Queue.offer(decisions, next);
            return next;
          }),
      }),
      Layer.mock(ConversationRequestsRepo, {
        hasPendingRequests: () => Effect.succeed(false),
      }),
      Layer.mock(ConversationItemsRepo, {
        turnItems: () => Effect.succeed([]),
      }),
    ),
    Layer.mergeAll(
      Layer.mock(SessionsRepo, {
        byId: (id) => {
          const slot = bySession(id);
          return slot === undefined
            ? Effect.fail(new SessionNotFoundError({ sessionId: id }))
            : Effect.succeed(slot.session);
        },
      }),
      Layer.mock(SessionListsRepo, {
        listActive: () => Effect.sync(() => (activeA ? [a.session] : [])),
        listForWorktree: (id) =>
          Effect.succeed(
            slots.filter((slot) => slot.worktree.id === id).map((slot) => slot.session),
          ),
      }),
    ),
    // Only the owner's landing asks, with the project it was given.
    Layer.mock(ProjectRepositories, {
      ofProject: (project) =>
        project instanceof Project ? Effect.succeed(repositoryOf(project)) : Effect.die("unread"),
    }),
    Layer.mock(ProjectsRepo, {
      byId: (id) =>
        Effect.sync(() => {
          const slot = slots.find((candidate) => candidate.project.id === id);
          if (slot === undefined) return unused();
          return slot.project;
        }),
    }),
    Layer.mock(SettingsRepo, { forPerson: () => Effect.succeed(defaultSettings) }),
    Layer.mock(WorktreesRepo, {
      byId: (id) =>
        Effect.sync(() => {
          const slot = slots.find((candidate) => candidate.worktree.id === id);
          if (slot === undefined) return unused();
          return slot.worktree;
        }),
      checkoutsOf: (id) =>
        Effect.sync(() => {
          const slot = slots.find((candidate) => candidate.worktree.id === id);
          if (slot === undefined) return unused();
          return oneCheckout(slot.worktree);
        }),
      changeOwnerOf: (id) =>
        Effect.succeed(slots.find((slot) => slot.worktree.id === id)?.session.ownerUserId ?? null),
    }),
    Layer.mock(WorktreeChangesRepo, {
      acrossWorktree: (id) =>
        Effect.succeed(
          slots
            .filter((slot) => slot.worktree.id === id)
            .map((slot) => ({
              change: slot.change,
              repositoryId: repositoryOf(slot.project).id,
              name: null,
              baseRef: null,
            })),
        ),
    }),
    // A worktree of one repository names no sibling and no issue.
    Layer.mock(LandingPullRequests, {}),
    Layer.mock(LinearRepo, {}),
    Layer.mock(ProjectSettingsRepo, {}),
    Layer.mock(ChangeLandingsRepo, { listForChange: () => Effect.succeed([]) }),
    Layer.mock(SlackThreadsRepo, {}),
    Layer.mock(SlackInstallsRepo, {}),
    Layer.mock(RequestIntentReader, {}),
    Layer.mock(WorkspaceGitHooks, {}),
    Layer.mock(WorktreeReads, {
      changedFiles: (projectId, worktreeId, base) =>
        Effect.sync(() => {
          expect(
            slots.some((slot) => slot.project.id === projectId && slot.worktree.id === worktreeId),
          ).toBe(true);
          expect(base).toBe(BASE);
          return {
            stamp: WORKTREE_STAMP,
            value: [{ path: "changed.ts", additions: 1, deletions: 0 }],
          };
        }),
    }),
    Layer.mergeAll(
      Layer.mock(LaunchActions, {
        launchUnderWay: () => false,
      }),
      Layer.mock(ChangeActions, {
        flushCaptures: (id) =>
          Effect.gen(function* () {
            if (id === a.session.id && holdA) {
              yield* Effect.gen(function* () {
                yield* Deferred.succeed(flushStarted, undefined);
                yield* Deferred.await(flushRelease);
              }).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    flushExit = exit;
                  }),
                ),
              );
            }
            return "flushed" as const;
          }),
      }),
    ),
    Layer.mock(Landing, {
      land: (input) =>
        Effect.sync(() => {
          lands.push(input);
          const slot = bySession(input.sessionId);
          if (slot === undefined) return unused();
          return {
            landing: new ChangeLanding({
              id: ChangeLandingId.make(`landing-${slot.owner}`),
              changeId: slot.change.id,
              sessionId: slot.session.id,
              projectId: slot.project.id,
              checkpointId: CheckpointId.make(`checkpoint-${slot.owner}`),
              checkpointRef: `refs/mend/${slot.owner}`,
              checkpointSha: BASE,
              commitSha: null,
              remoteBranch: slot.worktree.branch,
              pushedSha: BASE,
              trigger: "automatic",
              pullRequest: null,
              outcome: "pushed",
              message: null,
              userId: slot.owner,
              createdAt: new Date(),
            }),
            pullRequest: { _tag: "off" as const },
            moment: null,
            siblings: [],
          };
        }),
    }),
    Layer.mock(AuditEventsRepo, {
      record: (event) =>
        Effect.sync(() => {
          audits.push(event);
        }),
    }),
    Layer.mock(ProjectAccess, { isOperator: () => Effect.succeed(false) }),
    // Recording Landing does not run its deferred Git environment or contact a remote.
    Layer.succeed(
      SourcePolicy,
      makeSourcePolicy({ profile: "operator", allowedHosts: [], resolve: async () => [] }),
    ),
    Layer.mock(MendKeys, {}),
    Layer.mock(AgentBridge, { socketPath: () => "/unused/agent.sock" }),
    Layer.succeed(NetworkConfig, makePublicNetwork(PublicOrigin.make("https://owned.invalid"), [])),
  );
  const layer = Layer.effectDiscard(automaticLanding(events.stream)).pipe(
    Layer.provide(OwnerLanding.layer.pipe(Layer.provideMerge(dependencies))),
  );
  return {
    a,
    b,
    decisions,
    reads,
    flushStarted,
    flushRelease,
    flushExit: () => flushExit,
    counts,
    lands,
    audits,
    logs,
    layer,
    hold: () => {
      holdA = true;
    },
    fail: () => {
      failA = true;
    },
    /** Session a's turn ended while nothing was listening: only a sweep finds it. */
    endedUnheard: () => {
      activeA = true;
    },
    publish: (slot: Slot) =>
      events.publish(
        JSON.stringify({
          type: "agent-conversation",
          sessionId: slot.session.id,
          projectId: slot.project.id,
        }),
      ),
  };
});
type World = Effect.Success<ReturnType<typeof makeWorld>>;
const withWorld = <E>(
  startup: boolean,
  work: (world: World, events: Events) => Effect.Effect<void, E>,
  after?: (world: World) => void,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents;
        yield* Effect.addFinalizer(() => Queue.shutdown(events.records));
        const world = yield* makeWorld(events, startup);
        yield* Effect.addFinalizer(() => Deferred.succeed(world.flushRelease, undefined));
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(world.layer);
            yield* Deferred.await(events.ready).pipe(Effect.timeout("2 seconds"));
            yield* work(world, events);
          }),
        );
        expect(Deferred.isDoneUnsafe(events.closed)).toBe(true);
        after?.(world);
      }),
    ),
  );
const nextDecision = (world: World) =>
  Queue.take(world.decisions).pipe(Effect.timeout("2 seconds"));

describe("AutomaticLandingLayer scoped event worker", () => {
  it("coalesces a burst for one held session while another lands independently", () =>
    withWorld(
      false,
      (world) =>
        Effect.gen(function* () {
          world.hold();
          yield* world.publish(world.a);
          yield* Deferred.await(world.flushStarted).pipe(Effect.timeout("2 seconds"));
          for (let index = 0; index < 4; index++) yield* world.publish(world.a);
          expect(world.counts.get(world.a.session.id)).toBe(1);
          yield* world.publish(world.b);
          expect((yield* nextDecision(world)).sessionId).toBe(world.b.session.id);
          expect(world.lands.map((input) => [input.sessionId, input.actorUserId])).toEqual([
            [world.b.session.id, "owner-b"],
          ]);
          yield* Deferred.succeed(world.flushRelease, undefined);
          expect((yield* nextDecision(world)).sessionId).toBe(world.a.session.id);
          // The third read is the coalesced look after the initial and post-flush reads.
          let reads = 0;
          while (reads < 3)
            if (
              (yield* Queue.take(world.reads).pipe(Effect.timeout("2 seconds"))) ===
              world.a.session.id
            )
              reads++;
        }),
      (world) => {
        expect(world.counts.get(world.a.session.id)).toBe(3);
        expect(world.lands.map((input) => [input.sessionId, input.actorUserId])).toEqual([
          [world.b.session.id, "owner-b"],
          [world.a.session.id, "owner-a"],
        ]);
        expect(world.audits.map((event) => [event.actorUserId, event.subjectId])).toEqual([
          ["owner-b", world.b.change.id],
          ["owner-a", world.a.change.id],
        ]);
      },
    ));

  it("sweeps an already ended fresh turn at startup and never lands it twice", () =>
    withWorld(
      true,
      (world) =>
        Effect.gen(function* () {
          expect((yield* nextDecision(world)).landing).toBe("attempted");
          yield* world.publish(world.a);
          expect(world.lands).toHaveLength(1);
          expect(world.a.turn()).toMatchObject({
            landing: "attempted",
            landingId: "landing-owner-a",
          });
        }),
      (world) => expect(world.lands).toHaveLength(1),
    ));

  it("ignores unrelated events before handling a valid turn event", () =>
    withWorld(false, (world, events) =>
      Effect.gen(function* () {
        yield* events.publish(JSON.stringify({ type: "project", projectId: world.a.project.id }));
        expect(world.counts.size).toBe(0);
        yield* world.publish(world.a);
        expect((yield* nextDecision(world)).sessionId).toBe(world.a.session.id);
        expect(world.lands).toHaveLength(1);
      }),
    ));

  it("isolates a failed session look while another session still lands", () =>
    withWorld(false, (world) =>
      Effect.gen(function* () {
        world.fail();
        yield* world.publish(world.a);
        yield* world.publish(world.b);
        expect((yield* nextDecision(world)).sessionId).toBe(world.b.session.id);
        expect(world.logs.some((line) => line.includes("session look failed"))).toBe(true);
        expect(world.lands.map((input) => input.sessionId)).toEqual([world.b.session.id]);
      }),
    ));

  it("interrupts owned pending capture work when the worker scope closes", () =>
    withWorld(
      false,
      (world) =>
        Effect.gen(function* () {
          world.hold();
          yield* world.publish(world.a);
          yield* Deferred.await(world.flushStarted).pipe(Effect.timeout("2 seconds"));
          expect(world.lands).toEqual([]);
        }),
      (world) => {
        const exit = world.flushExit();
        expect(exit).toBeDefined();
        expect(
          exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
        ).toBe(true);
        expect(world.lands).toEqual([]);
      },
    ));

  it("sweeps again on a resync, landing a turn that ended unheard, and keeps hearing events", () =>
    withWorld(
      false,
      (world, events) =>
        Effect.gen(function* () {
          // The bus lost its LISTEN while a's turn ended: the event naming it reached nobody.
          world.endedUnheard();
          yield* events.resync;
          expect((yield* nextDecision(world)).sessionId).toBe(world.a.session.id);
          // The bus listens again: the next event is heard as ever.
          yield* world.publish(world.b);
          expect((yield* nextDecision(world)).sessionId).toBe(world.b.session.id);
        }),
      (world) =>
        expect(world.lands.map((input) => input.sessionId)).toEqual([
          world.a.session.id,
          world.b.session.id,
        ]),
    ));
});
