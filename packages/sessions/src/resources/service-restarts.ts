import { ServicesRepo, SessionProcessesRepo, SessionListsRepo } from "@mend/db";
import type { SessionId, SessionProcessId, WorktreeId } from "@mend/domain";
import {
  LIVE_PROCESS_STATUSES,
  isAgentProcessKind,
  MessageInput,
  type ResourceServiceRestart,
} from "@mend/domain/workbench";
import { Cause, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { ConversationActions } from "../engine/actions/conversation-actions.ts";
import { ServiceActions } from "../engine/actions/service-actions.ts";

/**
 * Restarts the Services running in a worktree, so they open again with its resources' current env
 * (ADR 0019, story 3: a switch restarts the worktree's Services). `Resources` asks it, and never
 * the engine itself.
 */
export class WorktreeServiceRestarts extends Context.Service<
  WorktreeServiceRestarts,
  {
    /** Restarts each running Service of every session in the worktree as `by`; answers their names. */
    readonly restart: (
      worktreeId: WorktreeId,
      by: string,
    ) => Effect.Effect<ReadonlyArray<ResourceServiceRestart>>;
    /** Send a switch to other live agent sessions as the switching person. */
    readonly tell: (
      worktreeId: WorktreeId,
      by: string,
      message: string,
      except: SessionId | null,
    ) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@mend/sessions/resources/WorktreeServiceRestarts") {
  /** Restarts nothing: for a composition with no engine. */
  static readonly layerNone: Layer.Layer<WorktreeServiceRestarts> = Layer.succeed(
    WorktreeServiceRestarts,
    { restart: () => Effect.succeed([]), tell: () => Effect.succeed([]) },
  );

  static readonly layer: Layer.Layer<
    WorktreeServiceRestarts,
    never,
    ServiceActions | ConversationActions | ServicesRepo | SessionListsRepo | SessionProcessesRepo
  > = Layer.effect(
    WorktreeServiceRestarts,
    Effect.gen(function* () {
      const serviceActions = yield* ServiceActions;
      const conversationActions = yield* ConversationActions;
      const sessions = yield* SessionListsRepo;
      const services = yield* ServicesRepo;
      const processes = yield* SessionProcessesRepo;

      /** Whether the Service's current attempt is a live process. */
      const running = (attemptId: SessionProcessId | null) =>
        attemptId === null
          ? Effect.succeed(false)
          : processes
              .byId(attemptId)
              .pipe(
                Effect.map(
                  (attempt) =>
                    attempt !== null &&
                    attempt.exitedAt === null &&
                    LIVE_PROCESS_STATUSES.has(attempt.status),
                ),
              );

      const restart = Effect.fnUntraced(function* (worktreeId: WorktreeId, by: string) {
        const restarted: Array<ResourceServiceRestart> = [];
        for (const session of yield* sessions.listForWorktree(worktreeId)) {
          for (const service of yield* services.listForSession(session.id)) {
            if (!(yield* running(service.currentAttemptId))) continue;
            const outcome = yield* serviceActions
              .restartService(service.id, { kind: "person", userId: by })
              .pipe(Effect.result);
            if (outcome._tag === "Success")
              restarted.push({ name: service.name, kind: "restarted" });
            else {
              restarted.push({
                name: service.name,
                kind: "failed",
                message: outcome.failure.message.trim() || outcome.failure._tag,
              });
              yield* Effect.logWarning("resources: a Service did not restart after a switch").pipe(
                Effect.annotateLogs({
                  serviceId: service.id,
                  cause: Cause.pretty(Cause.fail(outcome.failure)),
                }),
              );
            }
          }
        }
        return restarted;
      });

      const tell = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        by: string,
        message: string,
        except: SessionId | null,
      ) {
        const failed: string[] = [];
        for (const session of yield* sessions.listForWorktree(worktreeId)) {
          if (
            session.id === except ||
            !["starting", "running", "waiting", "idle"].includes(session.status)
          )
            continue;
          const agents = yield* processes.listForSession(session.id);
          const agent = agents.find(
            (process) =>
              isAgentProcessKind(process.kind) &&
              process.exitedAt === null &&
              LIVE_PROCESS_STATUSES.has(process.status),
          );
          if (agent === undefined) continue;
          if (agent.kind === "agent-pty") {
            failed.push(
              `the agent in ${session.label ?? session.id} runs in a terminal, so Mend did not type this into it · pass it on or restart that session`,
            );
            continue;
          }
          const answer = yield* conversationActions
            .sendMessage({
              sessionId: session.id,
              sender: by,
              input: MessageInput.make(message),
              clientMessageId: null,
              intent: "default",
            })
            .pipe(Effect.result);
          if (answer._tag === "Failure")
            failed.push(
              `could not tell the agent in ${session.label ?? session.id}: ${answer.failure.message.trim() || answer.failure._tag}`,
            );
        }
        return failed;
      });
      return { restart, tell };
    }),
  );
}
