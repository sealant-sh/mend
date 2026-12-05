import { type WorkspaceImageOs } from "@mend/domain";
import type {
  InferenceContinueOptions,
  InferenceRespondOptions,
  InferenceResponse,
} from "@sealant/sdk";
import { inferenceRespondOp, listWorkspacesOp, SealantApiClient } from "@sealant/sdk/effect";
import { Clock, Effect, Stream } from "effect";
import * as Context from "effect/Context";

import { SealantConnection } from "./connection.ts";
import { SealantPlatformError } from "./errors.ts";
import { type PlatformCall, toPlatformError, connectionStatusOf } from "./platform-call.ts";
import { type WorkspacePackageResolution } from "./platform-readings.ts";


/** The control plane itself, for the caller: the connection check, a package resolved for an image, and inference on the caller's own login. */
export interface SealantControlPlaneShape {
  /**
   * Inference on connected accounts: server-side via the official agent SDKs; the tool loop is
   * caller-executed via `sessionId`.
   */
  readonly inferenceRespond: (
    options: InferenceRespondOptions | InferenceContinueOptions,
  ) => Effect.Effect<InferenceResponse, SealantPlatformError>;
  /** Cheap authenticated round-trip for the settings page. Never fails — the failure is the content. */
  readonly connectionCheck: () => Effect.Effect<SealantConnection>;
  /** Resolve one package against the selected workspace OS through Sealant's public API. */
  readonly resolveWorkspacePackage: (
    packageName: string,
    os: WorkspaceImageOs,
  ) => Effect.Effect<WorkspacePackageResolution, SealantPlatformError>;
}

/**
 * The control plane itself, for the caller: the connection check, a package resolved for an image, and inference on the caller's own login. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`).
 */
export class SealantControlPlane extends Context.Service<SealantControlPlane, SealantControlPlaneShape>()(
  "@mend/sealant/SealantControlPlane",
) {}

/**
 * `SealantControlPlane` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantControlPlane extends Context.Service<PrincipalSealantControlPlane, SealantControlPlaneShape>()(
  "@mend/sealant/PrincipalSealantControlPlane",
) {}

/**
 * The facade's `true` means the chosen default, which sealant resolves the name `default` to; the
 * wire wants a name or nothing.
 */
const accountReference = (value: boolean | string | undefined) =>
  typeof value === "string" ? value : value === true ? "default" : undefined;

/** The wire's optional `usage` needs re-narrowing under exactOptionalPropertyTypes. */
const toInferenceResponse = (wire: {
  readonly sessionId: string;
  readonly turn: InferenceResponse["turn"];
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number } | undefined;
}): InferenceResponse => ({
  sessionId: wire.sessionId,
  turn: wire.turn,
  ...(wire.usage === undefined ? {} : { usage: wire.usage }),
});

/** `SealantControlPlane` as the owner `call` acts for. Building one is a handful of closures. */
export const makeControlPlane = (call: PlatformCall): SealantControlPlaneShape => {
  const { asOwner, details, onFacade, requireProcessUserRoutes, ownerOf, env, sdk, reading } = call;

  const inferenceRespond = (options: InferenceRespondOptions | InferenceContinueOptions) =>
    asOwner((ownerUserId) =>
      "sessionId" in options
        ? inferenceRespondOp({
            ownerUserId,
            sessionId: options.sessionId,
            toolResults: options.toolResults,
          })
        : inferenceRespondOp({
            ownerUserId,
            prompt: options.prompt,
            system: options.system,
            model: options.model,
            maxTurns: options.maxTurns,
            tools: options.tools?.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
            responseFormat: options.responseFormat,
            credentials: {
              profileId: options.credentials.profile,
              claude: accountReference(options.credentials.claude),
              codex: accountReference(options.credentials.codex),
            },
          }),
    ).pipe(Effect.map(toInferenceResponse));
  // Never fails: a missing principal or identity is reported as the observation.
  const connectionCheck = Effect.fn("SealantControlPlane.connectionCheck")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = new Date(now);
    return yield* ownerOf.pipe(
      Effect.flatMap((ownerUserId) =>
        listWorkspacesOp({ ownerUserId, limit: "1" }).pipe(
          Effect.provideContext(sdk),
          Effect.map(
            () =>
              new SealantConnection({
                status: "connected",
                baseUrl: env.baseUrl,
                detail: null,
                checkedAt,
              }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              new SealantConnection({
                status: connectionStatusOf(error),
                baseUrl: env.baseUrl,
                detail: toPlatformError(error).message,
                checkedAt,
              }),
            ),
          ),
        ),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          new SealantConnection({
            status: connectionStatusOf(error.cause ?? error),
            baseUrl: "",
            detail: error.message,
            checkedAt,
          }),
        ),
      ),
    );
  });
  const resolveWorkspacePackage = (packageName: string, os: WorkspaceImageOs) =>
    asOwner(() =>
      Effect.gen(function* () {
        const client = yield* SealantApiClient;
        const resolution = yield* client.packages.resolvePackage({
          query: { query: packageName, targetOs: os },
        });
        const osSupport = resolution.osSupport[os];
        return {
          requested: resolution.requested,
          normalized: resolution.normalized,
          status: resolution.status,
          canonicalId: resolution.canonicalId ?? null,
          supported: osSupport.supported,
          packageName: osSupport.packageName ?? null,
          alternatives: resolution.alternatives.map((alternative) => alternative.projectName),
        } satisfies WorkspacePackageResolution;
      }),
    );

  return {
    inferenceRespond,
    connectionCheck,
    resolveWorkspacePackage,
  };
};

/**
 * `SealantControlPlane` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const controlPlaneVia = (current: Effect.Effect<SealantControlPlaneShape, SealantPlatformError>): SealantControlPlaneShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantControlPlaneShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  const viaStream = <A>(
    call: (client: SealantControlPlaneShape) => Stream.Stream<A, SealantPlatformError>,
  ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));
  return {
        inferenceRespond: (options) => via((c) => c.inferenceRespond(options)),
        // Never fails: a missing principal is reported as the observation.
        connectionCheck: () =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return yield* current.pipe(
              Effect.flatMap((c) => c.connectionCheck()),
              Effect.catch((error) =>
                Effect.succeed(
                  new SealantConnection({
                    status: connectionStatusOf(error.cause ?? error),
                    baseUrl: "",
                    detail: error.message,
                    checkedAt: new Date(now),
                  }),
                ),
              ),
            );
          }),
        resolveWorkspacePackage: (packageName, os) =>
          via((c) => c.resolveWorkspacePackage(packageName, os)),
  };
};
