import { makeHarnessLayoutsMemoryState } from "@mend/db";
import {
  SessionMessageId,
  AgentTurnId,
  AgentTurnSteerId,
  SealantRunId,
  SealantWorkspaceId,
  SessionId,
  SessionProcessId,
} from "@mend/domain";
import {
  MessageInput,
  messageOutcome,
  AgentTurn,
  AgentTurnSteer,
  Session,
} from "@mend/domain/workbench";
import { ConversationActions } from "@mend/sessions";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vitest";

import { ProtocolHost } from "../src/protocol-host.ts";
import { ProtocolTurns } from "../src/protocol-host/turns.ts";
import type { SteerTurnInput } from "../src/protocol-steer.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import { seedStoppedBeforeRestart } from "./engine/capture-fixture.ts";
import { conversationStubLayer, withEngineEffect } from "./engine/fixture.ts";
import { MARIA, personPlatform } from "./engine/person-fixture.ts";

describe("SessionEngine turn selection", () => {
  it.effect.each([
    { harness: "codex", model: "gpt-6-astra", effort: "high", interactionMode: "plan" },
    { harness: "codex", model: null, effort: null, interactionMode: "default" },
  ] as const)("admits the caller's selection %j through the public engine", (selection) => {
    const sessionId = SessionId.make("session-selection");
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          seedStoppedBeforeRestart(world, tmp, {
            sessionId,
            workspaceId: SealantWorkspaceId.make("workspace-selection"),
            runId: SealantRunId.make("run-selection"),
            processLive: false,
          });
          const conversationActions = yield* ConversationActions;
          const turn = yield* conversationActions.submitTurn(
            sessionId,
            "next message",
            null,
            selection,
          );
          expect(turn.selection).toEqual(selection);
        }),
      {
        protocolHostLayer: Layer.mergeAll(
          Layer.mock(ProtocolHost, { requestPriority: () => "normal" }),
          Layer.mock(ProtocolTurns, {
            submitTurn: (id, input, author, _correlation, admitted) =>
              Effect.succeed(
                new AgentTurn({
                  id: AgentTurnId.make("turn-selection"),
                  sessionId: id,
                  processId: SessionProcessId.make("process-selection"),
                  ordinal: 0,
                  author,
                  input,
                  selection: admitted ?? null,
                  status: "queued",
                  providerTurnId: null,
                  error: null,
                  usage: null,
                  createdAt: new Date(),
                  startedAt: null,
                  endedAt: null,
                }),
              ),
          }),
        ),
      },
    );
  });
});

describe.each(["steer", "message"] as const)("SessionEngine %s admission", (via) => {
  it.effect.each(["allowed", "retiring", "control-off", "login-missing"] as const)(
    "%s keeps the sender's existing payer",
    (condition) => {
      const sessionId = SessionId.make("session-steer");
      const workspaceId = SealantWorkspaceId.make("workspace-steer");
      const state = makeHarnessLayoutsMemoryState();
      const selection = {
        harness: "codex",
        model: "next-model",
        effort: "high",
        interactionMode: "plan",
      } as const;
      const sent: Array<SteerTurnInput> = [];
      const loginReads: Array<string> = [];
      const turn = new AgentTurn({
        id: AgentTurnId.make("turn-steer"),
        sessionId,
        processId: SessionProcessId.make("agent-boot"),
        ordinal: 0,
        author: MARIA,
        billedUserId: MARIA,
        billedAccountId: "existing-login",
        billedAccountName: "Existing login",
        input: "start",
        status: "running",
        providerTurnId: "native",
        error: null,
        usage: null,
        createdAt: new Date(),
        startedAt: new Date(),
        endedAt: null,
      });
      const receipt = new AgentTurnSteer({
        id: AgentTurnSteerId.make("d662262a-b147-4f97-a8e5-c225f0a41502"),
        sessionId,
        processId: turn.processId,
        turnId: turn.id,
        ordinal: 0,
        author: MARIA,
        input: "  keep this\n",
        delivery: { _tag: "Accepted", evidence: "provider-acknowledged" },
        clientSteerId: null,
        queuedTurnId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return withEngineEffect(
        (world, tmp) =>
          Effect.gen(function* () {
            seedStoppedBeforeRestart(world, tmp, {
              sessionId,
              workspaceId,
              runId: SealantRunId.make("run-steer"),
              processLive: false,
            });
            const session = world.sessions.get(sessionId);
            if (session === undefined) return yield* Effect.die("missing session");
            world.sessions.set(
              sessionId,
              new Session({
                ...session,
                sharedControlEnabledAt: condition === "control-off" ? null : new Date(),
              }),
            );
            if (condition === "retiring")
              state.retirements.set(workspaceId, {
                workspaceId,
                sessionId,
                worktreeId: session.worktreeId,
                launcher: session.ownerUserId,
                state: "retiring",
                preRelease: false,
                stops: [],
                reason: null,
                checkedAt: null,
                restart: [],
                updatedAt: new Date(),
              });
            const conversationActions = yield* ConversationActions;
            const input = { turnId: turn.id, sender: MARIA, input: receipt.input, selection };
            const result = yield* via === "steer"
              ? conversationActions.steerTurn(input).pipe(Effect.result)
              : conversationActions
                  .sendMessage({
                    sessionId,
                    sender: MARIA,
                    input: MessageInput.make(receipt.input),
                    clientMessageId: null,
                    intent: "default",
                    selection,
                  })
                  .pipe(
                    Effect.map((message) => (message._tag === "Steer" ? message.steer : null)),
                    Effect.result,
                  );
            if (condition === "allowed") {
              expect(result._tag).toBe("Success");
              if (result._tag === "Success") expect(result.success).toEqual(receipt);
              expect(sent).toEqual([input]);
            } else {
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "SessionTurnRefusedError" },
              });
              expect(sent).toEqual([]);
            }
            expect(loginReads).toEqual(
              condition === "allowed" || condition === "login-missing" ? [MARIA] : [],
            );
            expect(turn.billedAccountId).toBe("existing-login");
          }),
        {
          captured: makeMemoryCaptureStore(),
          prepareWorld: (world) => world.members.set(MARIA, "member"),
          conversationLayer: conversationStubLayer({
            turns: {
              openTurns: () => Effect.succeed([turn]),
              byTurnId: (id) => Effect.succeed(id === turn.id ? turn : null),
            },
          }),
          protocolHostLayer: Layer.mergeAll(
            Layer.succeed(ProtocolHost, {
              detachAfter: (_processId, stop) => stop,
              attach: () => Effect.void,
              rehydrate: () => Effect.void,
              detach: () => Effect.void,
              has: () => Effect.succeed(true),
              requestPriority: () => "normal",
              quiescence: () => Effect.succeed(null),
              awaitQuiescent: () => Effect.void,
              endWork: () => Effect.void,
              detachForHandOver: () => Effect.void,
            }),
            Layer.succeed(ProtocolTurns, {
              submitTurn: () => Effect.die("not in test"),
              sendMessage: (input, choice) =>
                Effect.sync(() => {
                  if (choice._tag !== "Steer") throw new Error("expected steer");
                  sent.push({
                    turnId: choice.turnId,
                    sender: input.sender,
                    input: input.input,
                    ...(input.selection === undefined ? {} : { selection: input.selection }),
                  });
                  return messageOutcome(
                    {
                      _tag: "Steer",
                      messageId: SessionMessageId.make(crypto.randomUUID()),
                      steer: receipt,
                    },
                    null,
                  );
                }),
              steerTurn: (input) =>
                Effect.sync(() => {
                  sent.push(input);
                  return receipt;
                }),
              interruptTurn: () => Effect.void,
              askPerson: () => Effect.die("not in test"),
              respondRequest: () => Effect.die("not in test"),
            }),
          ),
          harnessLayout: {
            flag: "person",
            state,
            platform: personPlatform([], { person: true }, undefined, (accountId) => {
              loginReads.push(accountId);
              return condition === "login-missing" ? { _tag: "missing" } : { _tag: "active" };
            }),
          },
        },
      );
    },
  );
});
