import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import type { SealantClients, SealantPlatformServices } from "./client.ts";
import { makePersonLayoutPlatform } from "./person-layout-live.ts";
import {
  type PersonLayoutPlatformShape,
  personLayoutUnsupported,
  UNKNOWN_IMAGE_REPORT,
} from "./person-layout-model.ts";

export * from "./person-layout-model.ts";

/**
 * The platform surface the person layout needs (docs/adr/0016, decisions 1, 5 and 11), behind one
 * contract (`PersonLayoutPlatformShape`) so the engine is written against the ADR's stated
 * interface. `layer` passes each piece through to sealant's SDK (`person-layout-live.ts`).
 */
export class PersonLayoutPlatform extends Context.Service<
  PersonLayoutPlatform,
  PersonLayoutPlatformShape
>()("@mend/sealant/PersonLayoutPlatform") {
  /** Each piece passed through to sealant's SDK (0.39), as the server reaches the platform. */
  static readonly layer: Layer.Layer<
    PersonLayoutPlatform,
    never,
    SealantClients | SealantPlatformServices
  > = Layer.effect(this, makePersonLayoutPlatform);

  /**
   * A platform with none of the person layout: its control plane obstacle rules out every person
   * launch before create, and every call fails. For compositions and tests that never run the
   * person layout.
   */
  static readonly layerNone: Layer.Layer<PersonLayoutPlatform> = Layer.succeed(
    PersonLayoutPlatform,
    {
      dotfilesUser: false,
      controlPlaneObstacle: Effect.succeed("this Mend's platform cannot start processes as a user"),
      sshUser: Effect.succeed(false),
      sshAsOwnerFor: () => Effect.succeed("not-taken"),
      sshAsRoot: () => Effect.succeed(true),
      workspaceProcessUser: () => Effect.succeed("unsupported"),
      withOwnerMap: (options) => options,
      imageReport: () => Effect.succeed(UNKNOWN_IMAGE_REPORT),
      postCredentials: () =>
        Effect.fail(
          personLayoutUnsupported("write a person's logins into a home", "sealant Delivery 7"),
        ),
      deleteCredentials: () =>
        Effect.fail(personLayoutUnsupported("release a home's logins", "sealant Delivery 7")),
      loginOf: () => Effect.succeed({ _tag: "unreachable" }),
      loginIsKey: () => Effect.succeed(false),
      loginTokenState: () => Effect.succeed(null),
      sealantUserOf: () =>
        Effect.fail(personLayoutUnsupported("name a person's Sealant user", "sealant Delivery 7")),
      listCredentials: () =>
        Effect.fail(personLayoutUnsupported("list a workspace's homes", "sealant Delivery 7")),
      applyDotfiles: () =>
        Effect.fail(
          personLayoutUnsupported(
            "apply dotfiles as a person",
            "sealantd Delivery 5, sealant Delivery 8",
          ),
        ),
    },
  );
}
