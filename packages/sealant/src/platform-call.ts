import { reportStrayCall } from "@mend/telemetry";
import type { BoatFailure, SealantFeatures } from "@sealant/sdk";
import {
  BOAT_FAILURE_KINDS,
  Sealant,
  SealantApiError,
  SealantBoatError,
  SealantError,
} from "@sealant/sdk";
import type { SealantConfig } from "@sealant/sdk";
import {
  ActingOwner,
  Runs,
  SealantApiClient,
  type SealantConfig as SdkConfig,
  type SealantEvents,
  Sessions,
  Workspaces,
} from "@sealant/sdk/effect";
import { Effect, Option, Predicate, Redacted, Schema, SchemaAST, type Scope } from "effect";
import * as Context from "effect/Context";

import { boatFailureOf } from "./boat-accounts.ts";
import { SealantEnv } from "./config.ts";
import { SealantPlatformError } from "./errors.ts";
import type { PlatformWorkspaceDetails } from "./platform-readings.ts";
import { facadeRequestPriority, type SealantRequestPriority } from "./request-priority.ts";

export type SealantEnvShape = Context.Service.Shape<typeof SealantEnv>;

export const publicConfigOf = (
  env: SealantEnvShape,
  ownerUserId?: string,
  requestPriority?: SealantRequestPriority | (() => SealantRequestPriority),
): SealantConfig => ({
  baseUrl: env.baseUrl,
  ...(requestPriority === undefined ? {} : { requestPriority }),
  // Asked, in the calling fiber, only when that fiber has no span to continue: a call outside
  // every Mend span, said once per caller so it can be named (SLNT-1404). It continues nothing.
  traceContext: strayCallContext,
  ...(ownerUserId === undefined ? {} : { ownerUserId }),
  ...Option.match(env.serviceKey, {
    onNone: () => ({}),
    onSome: (key) => ({ apiKey: Redacted.value(key) }),
  }),
});

/** The SDK's trace provider: says the stray call (`reportStrayCall`) and gives no trace. */
const strayCallContext = (): undefined => {
  reportStrayCall("sealant sdk call");
  return undefined;
};

/**
 * The SDK's Effect services the adapter calls, and the config its composed operations read: one
 * instance for the process, shared by every user.
 */
export type SdkServices =
  | SealantApiClient
  | SdkConfig
  | SealantEvents
  | Workspaces
  | Runs
  | Sessions;

/**
 * A facade acting as `ownerUserId`, at the fiber's priority (`facadeRequestPriority`), for one call:
 * closed with the scope it is made in. Only for what the SDK composes on its facade alone: a run
 * record's decoded stream and timeline, whose polls ask a priority provider at each request.
 */
export const facadeFor = (
  env: SealantEnvShape,
  ownerUserId: string,
): Effect.Effect<Sealant, never, Scope.Scope> =>
  Effect.flatMap(facadeRequestPriority, (priority) =>
    Effect.acquireRelease(
      Effect.sync(() => new Sealant(publicConfigOf(env, ownerUserId, priority))),
      (client) => Effect.promise(() => client.close()),
    ),
  );

/**
 * The platform as the Sealant user `ownerOf` names when each call runs: what every verb of the
 * platform services is built on. Every call runs on the process's one SDK context (`sdk`) as that
 * owner (`ActingOwner`).
 */
export interface PlatformCall {
  readonly env: SealantEnvShape;
  readonly sdk: Context.Context<SdkServices>;
  readonly ownerOf: Effect.Effect<string, SealantPlatformError>;
  /** An SDK effect run on the shared services as the owner, its failure in Mend's words. */
  readonly asOwner: <A, E, R>(
    run: (ownerUserId: string) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, SealantPlatformError, Exclude<R, SdkServices>>;
  /** A read of the workspace as the owner (`Workspaces.get`). */
  readonly details: (
    workspaceId: string,
  ) => Effect.Effect<PlatformWorkspaceDetails, SealantPlatformError>;
  /**
   * A process asked for as a Linux user is asked only of a control plane that reports the as-user
   * routes, as the SDK's facade asks (one answer kept five minutes), and nothing is sent otherwise.
   */
  readonly requireProcessUserRoutes: (user: string) => Effect.Effect<void, SealantPlatformError>;
  /**
   * Inference on an Antigravity login is asked only of a control plane that reports it: an older one
   * drops the selection unread. Nothing is sent otherwise.
   */
  readonly requireInferenceAntigravity: Effect.Effect<void, SealantPlatformError>;
  /** One read of the workspace, as one of Mend's readings of it. */
  readonly reading: <A>(
    read: (details: PlatformWorkspaceDetails) => A,
  ) => (workspaceId: string) => Effect.Effect<A, SealantPlatformError>;
}

export const makePlatformCall = (
  env: SealantEnvShape,
  sdk: Context.Context<SdkServices>,
  ownerOf: Effect.Effect<string, SealantPlatformError>,
  features: () => Effect.Effect<SealantFeatures, SealantPlatformError>,
): PlatformCall => {
  /** An SDK effect run on the shared services as the owner, its failure in Mend's words. */
  const asOwner = <A, E, R>(
    run: (ownerUserId: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, SealantPlatformError, Exclude<R, SdkServices>> =>
    Effect.flatMap(ownerOf, (ownerUserId) =>
      run(ownerUserId).pipe(
        Effect.mapError(toPlatformError),
        Effect.provideService(ActingOwner, ownerUserId),
        Effect.provideContext(sdk),
      ),
    );

  /** A read of the workspace as the owner (`Workspaces.get`). */
  const details = (workspaceId: string) =>
    asOwner(() => Effect.flatMap(Workspaces, (workspaces) => workspaces.get(workspaceId)));

  /**
   * A process asked for as a Linux user is asked only of a control plane that reports the as-user
   * routes, as the SDK's facade asks (one answer kept five minutes), and nothing is sent otherwise.
   */
  const requireProcessUserRoutes = (user: string) =>
    features().pipe(
      Effect.map((answer) => answer.processUserRoutes),
      Effect.orElseSucceed(() => false),
      Effect.flatMap((supported) =>
        supported
          ? Effect.void
          : Effect.fail(
              platformFailure(
                "user-unsupported",
                `This control plane cannot start a process as the Linux user '${user}' (it does not report the feature, or could not be asked); nothing was sent.`,
              ),
            ),
      ),
    );

  const requireInferenceAntigravity = features().pipe(
    Effect.map((answer) => answer.inferenceAntigravity),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((supported) =>
      supported
        ? Effect.void
        : Effect.fail(
            platformFailure(
              "inference-antigravity-unsupported",
              "This control plane cannot run inference on an Antigravity account (it does not report the feature, or could not be asked); nothing was sent.",
            ),
          ),
    ),
  );

  /** One read of the workspace, as one of Mend's readings of it. */
  const reading =
    <A>(read: (details: PlatformWorkspaceDetails) => A) =>
    (workspaceId: string) =>
      details(workspaceId).pipe(Effect.map(read));

  return {
    env,
    sdk,
    ownerOf,
    asOwner,
    details,
    requireProcessUserRoutes,
    requireInferenceAntigravity,
    reading,
  };
};

export const platformFailure = (code: string, message: string) =>
  new SealantPlatformError({ code, status: null, message, cause: null });

/** The tag of a typed contract error, when the value carries one. */
const tagOf = (value: unknown): string | null => {
  if (typeof value === "object" && value !== null && "_tag" in value) {
    const tag: unknown = value["_tag"];
    return typeof tag === "string" ? tag : null;
  }
  return null;
};

/**
 * The stable code a typed contract error carries in its body (`runtime-env-references-unsupported`,
 * `workspace-docker-unsupported`), when there is one. The SDK's `SealantApiError.code` is the
 * error's TAG (`WorkspaceDockerServiceUnsupportedError`) and keeps the decoded contract error as its
 * `cause`; the body code is the capability probe the engine branches on, so it wins over the tag.
 */
const stableCodeOf = (value: unknown): string | null => {
  const record = value instanceof SealantError ? value.cause : value;
  if (typeof record === "object" && record !== null && "code" in record) {
    const code: unknown = record["code"];
    return typeof code === "string" && code !== "" ? code : null;
  }
  return null;
};

/**
 * The code `SealantPlatformError` carries: the body's stable code (`SealantApiError.reason`, or the
 * decoded contract error's own), else the SDK/tag code.
 */
export const platformErrorCode = (cause: unknown): string =>
  (cause instanceof SealantApiError && cause.reason !== undefined && cause.reason !== ""
    ? cause.reason
    : null) ??
  stableCodeOf(cause) ??
  (cause instanceof SealantError ? cause.code : (tagOf(cause) ?? "UNKNOWN"));

/**
 * A launch whose image build sealant gave up on (sealant#342), in words a person can act on, with the
 * SDK's own (which name the step it stopped on) after them. Any other failure as it is.
 */
export const imageBuildFailure = (error: SealantPlatformError): SealantPlatformError => {
  const lead =
    error.code === "workspace_image_build_stalled"
      ? "the workspace image build stopped making progress, so nothing was started"
      : error.code === "workspace_image_build_timeout"
        ? "the workspace image build ran past its time limit, so nothing was started"
        : null;
  return lead === null
    ? error
    : new SealantPlatformError({
        code: error.code,
        status: error.status,
        message: `${lead}: ${error.message}`,
        cause: error,
      });
};

const resolveHttpApiStatus = SchemaAST.resolveAt<unknown>("httpApiStatus");

/**
 * The HTTP status sealant answered a contract error with. The Effect SDK fails with the contract's
 * own errors, which carry their status on their class (`httpApiStatus`), not on the instance, so
 * without this a run sealant no longer knows read as no answer at all (`runIsGone`).
 */
const contractStatusOf = (cause: unknown): number | null => {
  const errorClass = Predicate.isObject(cause) ? cause.constructor : undefined;
  if (!Schema.isSchema(errorClass)) return null;
  const status = resolveHttpApiStatus(errorClass.ast);
  return typeof status === "number" ? status : null;
};

export const toPlatformError = (cause: unknown) => {
  const provider = cause instanceof SealantApiError ? cause.provider : undefined;
  return new SealantPlatformError({
    code: platformErrorCode(cause),
    status: cause instanceof SealantApiError ? (cause.status ?? null) : contractStatusOf(cause),
    message: cause instanceof Error ? cause.message : String(cause),
    ...(provider === undefined ? {} : { provider }),
    ...(cause instanceof SealantBoatError ? { boat: boatFailureOf(cause.boat) } : {}),
    cause,
  });
};

const nonEmptyIn = (record: object, key: string): string | undefined => {
  const value: unknown = Reflect.get(record, key);
  return typeof value === "string" && value !== "" ? value : undefined;
};

const stringsIn = (record: object, key: string): ReadonlyArray<string> | undefined => {
  const value: unknown = Reflect.get(record, key);
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
};

const isBoatFailure = (value: unknown): value is BoatFailure =>
  Predicate.isObject(value) &&
  "kind" in value &&
  BOAT_FAILURE_KINDS.some((kind) => kind === value.kind) &&
  "retryable" in value &&
  typeof value.retryable === "boolean";

/** The status a failure was answered with: its contract class's, else its own or its response's. */
const answeredStatusOf = (record: object): number | undefined => {
  const contract = contractStatusOf(record);
  if (contract !== null) return contract;
  const own: unknown = Reflect.get(record, "status");
  if (typeof own === "number") return own;
  const response: unknown = Reflect.get(record, "response");
  const fromResponse: unknown = Predicate.isObject(response)
    ? Reflect.get(response, "status")
    : undefined;
  return typeof fromResponse === "number" ? fromResponse : undefined;
};

/**
 * A failure of the SDK's Effect operations as its Promise facade gave it (the SDK's own
 * `toSealantError`, which it does not export). A contract error becomes a `SealantApiError` with
 * the body's stable code, the refused account's provider and candidates, Boat's failure and the
 * permissions a key lacks: what Mend's refusal readers (`refusedAccountOf`, a launch's Boat
 * failure) read. A transport failure is named for what its last attempt failed with. Only the
 * verbs that moved off the facade use it, so each fails as it did there; a Boat key report and an
 * inference receipt, which none of them can meet, are left out.
 */
export const facadeFailureOf = (cause: unknown): unknown => {
  if (cause instanceof SealantError || !Predicate.isObject(cause)) return cause;
  const tag = tagOf(cause);
  if (tag === null) return cause;
  const message = cause instanceof Error ? cause.message : (nonEmptyIn(cause, "message") ?? tag);
  const status = answeredStatusOf(cause);
  if (tag === "SealantWaitTimeoutError") {
    return new SealantError(message, { code: nonEmptyIn(cause, "code") ?? "wait_timeout", cause });
  }
  if (tag === "SealantTransportError") {
    const last: unknown = Reflect.get(cause, "cause");
    return new SealantApiError(message, {
      code: (Predicate.isObject(last) ? tagOf(last) : null) ?? "transport_error",
      ...(status === undefined ? {} : { status }),
      cause,
    });
  }
  const reason = nonEmptyIn(cause, "code");
  const provider = nonEmptyIn(cause, "provider");
  const candidateAccountIds = stringsIn(cause, "candidateAccountIds");
  const missingPermissions = stringsIn(cause, "missingPermissions");
  const boat: unknown = Reflect.get(cause, "boat");
  return new SealantApiError(message, {
    code: tag,
    ...(status === undefined ? {} : { status }),
    ...(reason === undefined ? {} : { reason }),
    ...(provider === undefined ? {} : { provider }),
    ...(candidateAccountIds === undefined ? {} : { candidateAccountIds }),
    ...(isBoatFailure(boat) ? { boat } : {}),
    ...(missingPermissions === undefined ? {} : { missingPermissions }),
    cause,
  });
};

/**
 * Maps a typed contract failure onto what the settings page reports. A typed
 * error means the control plane answered; only a transport-level failure is
 * "unreachable".
 */
export const connectionStatusOf = (error: unknown) => {
  switch (tagOf(error)) {
    case "WorkspaceUnauthorizedError":
    case "WorkspaceForbiddenError":
      return "unauthorized" as const;
    case "HttpClientError":
      return "unreachable" as const;
    default:
      return "mismatched" as const;
  }
};

export const wrap = <A>(run: () => Promise<A>): Effect.Effect<A, SealantPlatformError> =>
  Effect.tryPromise({ try: run, catch: toPlatformError });
