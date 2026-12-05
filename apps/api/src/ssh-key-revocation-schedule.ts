import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Layer, Schedule } from "effect";

import { SSH_KEY_REVOCATION_SWEEP_INTERVAL, SshKeyRevoker } from "./ssh-key-revocation.ts";

/** The minute's pass, in every worker; the claim keeps each person to one of them at a time. */
export const SshKeyRevocationScheduleLayer: Layer.Layer<never, never, SshKeyRevoker> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const revoker = yield* SshKeyRevoker;
      yield* Effect.forkScoped(
        revoker.sweep().pipe(
          survivePass("ssh key revocation: pass failed"),
          Effect.repeat(Schedule.spaced(SSH_KEY_REVOCATION_SWEEP_INTERVAL)),
          // A pass that revoked nothing leaves no trace (SLNT-1404).
          quietWhenIdle,
        ),
      );
    }),
  );
