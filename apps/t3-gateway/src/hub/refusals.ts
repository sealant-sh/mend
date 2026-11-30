import * as Effect from "effect/Effect";
import type * as Result from "effect/Result";

import type {
  MendCommandRefused,
  MendNotFound,
  MendCommand,
  MendUnavailable,
  MendDeviceRefused,
} from "../mend-client.ts";
import type { MendTurnSteer } from "../mend-workbench.ts";
import type * as Queueing from "../queue.ts";
import { RemovalKept, removalUnansweredWords } from "../removal.ts";
import type { GatewayStateError } from "../state.ts";
import type * as Steering from "../steering.ts";
import { ThreadCommandRefused } from "./errors.ts";

/** A refusal Mend gave a command, in the words t3code shows. */
export const commandRefusalOf = (error: MendCommandRefused | MendNotFound): ThreadCommandRefused =>
  error._tag === "MendNotFound"
    ? new ThreadCommandRefused({ reason: error.message, authorization: false })
    : new ThreadCommandRefused({
        reason: error.message,
        authorization: error.status === 403,
      });

/** What a message is told when Mend refused the call that carried it. */
export const reasonOf = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "MendDeviceRefused"
    ? "Mend no longer accepts the device that sent this message."
    : error.message;

/** A settle, snooze, pin or order the state file failed on: logged, and refused as not applied. */
export const lifecycleKept = <A>(effect: Effect.Effect<A, GatewayStateError>) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.logError("t3 gateway could not keep a settle, snooze, pin or order", {
        cause: error.message,
      }),
    ),
    Effect.mapError(
      () =>
        new ThreadCommandRefused({
          reason: "The gateway could not keep this, so nothing changed. Try again.",
          authorization: false,
        }),
    ),
  );

/** What Mend's answer to a steer POST settles, and what it leaves in doubt. */
export const answerOf = (
  answer: Result.Result<MendTurnSteer, Effect.Error<MendCommand<MendTurnSteer>>>,
): Steering.SteerAnswer => {
  if (answer._tag === "Success") return { kind: "receipt", receipt: answer.success };
  const failure = answer.failure;
  if (failure._tag === "MendUnavailable") return { kind: "uncertain" };
  return {
    kind: "refused",
    reason: failure.message,
    notSender: failure._tag === "MendCommandRefused" && failure.tag === "TurnSteerForbidden",
  };
};

/** Mend took a removal and gave no answer to read: whether it removed anything is open. */
export const unanswered = (what: "worktree" | "project", error: MendUnavailable) =>
  Effect.fail(new RemovalKept({ reason: removalUnansweredWords(what, error.status) }));

/**
 * A read that only adds a line (docs/adr/0016, decisions 6 and 13): a server from before it
 * answers 404, and a failed read leaves the line out rather than the thread. A refused device
 * still fails it.
 */
export const optionalRead = <A>(
  read: Effect.Effect<A, MendDeviceRefused | MendNotFound | MendUnavailable>,
): Effect.Effect<A | null, MendDeviceRefused> =>
  read.pipe(
    Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
    Effect.catchTag("MendUnavailable", (error) =>
      Effect.logWarning("t3 gateway could not read a line from Mend", {
        cause: error.message,
      }).pipe(Effect.as(null)),
    ),
  );

/** Why a change to a queue the state file could not keep was refused: nothing changed. */
export const QUEUE_NOT_KEPT =
  "The gateway could not write this to its state file, so nothing changed. Try again.";

/** Every queue change while the state file's queues could not be read when the gateway started. */
export const QUEUES_NOT_READ =
  "The gateway could not read its kept queues, so it changes none of them. Restart it once its state file can be read.";

/** t3code's refusal of `queued-run.start` (`Orchestrator.ts`, v0.1.2), and Mend's for its own. */
export const START_QUEUED_REFUSALS: Record<Exclude<Queueing.StartQueued, "started">, string> = {
  unknown: "Mend has not reported this thread's state yet. Try again in a moment.",
  busy: "A queued user message can only be sent now while the thread is stopped.",
  gone: "A queued user message can only be sent now while the thread is stopped.",
};

/** Why a message the state file could not keep was not sent. */
export const NOT_KEPT =
  "The gateway could not write this message to its state file, so it did not send it. Send it again.";

export const TOO_MANY_IMAGE_BYTES =
  "Images can total up to 80 MiB per message. Use smaller images or send fewer at once.";

/** Mend not answering at all, or failing: worth asking again. A 4xx other than 401 is an answer. */
export const isOutage = (error: MendUnavailable): boolean =>
  error.status === null || error.status >= 500;

export const refused = (reason: string, authorization = false) =>
  Effect.fail(new ThreadCommandRefused({ reason, authorization }));

/** Mend's refusal of a command as the thread command's. */
export const asCommandRefusal = <A>(
  effect: MendCommand<A>,
): Effect.Effect<A, ThreadCommandRefused | MendDeviceRefused | MendUnavailable> =>
  effect.pipe(
    Effect.catchTags({
      MendCommandRefused: (error) => Effect.fail(commandRefusalOf(error)),
      MendNotFound: (error) => Effect.fail(commandRefusalOf(error)),
    }),
  );

export const STOPPED_BEFORE_SENT = "The message was stopped before it was sent.";
