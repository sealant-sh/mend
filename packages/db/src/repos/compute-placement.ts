import { ComputePlacementPreference, ComputePlacementTarget } from "@mend/domain/workbench";
import { and, eq } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { computePlacementPreferences } from "../schema/workbench.ts";

/** Account-wide default key when no specific paired device id is scoped. */
export const ACCOUNT_PLACEMENT_DEVICE_ID = "";

const decodeTarget = Schema.decodeUnknownEffect(ComputePlacementTarget);
const encodeTarget = Schema.encodeEffect(ComputePlacementTarget);

export interface UserComputePlacementSnapshot {
  /** Account-wide default placement; null when unset (defaults to server). */
  readonly account: ComputePlacementPreference | null;
  /** Override for the requested paired device; null when unset or no deviceId was given. */
  readonly device: ComputePlacementPreference | null;
  /** Effective preference (`device ?? account`); null when neither is saved (server). */
  readonly effective: ComputePlacementPreference | null;
}

const make: Effect.Effect<ComputePlacementRepo["Service"], never, MendDB> = Effect.gen(
  function* () {
    const db = yield* MendDB;

    const decodeRow = (row: typeof computePlacementPreferences.$inferSelect) =>
      decodeTarget(row.target).pipe(
        Effect.orDie,
        Effect.map(
          (target) => new ComputePlacementPreference({ target, updatedAt: row.updatedAt }),
        ),
      );

    const getForScope = Effect.fnUntraced(function* (userId: string, deviceId: string) {
      const [row] = yield* db
        .select()
        .from(computePlacementPreferences)
        .where(
          and(
            eq(computePlacementPreferences.userId, userId),
            eq(computePlacementPreferences.deviceId, deviceId),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : yield* decodeRow(row);
    });

    const forUser = Effect.fnUntraced(function* (
      userId: string,
      deviceId?: string | null,
    ): Effect.fn.Return<UserComputePlacementSnapshot> {
      const account = yield* getForScope(userId, ACCOUNT_PLACEMENT_DEVICE_ID);
      const scopedDevice =
        deviceId !== undefined && deviceId !== null && deviceId !== ACCOUNT_PLACEMENT_DEVICE_ID
          ? yield* getForScope(userId, deviceId)
          : null;
      return {
        account,
        device: scopedDevice,
        effective: scopedDevice ?? account,
      };
    });

    const set = Effect.fnUntraced(function* (
      userId: string,
      deviceId: string | null,
      target: ComputePlacementTarget,
    ) {
      const scopeDeviceId = deviceId ?? ACCOUNT_PLACEMENT_DEVICE_ID;
      const encoded = yield* encodeTarget(target).pipe(Effect.orDie);
      const updatedAt = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .insert(computePlacementPreferences)
        .values({
          userId,
          deviceId: scopeDeviceId,
          target: encoded,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: [computePlacementPreferences.userId, computePlacementPreferences.deviceId],
          set: { target: encoded, updatedAt },
        })
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) {
        return yield* Effect.die(new Error("compute placement preference upsert returned no row"));
      }
      return yield* decodeRow(row);
    });

    const clear = Effect.fnUntraced(function* (userId: string, deviceId: string | null) {
      const scopeDeviceId = deviceId ?? ACCOUNT_PLACEMENT_DEVICE_ID;
      yield* db
        .delete(computePlacementPreferences)
        .where(
          and(
            eq(computePlacementPreferences.userId, userId),
            eq(computePlacementPreferences.deviceId, scopeDeviceId),
          ),
        )
        .pipe(Effect.orDie);
    });

    return ComputePlacementRepo.of({ forUser, set, clear });
  },
);

/**
 * Persisted compute placement defaults per user and per paired device (ADR 0030, SLNT-1584).
 */
export class ComputePlacementRepo extends Context.Service<
  ComputePlacementRepo,
  {
    readonly forUser: (
      userId: string,
      deviceId?: string | null,
    ) => Effect.Effect<UserComputePlacementSnapshot>;
    readonly set: (
      userId: string,
      deviceId: string | null,
      target: ComputePlacementTarget,
    ) => Effect.Effect<ComputePlacementPreference>;
    readonly clear: (userId: string, deviceId: string | null) => Effect.Effect<void>;
  }
>()("@mend/db/repos/ComputePlacementRepo") {
  static readonly layer: Layer.Layer<ComputePlacementRepo, never, MendDB> = Layer.effect(
    ComputePlacementRepo,
    make,
  );
}
