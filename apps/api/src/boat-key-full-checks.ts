import { EventPublisher } from "@mend/db";
import type { BoatKeyProof } from "@mend/domain/workbench";
import { type BoatAccountRefusal, SealantClients, type SealantPlatformError } from "@mend/sealant";
import {
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Option,
} from "effect";

/**
 * Full checks of Boat keys (SLNT-784). sealant's `prove` answers when the check is done, about a
 * minute against Boat, so the call runs in a fiber of this service, not of the request: a browser
 * tab closed or a proxy that gives up on the request does not interrupt it, and sealant keeps the
 * result on the account (`lastProof`), which the key's status reads back. A request waits a few
 * seconds for the answer; a check still running then is answered as running, and its status says
 * since when until sealant's answer replaces it.
 */
export type BoatFullCheckRun =
  | { readonly _tag: "finished"; readonly proof: BoatKeyProof }
  | { readonly _tag: "running"; readonly since: Date };

export class BoatKeyFullChecks extends Context.Service<
  BoatKeyFullChecks,
  {
    /**
     * Starts a full check of the sealant Boat account, unless one this server started is running,
     * and waits a few seconds for its answer. sealant's refusals (a check of the account still
     * running or cleaning up, the account gone) fail as sealant gave them. The organization the key
     * is used in, its own or a member's, hears a `boat-key` pointer when the check starts and ends.
     */
    readonly run: (
      sealantBoatAccountId: string,
      organizationId: string,
    ) => Effect.Effect<BoatFullCheckRun, BoatAccountRefusal | SealantPlatformError>;
    /** When the check of the account this server is running started; null when none is. */
    readonly runningSince: (sealantBoatAccountId: string) => Effect.Effect<Date | null>;
  }
>()("@mend/api-server/BoatKeyFullChecks") {
  static readonly layer: Layer.Layer<BoatKeyFullChecks, never, SealantClients | EventPublisher> =
    Layer.effect(
      BoatKeyFullChecks,
      Effect.gen(function* () {
        const clients = yield* SealantClients;
        const publisher = yield* EventPublisher;
        const fibers = yield* FiberMap.make<
          string,
          BoatKeyProof,
          BoatAccountRefusal | SealantPlatformError
        >();
        const started = new Map<string, Date>();

        const fiberFor = Effect.fnUntraced(function* (account: string, organizationId: string) {
          const running = yield* FiberMap.get(fibers, account);
          if (Option.isSome(running)) return running.value;
          const announce = publisher.publish({ type: "boat-key", organizationId });
          started.set(account, yield* DateTime.nowAsDate);
          const fiber = yield* FiberMap.run(
            fibers,
            account,
            clients.proveBoatAccount(account).pipe(
              Effect.tapError((error) =>
                Effect.logInfo(
                  `boat key: full check of Sealant account ${account} not run · ${error._tag} · ${error.message}`,
                ),
              ),
              // A refusal is logged above, as an answer; a defect is a bug, logged with its cause.
              Effect.tapDefect((defect) =>
                Effect.logError("boat key: a full check died", {
                  account,
                  cause: Cause.pretty(Cause.die(defect)),
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => started.delete(account)).pipe(Effect.andThen(announce)),
              ),
            ),
          );
          yield* announce;
          return fiber;
        });

        const run = Effect.fn("BoatKeyFullChecks.run")(function* (
          account: string,
          organizationId: string,
        ) {
          const fiber = yield* fiberFor(account, organizationId);
          const answered = yield* Fiber.await(fiber).pipe(
            Effect.timeoutOption(yield* FullCheckAnswerWait),
          );
          if (Option.isNone(answered)) {
            const since = started.get(account) ?? (yield* DateTime.nowAsDate);
            return { _tag: "running", since } satisfies BoatFullCheckRun;
          }
          const exit = answered.value;
          if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
          return { _tag: "finished", proof: exit.value } satisfies BoatFullCheckRun;
        });

        const runningSince = (account: string) => Effect.sync(() => started.get(account) ?? null);

        return { run, runningSince };
      }),
    );
}

/** How long a request waits for a full check's answer before answering it as running. */
export const FullCheckAnswerWait = Context.Reference<Duration.Input>(
  "@mend/api-server/FullCheckAnswerWait",
  { defaultValue: () => Duration.seconds(3) },
);
