import {
  AgentTurnId,
  ClientMessageId,
  SealantRunId,
  SealantWorkspaceId,
  SessionId,
  SessionProcessId,
} from "@mend/domain";
import { AgentTurn, MessageInput, type SendMessageInput } from "@mend/domain/workbench";
import {
  currentSealantRequestPriority,
  facadeRequestPriority,
  SealantPlatformError,
  type SealantPlatformServices,
} from "@mend/sealant";
import { sealantPlatform, sealantPlatformFrom } from "@mend/sealant/test-client";
import { SessionCreateActions, LaunchActions, ConversationActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { describe, expect } from "vitest";

import { ProtocolHost } from "../src/protocol-host.ts";
import { ProtocolTurns } from "../src/protocol-host/turns.ts";
import { lifecycleLayer, seedStoppedBeforeRestart } from "./engine/capture-fixture.ts";
import {
  conversationStubLayer,
  protocolHostStubLayer,
  protocolTurnsStubLayer,
  recordingProtocolHostLayer,
  sealantLaunchLayer,
  setup,
  withEngineEffect,
} from "./engine/fixture.ts";
import { makeSteerStore } from "./support/steer-store.ts";

const exhausted = () =>
  new SealantPlatformError({
    code: "BudgetExceededError",
    status: 429,
    message: "normal owner allowance exhausted",
    cause: null,
  });
/** sealant's reserve: only an interactive request gets through once the normal allowance is spent. */
const reserve = Effect.flatMap(currentSealantRequestPriority, (priority) =>
  priority === "interactive" ? Effect.void : Effect.fail(exhausted()),
);

/** The priority a facade request goes at: its provider asked now, else the level in context. */
const facadePriorityNow = Effect.map(facadeRequestPriority, (source) =>
  typeof source === "function" ? source() : (source ?? "normal"),
);

describe("person workflows with normal owner allowance exhausted", () => {
  it.effect(
    "record supervision follows its hosted turn across active, idle, follow-up and Stop",
    () => {
      const readings: string[] = [];
      const release = Array.from({ length: 4 }, () => Deferred.makeUnsafe<void>());
      const observed = Array.from({ length: 4 }, () => Deferred.makeUnsafe<void>());
      let active: "normal" | "interactive" = "interactive";
      const platform = lifecycleLayer([], {
        captureOps: {
          record: () =>
            Stream.fromEffect(
              Effect.gen(function* () {
                for (const [index, gate] of release.entries()) {
                  yield* Deferred.await(gate);
                  // The decoded record is read on a facade, which asks the provider each request.
                  readings.push(yield* facadePriorityNow);
                  const ready = observed[index];
                  if (ready !== undefined) yield* Deferred.succeed(ready, undefined);
                }
                yield* Effect.never;
              }),
            ).pipe(Stream.drain),
        },
      });
      const hosted = Layer.effect(
        ProtocolHost,
        Effect.map(ProtocolHost, (original) => ({
          ...original,
          requestPriority: () => active,
          detach: () =>
            Effect.sync(() => {
              active = "normal";
            }),
          // A Stop detaches once its close is observed, as the host does.
          detachAfter: <A, E, R>(
            _processId: SessionProcessId,
            stop: Effect.Effect<A, E, R>,
            stopped: (result: A) => boolean,
          ) =>
            stop.pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  if (stopped(result)) active = "normal";
                }),
              ),
            ),
        })),
      ).pipe(Layer.provide(recordingProtocolHostLayer([], [])));
      return withEngineEffect(
        (world, tmp) =>
          Effect.gen(function* () {
            const project = yield* setup(tmp, world);
            const sessionCreateActions = yield* SessionCreateActions;
            const launchActions = yield* LaunchActions;
            const session = yield* sessionCreateActions.provision({
              projectId: project.id,
              harness: "codex",
              label: null,
              name: null,
              ownerUserId: "user-fixture",
              start: { kind: "base", base: null },
            });
            yield* launchActions.launchProtocol(
              session.id,
              { mode: "protocol", permissionMode: "bypass" },
              "user-fixture",
            );
            const read = (index: number) =>
              Effect.gen(function* () {
                const gate = release[index];
                const ready = observed[index];
                if (gate === undefined || ready === undefined)
                  return yield* Effect.die("missing record gate");
                yield* Deferred.succeed(gate, undefined);
                yield* Deferred.await(ready);
              });
            yield* read(0);
            active = "normal";
            yield* read(1);
            active = "interactive";
            yield* read(2);
            yield* launchActions.stop(session.id);
            yield* read(3);
            expect(readings).toEqual(["interactive", "normal", "interactive", "normal"]);
          }),
        { sealantLayer: platform, protocolHostLayer: hosted },
      );
    },
  );

  it.effect(
    "Stop closes the process at the person's priority; concurrent reads remain refused",
    () => {
      let spent = false;
      const closed: string[] = [];
      const base = sealantLaunchLayer([]);
      const platform = sealantPlatformFrom(
        Effect.map(sealantPlatform, (client) => ({
          ...client,
          workspaceStatus: (id) =>
            Effect.suspend(() => (spent ? reserve : Effect.void)).pipe(
              Effect.andThen(client.workspaceStatus(id)),
            ),
          closeSession: (workspaceId, id) =>
            Effect.suspend(() => (spent ? reserve : Effect.void)).pipe(
              Effect.andThen(client.closeSession(workspaceId, id)),
              Effect.tap(() => Effect.sync(() => closed.push(id))),
            ),
        })),
      ).pipe(Layer.provide(base));
      return withEngineEffect(
        (world, tmp) =>
          Effect.gen(function* () {
            const project = yield* setup(tmp, world);
            const sessionCreateActions = yield* SessionCreateActions;
            const launchActions = yield* LaunchActions;
            const { detach } = yield* LaunchActions;
            const session = yield* sessionCreateActions.provision({
              projectId: project.id,
              harness: "shell",
              label: null,
              name: null,
              ownerUserId: "user-fixture",
              start: { kind: "base", base: null },
            });
            yield* launchActions.launch(session.id, ["bash"]);
            const process = [...world.processes.values()].find(
              (row) => row.sessionId === session.id && row.exitedAt === null,
            );
            if (process === undefined) return yield* Effect.die("missing live process");
            spent = true;
            const background = yield* detach(platformRead(platform));
            yield* launchActions.stop(session.id);
            expect((yield* Fiber.join(background))._tag).toBe("Failure");
            expect(closed).toContain(process.sealantSessionId);
            expect(world.processes.get(process.id)?.status).toBe("stopped");
            expect(world.processes.get(process.id)?.exitedAt).not.toBeNull();
            expect(world.sessions.get(session.id)?.status).toBe("stopped");
          }),
        { sealantLayer: platform },
      );
    },
  );

  it.effect(
    "send delivers once, steer and interrupt reach the provider, and its record stream stays normal",
    () => {
      const sessionId = SessionId.make("priority-message");
      const processId = SessionProcessId.make("priority-process");
      const turn = new AgentTurn({
        id: AgentTurnId.make("priority-turn"),
        sessionId,
        processId,
        ordinal: 0,
        author: "user-fixture",
        input: "first",
        status: "running",
        providerTurnId: "provider-turn",
        error: null,
        usage: null,
        createdAt: new Date(),
        startedAt: new Date(),
        endedAt: null,
      });
      const store = makeSteerStore(new Map([[turn.id, turn]]));
      const delivered: string[] = [];
      const streamPriorities: string[] = [];
      const opened = Deferred.makeUnsafe<void>();
      const reconnect = Deferred.makeUnsafe<void>();
      const reconnected = Deferred.makeUnsafe<void>();
      // What reaches the provider goes at the priority of the fiber that sends it.
      const deliver = (words: string) =>
        reserve.pipe(Effect.andThen(Effect.sync(() => delivered.push(words))), Effect.asVoid);
      let startRecord: Effect.Effect<void> = Effect.void;
      const turnsOverHost = Layer.effect(
        ProtocolTurns,
        Effect.map(ProtocolTurns, (original) => ({
          ...original,
          sendMessage: (input: SendMessageInput) =>
            Effect.gen(function* () {
              yield* reserve;
              yield* startRecord;
              const admitted = yield* store.admissions.admitTurnMessage(
                input,
                processId,
                "queue-requested",
              );
              if (admitted._tag === "Created") yield* deliver(input.input);
              return admitted.result;
            }).pipe(Effect.orDie),
          steerTurn: (input) =>
            Effect.gen(function* () {
              yield* reserve;
              yield* deliver("steer");
              return (yield* store.steers.admitTurnSteer({
                turnId: input.turnId,
                author: input.sender,
                input: input.input,
                clientSteerId: null,
              })).steer;
            }).pipe(Effect.orDie),
          interruptTurn: () => deliver("interrupt").pipe(Effect.orDie),
        })),
      ).pipe(Layer.provide(protocolTurnsStubLayer));
      const host = Layer.merge(protocolHostStubLayer, turnsOverHost);
      return withEngineEffect(
        (world, tmp) =>
          Effect.gen(function* () {
            seedStoppedBeforeRestart(world, tmp, {
              sessionId,
              workspaceId: SealantWorkspaceId.make("priority-workspace"),
              runId: SealantRunId.make("priority-run"),
              processLive: false,
            });
            const { detach } = yield* LaunchActions;
            const conversationActions = yield* ConversationActions;
            const request: SendMessageInput = {
              sessionId,
              sender: "user-fixture",
              input: MessageInput.make("follow-up"),
              clientMessageId: ClientMessageId.make(crypto.randomUUID()),
              intent: "queue",
            };
            startRecord = detach(
              Stream.runDrain(
                Stream.fromEffect(
                  Effect.gen(function* () {
                    streamPriorities.push(yield* currentSealantRequestPriority);
                    yield* Deferred.succeed(opened, undefined);
                    yield* Deferred.await(reconnect);
                    streamPriorities.push(yield* currentSealantRequestPriority);
                    yield* Deferred.succeed(reconnected, undefined);
                  }),
                ),
              ),
            ).pipe(Effect.asVoid);
            const first = yield* conversationActions.sendMessage(request);
            const replay = yield* conversationActions.sendMessage(request);
            expect(replay.messageId).toBe(first.messageId);
            yield* conversationActions.interruptTurn(turn.id);
            const steered = yield* conversationActions.steerTurn({
              turnId: turn.id,
              sender: "user-fixture",
              input: "steer",
              clientSteerId: null,
            });
            expect(steered.input).toBe("steer");
            expect(delivered).toEqual(["follow-up", "interrupt", "steer"]);
            yield* Deferred.await(opened);
            yield* Deferred.succeed(reconnect, undefined);
            yield* Deferred.await(reconnected);
            expect(streamPriorities).toEqual(["normal", "normal"]);
          }),
        {
          conversationLayer: conversationStubLayer({
            ...store,
            turns: {
              ...store.turns,
              byTurnId: (id) => Effect.succeed(id === turn.id ? turn : null),
              openTurns: () => Effect.succeed([turn]),
            },
          }),
          protocolHostLayer: host,
        },
      );
    },
  );
});

const platformRead = (platform: Layer.Layer<SealantPlatformServices>) =>
  Effect.flatMap(sealantPlatform, (client) => client.workspaceStatus("workspace-1")).pipe(
    Effect.result,
    Effect.provide(platform),
  );
