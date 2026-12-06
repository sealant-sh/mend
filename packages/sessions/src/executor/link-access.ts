import {
  ExecutorConfigurationsRepo,
  ExecutorLinksRepo,
  type ExecutorConfigurationRow,
  type ExecutorLinkRow,
} from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import { SecretCipher } from "@mend/store";
import { Context, Effect, Layer, Redacted, Schema } from "effect";

import type { ExecutorTarget } from "./http.ts";
import { MendRunExecutor } from "./mend-run.ts";
import { ExecutorCredentials, ExecutorFailure, ExecutorTransport } from "./transport.ts";

/** A refusal in Mend's words, for a person to read. */
export const failure = (message: string) => new ExecutorFailure({ kind: "refused", message });

/**
 * What every use of an organization's Executor shares: its saved configuration and address, the
 * sealing of what Mend keeps of a link, and a link's credentials, refreshed before they expire.
 */
export interface ExecutorLinkAccessShape {
  /** The organization's Executor, or the refusal that says an owner sets one up. */
  readonly requireConfiguration: (
    organizationId: OrganizationId,
  ) => Effect.Effect<ExecutorConfigurationRow, ExecutorFailure>;
  /** Where the Executor answers: the organization's own origin, or the Mend-run gateway. */
  readonly addressOf: (
    config: ExecutorConfigurationRow,
  ) => Effect.Effect<ExecutorTarget, ExecutorFailure>;
  /** A value sealed with Mend's secret cipher, as the link and call rows keep it. */
  readonly seal: <A, I>(
    schema: Schema.Codec<A, I>,
    value: A,
  ) => Effect.Effect<string, ExecutorFailure>;
  /** A sealed value read back; a link that cannot be read asks the person to link again. */
  readonly unseal: <A, I>(
    schema: Schema.Codec<A, I>,
    value: string,
  ) => Effect.Effect<A, ExecutorFailure>;
  /**
   * An active link's credentials, each grant refreshed when it expires within a minute. Every
   * rotation is saved before the next, under the link's lock; a refusal marks the link refused.
   */
  readonly fresh: (
    config: ExecutorConfigurationRow,
    id: string,
  ) => Effect.Effect<
    { readonly row: ExecutorLinkRow; readonly credentials: ExecutorCredentials },
    ExecutorFailure
  >;
}

const makeExecutorLinkAccess: Effect.Effect<ExecutorLinkAccessShape, never, LinkAccessNeeds> =
  Effect.gen(function* () {
    const executorConfigurations = yield* ExecutorConfigurationsRepo;
    const executorLinks = yield* ExecutorLinksRepo;
    const managed = yield* MendRunExecutor;
    const transport = yield* ExecutorTransport;
    const cipher = yield* SecretCipher;
    const addressOf = (config: ExecutorConfigurationRow) =>
      config.mode === "mend-run"
        ? managed.target(config.organizationId)
        : Effect.succeed(config.url);
    const seal = <A, I>(schema: Schema.Codec<A, I>, value: A) =>
      cipher
        .encrypt(Schema.encodeSync(Schema.fromJsonString(schema))(value))
        .pipe(Effect.mapError(() => failure("Mend could not seal the Executor link.")));
    const unseal = <A, I>(schema: Schema.Codec<A, I>, value: string) =>
      cipher.decrypt(value).pipe(
        Effect.mapError(() =>
          failure("The saved Executor link could not be unsealed. Link again."),
        ),
        Effect.flatMap((text) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
            Effect.mapError(() =>
              failure("The saved Executor link could not be read. Link again."),
            ),
          ),
        ),
      );
    const requireConfiguration = (organizationId: OrganizationId) =>
      Effect.gen(function* () {
        const row = yield* executorConfigurations.configuration(organizationId);
        if (row === null)
          return yield* failure(
            "This organization has no Executor. An owner sets it up in Settings → MCP servers.",
          );
        return row;
      });
    const fresh = (config: ExecutorConfigurationRow, id: string) =>
      executorConfigurations.withLock(
        `link:${id}`,
        Effect.gen(function* () {
          const row = yield* executorLinks.linkById(id);
          if (row === null || row.configurationId !== config.id || row.state !== "active")
            return yield* failure("Executor refused this link. Link again.");
          const loaded = yield* Effect.result(unseal(ExecutorCredentials, row.sealedCredentials));
          if (loaded._tag === "Failure") {
            yield* executorLinks.saveLink({ ...row, state: "refused", observedAt: new Date() });
            return yield* loaded.failure;
          }
          let credentials = loaded.success;
          for (const kind of ["tool", "service"] as const) {
            if (credentials[kind].expiresAt > Date.now() + 60_000) continue;
            // A timeout can mean the server rotated a token whose reply was lost. Never replay it.
            const result = yield* Effect.result(
              transport.grant(yield* addressOf(config), credentials.registration, kind, {
                grant_type: "refresh_token",
                refresh_token: Redacted.value(credentials[kind].refreshToken),
              }),
            );
            if (result._tag === "Failure") {
              yield* executorLinks.saveLink({ ...row, state: "refused", observedAt: new Date() });
              return yield* failure("Executor refused this link · observed. Link again.");
            }
            if (result.success.subject !== credentials[kind].subject) {
              yield* executorLinks.saveLink({ ...row, state: "refused", observedAt: new Date() });
              return yield* failure(
                "Executor returned a different member for this link. Link again.",
              );
            }
            credentials = { ...credentials, [kind]: result.success };
            // Persist each rotation before attempting the second grant or releasing the DB lock.
            yield* executorLinks.saveLink({
              ...row,
              sealedCredentials: yield* seal(ExecutorCredentials, credentials),
              observedAt: new Date(),
            });
          }
          return { row, credentials };
        }).pipe(Effect.uninterruptible),
      );
    return { requireConfiguration, addressOf, seal, unseal, fresh };
  });

export class ExecutorLinkAccess extends Context.Service<
  ExecutorLinkAccess,
  ExecutorLinkAccessShape
>()("@mend/sessions/executor/ExecutorLinkAccess") {
  /** Shared by the organization's link, its services and a session's calls: one per graph. */
  static readonly layer: Layer.Layer<ExecutorLinkAccess, never, LinkAccessNeeds> = Layer.effect(
    ExecutorLinkAccess,
    makeExecutorLinkAccess,
  );
}

type LinkAccessNeeds =
  | MendRunExecutor
  | ExecutorTransport
  | SecretCipher
  | ExecutorConfigurationsRepo
  | ExecutorLinksRepo;
