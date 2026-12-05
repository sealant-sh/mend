import { SessionsRepo, OrganizationSettingsRepo, type CaptureStoreRepo } from "@mend/db";
import {
  type SessionId,
  type OrganizationId,
  sessionRuntimeFor,
  type WorktreeId,
} from "@mend/domain";
import { NetworkConfig, type PublicOrigin } from "@mend/network";
import { withSealantRequestPriority, asSealantUser, forkSealantBackground } from "@mend/sealant";
import { sessionRuntimeOfferOf, DeploymentConfig, type BlobStore } from "@mend/store";
import { detachTrace, logFailureByName } from "@mend/telemetry";
import { Effect, Option, Context, Layer, Scope, type Fiber } from "effect";

import { type CaptureChannel } from "../capture-channel.ts";
import { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureSeals, type CaptureCompletionSeal } from "../capture-seals.ts";
import { type SessionSocketApi } from "../session-socket.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";

/** The infrastructure the composition root provides. */
type SessionPrincipalsRequirements =
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | SessionsRepo
  | NetworkConfig;
const build = Effect.gen(function* () {
  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const deployment = yield* DeploymentConfig;

  const organizationSettings = yield* OrganizationSettingsRepo;

  // The capture store (ADR-0002, the default since decision 8): the executor materialises
  // the worktree from the bucket and ships captures back over the network channel, so the
  // channel must exist. `capture === null` is the deprecated co-located store.
  const captureRuntime = yield* CaptureRuntime;

  const sessions = yield* SessionsRepo;

  /**
   * Maintenance of one session: in its own scope, at normal priority, in a trace of its own. Its
   * failure or defect is logged (audit A24): nobody joins it.
   */
  const forkSessionBackground = <A, E, R>(
    sessionId: SessionId,
    name: string,
    effect: Effect.Effect<A, E, R>,
  ) =>
    sessionScopes.forkIfMissing(
      sessionId,
      name,
      effect.pipe(
        logFailureByName("session engine: session background work failed", { sessionId, name }),
        withSealantRequestPriority("normal"),
        detachTrace,
      ),
    );

  const helperStagedIn = new Set<string>();

  // ── Principals ──────────────────────────────────────────────────────────────
  // A session's platform resources belong to its owner's Sealant user. These
  // resolve the owner (the operator for rows that predate ownership) and run
  // the effect as them; a missing row changes nothing — the effect then fails
  // its own way.
  const owned =
    (sessionId: SessionId) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      sessions.byId(sessionId).pipe(
        Effect.option,
        Effect.flatMap((session) =>
          self.pipe(asSealantUser(Option.isSome(session) ? session.value.ownerUserId : null)),
        ),
      );

  /** The in-workspace socket's closures, each run as the session owner. */
  const ownedSocketApi = (sessionId: SessionId, api: SessionSocketApi): SessionSocketApi => {
    const doppler = api.doppler;
    return {
      doppler: doppler === undefined ? undefined : (input) => owned(sessionId)(doppler(input)),
      recipes: () => owned(sessionId)(api.recipes()),
      listServices: () => owned(sessionId)(api.listServices()),
      runServiceRecipe: (name) => owned(sessionId)(api.runServiceRecipe(name)),
      runService: (argv, port, name, protocol, browserScheme) =>
        owned(sessionId)(api.runService(argv, port, name, protocol, browserScheme)),
      addService: (port, name, protocol, browserScheme) =>
        owned(sessionId)(api.addService(port, name, protocol, browserScheme)),
      stopService: (reference) => owned(sessionId)(api.stopService(reference)),
      restartService: (reference) => owned(sessionId)(api.restartService(reference)),
      stopSession: () => owned(sessionId)(api.stopSession()),
      land: () => owned(sessionId)(api.land()),
      agentHook: (report) => owned(sessionId)(api.agentHook(report)),
      mcpCaller: api.mcpCaller,
      keepMcpSignIns: api.keepMcpSignIns,
      resourceSession: api.resourceSession,
      listRepositories: () => owned(sessionId)(api.listRepositories()),
      addableProjects: () => owned(sessionId)(api.addableProjects()),
      addRepository: (input) => owned(sessionId)(api.addRepository(input)),
      gitTransport: (input) => owned(sessionId)(api.gitTransport(input)),
      gitTransportDone: (opId, exitCode, refUpdates) =>
        owned(sessionId)(api.gitTransportDone(opId, exitCode, refUpdates)),
      // The capture routes pass through as they are, the launch-bound ones included: the
      // network channel serves a token only the routes of the launch it was issued for
      // (cross-repo decision 5, review 2026-09-28 (4) #10).
      ...(api.capture === undefined ? {} : { capture: api.capture }),
      ...(api.captureAs === undefined ? {} : { captureAs: api.captureAs }),
      // Pickups pass through too: a ticket names its session, person and launch already.
      ...(api.pickup === undefined ? {} : { pickup: api.pickup }),
      ...(api.pickupAs === undefined ? {} : { pickupAs: api.pickupAs }),
      ...(api.channelFor === undefined ? {} : { channelFor: api.channelFor }),
      ...(api.screenSecret === undefined ? {} : { screenSecret: api.screenSecret }),
    };
  };

  const runtimeOffer = sessionRuntimeOfferOf(deployment);

  // The server's own address (`APP_URL`): every workspace process gets it as `MEND_ORIGIN`, so
  // an agent can link the person to Mend. One value for every session, whoever started it.
  const mendOrigin = (yield* NetworkConfig).appUrl;

  /**
   * Where a new worktree in the organization runs: the organization's choice of what the
   * server offers, else the server's default (SLNT-794). The worktree keeps it from then on.
   */
  const newWorktreeRuntime = (organizationId: OrganizationId) =>
    organizationSettings
      .sessionRuntime(organizationId)
      .pipe(Effect.map((choice) => sessionRuntimeFor(runtimeOffer, choice)));

  if (deployment.mode === "kubernetes" && deployment.sessionEndpoint === undefined) {
    return yield* Effect.die(
      new Error(
        "MEND_DEPLOYMENT_MODE=kubernetes requires MEND_SESSION_ENDPOINT_LISTEN / _URL on the session worker — a workspace Pod on another node cannot reach a Unix socket, so without the network channel every session would be unreachable.",
      ),
    );
  }

  const captureStoreOn = deployment.sessionStore === "captured";

  if (captureStoreOn && deployment.sessionEndpoint === undefined) {
    return yield* Effect.die(
      new Error(
        "The capture store (the default; MEND_SESSION_STORE unset or `captured`) requires MEND_SESSION_ENDPOINT_LISTEN / _URL — the executor reaches the capture routes over the network session channel, never a socket. DEVELOPMENT.md §Environment names the values for this machine.",
      ),
    );
  }

  if (captureStoreOn && !captureRuntime.enabled) {
    return yield* Effect.die(
      new Error(
        "The capture store is selected but the capture runtime was not provided to the session engine.",
      ),
    );
  }

  const capture = captureStoreOn && captureRuntime.enabled ? captureRuntime : null;

  // The store's sealed record of a completed final flush (`CaptureSeals`). Nothing provided
  // reads as no seal recorded: nothing is ever saved on a seal Mend cannot read.
  const seals: CaptureSeals["Service"] = Option.getOrElse(
    yield* Effect.serviceOption(CaptureSeals),
    () => ({ sealedCompletion: () => Effect.succeed(null) }),
  );

  /** Fibers in the engine's lifetime (`SessionEngine.detach`); they inherit the principal. */
  const detach = <A, E>(effect: Effect.Effect<A, E>) => forkSealantBackground(effect, scope);
  return {
    capture,
    seals,
    mendOrigin,
    newWorktreeRuntime,
    helperStagedIn,
    captureStoreOn,
    detach,
    owned,
    forkSessionBackground,
    ownedSocketApi,
  };
});

/** What SessionPrincipals offers the rest of the engine. */
export interface SessionPrincipalsShape {
  readonly capture: {
    readonly enabled: true;
    readonly channel: CaptureChannel["Service"];
    readonly repo: CaptureStoreRepo["Service"];
    readonly blobs: BlobStore["Service"];
  } | null;
  readonly seals: {
    readonly sealedCompletion: (
      worktreeId: WorktreeId,
      executorId: string,
      epoch?: number,
    ) => Effect.Effect<CaptureCompletionSeal | null>;
  };
  readonly mendOrigin: PublicOrigin;
  readonly newWorktreeRuntime: (
    organizationId: OrganizationId,
  ) => Effect.Effect<"docker" | "host-vm" | "boat" | null, never, never>;
  readonly helperStagedIn: Set<string>;
  readonly captureStoreOn: boolean;
  readonly detach: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<Fiber.Fiber<A, E>, never, never>;
  readonly owned: (
    sessionId: SessionId,
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly forkSessionBackground: <A, E, R>(
    sessionId: SessionId,
    name: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<Fiber.Fiber<A, E>>, never, R>;
  readonly ownedSocketApi: (sessionId: SessionId, api: SessionSocketApi) => SessionSocketApi;
}

/**
 * Whose platform identity each call about a session runs as, and how this engine runs: whether in
 * capture mode (ADR-0002), the runtime new worktrees get, and the background work that lives as
 * long as the engine.
 */
export class SessionPrincipals extends Context.Service<SessionPrincipals, SessionPrincipalsShape>()(
  "@mend/sessions/engine/SessionPrincipals",
) {
  static readonly make: Effect.Effect<
    SessionPrincipalsShape,
    never,
    SessionPrincipalsRequirements | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    SessionPrincipals,
    never,
    SessionPrincipalsRequirements
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionPrincipals, never, SessionPrincipalsRequirements> =
    this.layerNoDeps;
}
