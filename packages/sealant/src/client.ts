import { RuntimeSupport, WorkspaceRuntimes } from "@mend/domain";
import { isChosenDefault, loginChoiceOf, unchosenLoginSummary } from "@mend/domain/default-login";
import type { LoginClass } from "@mend/domain/workbench";
import type { CreateOptions, WorkspaceImageInspection, SealantFeatures } from "@sealant/sdk";
import { Sealant } from "@sealant/sdk";
import type { WorkspaceRuntimes as SdkWorkspaceRuntimes } from "@sealant/sdk";
import type { SshKey, WorkspaceSshInfo } from "@sealant/sdk";
import {
  ActingOwner,
  archiveConnectedAccountOp,
  archiveSshKeyOp,
  bindUserPersonOp,
  createConnectedAccountOp,
  createSshKeyOp,
  ensureUserOp,
  getSetupStateOp,
  listConnectedAccountsOp,
  listSshKeysOp,
  Runs,
  SealantApiClient,
  Sessions,
  setConnectedAccountDefaultOp,
  Workspaces,
} from "@sealant/sdk/effect";
import { type Config, Effect, Layer, Redacted } from "effect";
import * as Context from "effect/Context";

import { ConnectedAccount, type ConnectAccountInput } from "./accounts.ts";
import { type BoatAccountsApi, makeBoatAccountsApi } from "./boat-accounts.ts";
import { SealantEnv } from "./config.ts";
import { SealantPlatformError } from "./errors.ts";
import { SealantIdentityStore } from "./identity.ts";
import {
  facadeFor,
  makePlatformCall,
  platformFailure,
  publicConfigOf,
  type SdkServices,
  type SealantEnvShape,
  toPlatformError,
  wrap,
} from "./platform-call.ts";
import {
  PrincipalSealantCaptures,
  SealantCaptures,
  type SealantCapturesShape,
  capturesVia,
  makeCaptures,
} from "./platform-captures.ts";
import {
  PrincipalSealantControlPlane,
  SealantControlPlane,
  type SealantControlPlaneShape,
  controlPlaneVia,
  makeControlPlane,
} from "./platform-control-plane.ts";
import {
  PrincipalSealantProcesses,
  SealantProcesses,
  type SealantProcessesShape,
  processesVia,
  makeProcesses,
} from "./platform-processes.ts";
import {
  makeRuns,
  PrincipalSealantRuns,
  SealantRuns,
  type SealantRunsShape,
  runsVia,
} from "./platform-runs.ts";
import {
  PrincipalSealantWorkspaceAccess,
  SealantWorkspaceAccess,
  type SealantWorkspaceAccessShape,
  workspaceAccessVia,
  makeWorkspaceAccess,
} from "./platform-workspace-access.ts";
import {
  PrincipalSealantWorkspaces,
  SealantWorkspaces,
  type SealantWorkspacesShape,
  workspacesVia,
  makeWorkspaces,
} from "./platform-workspaces.ts";
import { SealantPrincipal } from "./principal.ts";
import { SealantSdkLayer } from "./sdk.ts";

/**
 * The whole platform as one Sealant user, as `SealantClients.forUser` hands it out: every verb of
 * the platform services, for that user. Services yield the piece they use (`SealantWorkspaces`,
 * `SealantRuns`, …); only a caller that acts for a named user holds this whole.
 */
export type SealantClientShape = SealantWorkspacesShape &
  SealantWorkspaceAccessShape &
  SealantCapturesShape &
  SealantRunsShape &
  SealantProcessesShape &
  SealantControlPlaneShape;

/** Every platform service, under the creator rule: what the composition root provides. */
export type SealantPlatformServices =
  | SealantWorkspaces
  | SealantWorkspaceAccess
  | SealantCaptures
  | SealantRuns
  | SealantProcesses
  | SealantControlPlane;

/** Every platform service as the principal in context: what the creator rule's layer reads. */
export type PrincipalSealantPlatformServices =
  | PrincipalSealantWorkspaces
  | PrincipalSealantWorkspaceAccess
  | PrincipalSealantCaptures
  | PrincipalSealantRuns
  | PrincipalSealantProcesses
  | PrincipalSealantControlPlane;

/**
 * The platform as the Sealant user `ownerOf` names when each call runs. Every call runs on the
 * process's one SDK context (`sdk`) as that owner (`ActingOwner`); `facadeFor` serves the verbs
 * only the facade composes. Building one is a handful of closures: nothing is opened.
 */
const makeClient = (
  env: SealantEnvShape,
  sdk: Context.Context<SdkServices>,
  ownerOf: Effect.Effect<string, SealantPlatformError>,
  features: () => Effect.Effect<SealantFeatures, SealantPlatformError>,
): SealantClientShape => {
  const call = makePlatformCall(env, sdk, ownerOf, features);
  const runs = makeRuns(call);
  return {
    ...makeWorkspaces(call),
    ...makeWorkspaceAccess(call),
    ...makeCaptures(call),
    ...runs,
    ...makeProcesses(call, runs),
    ...makeControlPlane(call),
  };
};

// ─── Per-user clients ────────────────────────────────────────────────────────

/** A Sealant user's credentials, as the settings page and `mend accounts` show them. */
export interface ConnectedAccountsApi {
  readonly list: () => Effect.Effect<ReadonlyArray<ConnectedAccount>, SealantPlatformError>;
  readonly connect: (
    input: ConnectAccountInput,
  ) => Effect.Effect<ConnectedAccount, SealantPlatformError>;
  readonly disconnect: (id: string) => Effect.Effect<ConnectedAccount, SealantPlatformError>;
}

/** One SSH public key the platform holds for a user; never carries the key material. */
export type PlatformSshKey = SshKey;

/** A user's SSH public keys on the platform — what the workspace SSH gateway resolves. */
export interface SshKeysApi {
  /** Idempotent per owner: re-offering the same key returns the existing row. */
  readonly ensure: (input: {
    readonly publicKey: string;
    readonly name?: string;
  }) => Effect.Effect<SshKey, SealantPlatformError>;
  readonly list: () => Effect.Effect<ReadonlyArray<SshKey>, SealantPlatformError>;
  /**
   * Archive one of the owner's keys; the gateway resolves keys per connection, so the next
   * connection offering it is refused. Null when the owner holds no active key with that id.
   */
  readonly remove: (sshKeyId: string) => Effect.Effect<SshKey | null, SealantPlatformError>;
}

/**
 * One client per Sealant user, built on first use and kept for the process
 * (docs/SEALANT-IDENTITY.md). Mend authenticates as a service principal; each
 * user's client is the same service key with that user's Sealant id as owner.
 * The Sealant user is provisioned on first use (`users.ensure`, idempotent on
 * the Mend account's email) and the mapping recorded in the identity store.
 */
export class SealantClients extends Context.Service<
  SealantClients,
  {
    /** The platform as a Mend user. Fails with code `UNKNOWN_USER` when the account is gone. */
    readonly forUser: (userId: string) => Effect.Effect<SealantClientShape, SealantPlatformError>;
    /** The platform for the principal in context. Fails with code `NO_PRINCIPAL` when unset. */
    readonly forPrincipal: () => Effect.Effect<SealantClientShape, SealantPlatformError>;
    /** The Sealant user id a Mend user acts as, provisioning it on first use. */
    readonly sealantUserId: (userId: string) => Effect.Effect<string, SealantPlatformError>;
    /** The user's Claude / Codex / GitHub accounts on the platform. */
    readonly connectedAccounts: (userId: string) => ConnectedAccountsApi;
    /** Workspace SSH gateway connect coordinates; null when the deployment exposes none. */
    readonly workspaceSshInfo: () => Effect.Effect<WorkspaceSshInfo | null, SealantPlatformError>;
    /** The user's SSH public keys — what the workspace SSH gateway resolves a connection to. */
    readonly sshKeys: (userId: string) => SshKeysApi;
    /**
     * The key sealant keeps an image's per-person capability under (`workspaces.imageKey`): computed
     * from the create's image-shaping parts alone, with no call. The SDK builds the whole create
     * request to compute it, so options it would refuse at create fail here too, with its words.
     */
    readonly imageKey: (options: CreateOptions) => Effect.Effect<string, SealantPlatformError>;
    /**
     * What `create(options)` would build for the Mend user, read before the create
     * (`workspaces.inspectImage`, docs/adr/0016 decision 1): one call, nothing created.
     */
    readonly inspectImage: (
      userId: string,
      options: CreateOptions,
    ) => Effect.Effect<WorkspaceImageInspection, SealantPlatformError>;
    /**
     * What the control plane can do that an older one cannot (`sealant.features()`, sealant
     * 0.39.0-next.706): its as-user routes, the dotfiles verb, partial puts, pi's and opencode's
     * logins and the capture owner map. Read once and kept five minutes by the SDK.
     */
    readonly controlPlaneFeatures: () => Effect.Effect<SealantFeatures, SealantPlatformError>;
    /**
     * The runtimes sealant launches workspaces on and what each supports (`workspaces.runtimes()`,
     * sealant 0.40.0-next.870), with the service key. Read it through `WorkspaceRuntimesReport`,
     * which keeps the answer for a minute.
     */
    readonly workspaceRuntimes: () => Effect.Effect<WorkspaceRuntimes, SealantPlatformError>;
    /**
     * Binds a Mend account's Sealant user to their person, once (`users.bindPerson`, sealant#348):
     * what sealant checks `sshAsOwner` against. `bound` when sealant holds exactly this binding,
     * `refused` when sealant holds another (409: a different binding, or this person id or uid is
     * another user's).
     */
    readonly bindPerson: (
      userId: string,
      person: PersonBindingInput,
    ) => Effect.Effect<"bound" | "refused", SealantPlatformError>;
    /**
     * The Boat accounts sealant keeps beside its default one (SLNT-790), with the service key: a key
     * goes in as `Redacted` and never comes out.
     */
    readonly createBoatAccount: BoatAccountsApi["create"];
    readonly listBoatAccounts: BoatAccountsApi["list"];
    readonly rotateBoatAccountKey: BoatAccountsApi["rotateKey"];
    readonly removeBoatAccount: BoatAccountsApi["remove"];
    readonly checkBoatAccount: BoatAccountsApi["check"];
    readonly proveBoatAccount: BoatAccountsApi["prove"];
    readonly boatInstallKey: BoatAccountsApi["installKey"];
    readonly checkBoatInstallKey: BoatAccountsApi["checkInstallKey"];
    readonly setBoatAccountOrganization: BoatAccountsApi["setOrganization"];
  }
>()("@mend/sealant/SealantClients") {}

/** A person as sealant binds a user to one: owner-map id (the account id), uid and home. */
export interface PersonBindingInput {
  readonly id: string;
  readonly uid: number;
  readonly home: string;
}

const toConnectedAccount = (wire: {
  readonly connectedAccountId: string;
  readonly provider: ConnectedAccount["provider"];
  readonly name: string;
  readonly kind: string;
  readonly status: ConnectedAccount["status"];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly connectedAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
  readonly isDefault?: boolean | undefined;
  readonly login?: LoginClass | undefined;
}) =>
  new ConnectedAccount({
    id: wire.connectedAccountId,
    provider: wire.provider,
    name: wire.name,
    kind: wire.kind,
    status: wire.status,
    metadata: wire.metadata,
    connectedAt: new Date(wire.connectedAt),
    updatedAt: new Date(wire.updatedAt),
    lastUsedAt: wire.lastUsedAt === null ? null : new Date(wire.lastUsedAt),
    isDefault: isChosenDefault(wire),
    ...(wire.login === undefined ? {} : { login: wire.login }),
  });

/** Whether sealant stores a Claude or Codex API key and places it in a person's home. */
export const takesApiKeyLogins = (features: SealantFeatures): boolean =>
  features.connectedAccountApiKeys && features.connectedAccountLoginClass;

const ENDPOINTS_UNSUPPORTED =
  "This Mend server's Sealant cannot send a key's requests to an endpoint yet, so nothing was sent. Connect the key without an endpoint, or ask the person who runs Mend to upgrade Sealant.";

const API_KEYS_UNSUPPORTED =
  "This Mend server's Sealant does not run sessions on an API key yet, so nothing was sent. Connect a subscription, or ask the person who runs Mend to upgrade Sealant.";
const toSshKey = (wire: {
  readonly sshKeyId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}): SshKey => ({
  sshKeyId: wire.sshKeyId,
  ownerUserId: wire.ownerUserId,
  name: wire.name,
  algorithm: wire.algorithm,
  fingerprint: wire.fingerprint,
  createdAt: wire.createdAt,
});
export const SealantClientsLive: Layer.Layer<
  SealantClients,
  never,
  SealantEnv | SealantIdentityStore | SdkServices
> = Layer.effect(
  SealantClients,
  Effect.gen(function* () {
    const env = yield* SealantEnv;
    const identities = yield* SealantIdentityStore;
    // The SDK's Effect services, one instance for the process: every flat call below runs on it,
    // for whichever owner it names. Exactly these three: a context captured whole here would
    // carry the layer's own scope and span over the caller's, and a session attached in it
    // would live as long as the server instead of as long as its caller's scope.
    const sdk: Context.Context<SdkServices> = Context.make(
      SealantApiClient,
      yield* SealantApiClient,
    ).pipe(
      Context.add(Workspaces, yield* Workspaces),
      Context.add(Runs, yield* Runs),
      Context.add(Sessions, yield* Sessions),
    );

    // The one service-level facade: features, image keys, runtimes and Boat accounts, which the SDK
    // composes only on its facade. Bound to no owner on purpose, and asked at the operation's own
    // priority: nothing per person goes through it.
    const admin = yield* Effect.acquireRelease(
      Effect.sync(() => new Sealant(publicConfigOf(env))),
      (client) => Effect.promise(() => client.close()),
    );
    const adminContext = sdk;
    const readFeatures = () => wrap(() => admin.features());

    const sealantUserIdFor = Effect.fnUntraced(function* (userId: string) {
      const recorded = yield* identities.sealantUserId(userId);
      if (recorded !== null) return recorded;
      const user = yield* identities.user(userId);
      if (user === null) {
        return yield* platformFailure("UNKNOWN_USER", `Mend user ${userId} does not exist`);
      }
      const ensured = yield* ensureUserOp({ email: user.email, name: user.name }).pipe(
        Effect.provideContext(sdk),
        Effect.mapError(toPlatformError),
      );
      yield* identities.record(userId, ensured.userId);
      yield* Effect.logInfo("sealant identity: mapped user").pipe(
        Effect.annotateLogs({
          userId,
          sealantUserId: ensured.userId,
          created: ensured.created,
        }),
      );
      return ensured.userId;
    });

    /** The Sealant user the principal in context acts as, read when the call runs. */
    const principalOwner = Effect.gen(function* () {
      const principal = yield* SealantPrincipal;
      switch (principal.kind) {
        case "user":
          return yield* sealantUserIdFor(principal.userId);
        case "none":
          return yield* platformFailure(
            "NO_PRINCIPAL",
            "Sealant call made without a principal (docs/SEALANT-IDENTITY.md)",
          );
      }
    });

    // One client for every principal: each call reads whose it is when it runs.
    const current = makeClient(env, sdk, principalOwner, readFeatures);

    const forUser = Effect.fnUntraced(function* (userId: string) {
      const sealantUserId = yield* sealantUserIdFor(userId);
      return makeClient(env, sdk, Effect.succeed(sealantUserId), readFeatures);
    });

    const forPrincipal = Effect.fnUntraced(function* () {
      const principal = yield* SealantPrincipal;
      if (principal.kind === "none") {
        return yield* platformFailure(
          "NO_PRINCIPAL",
          "Sealant call made without a principal (docs/SEALANT-IDENTITY.md)",
        );
      }
      return current;
    });

    const connectedAccounts = (userId: string): ConnectedAccountsApi => {
      const listOf = (ownerUserId: string) =>
        listConnectedAccountsOp(ownerUserId).pipe(
          Effect.map((response) => response.items.map(toConnectedAccount)),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
      /**
       * sealant refuses a connect with no target once a person holds several, so one meant for the
       * chosen login names `default`, which sealant resolves to it. A sealant that knows login classes
       * picks the account of the secret's own class instead, so a key never replaces a
       * subscription: there the connect names no account.
       */
      const targetOf = Effect.fnUntraced(function* (
        ownerUserId: string,
        input: ConnectAccountInput,
        features: SealantFeatures,
      ) {
        if (input.name !== undefined && input.accountId !== undefined) {
          return yield* new SealantPlatformError({
            code: "connected-account-target-conflict",
            status: 400,
            message: "A connect names an account or gives its id, not both.",
            cause: null,
          });
        }
        if (input.name !== undefined) return { name: input.name };
        if (input.accountId !== undefined) {
          if (features.connectedAccountDefaults) return { accountId: input.accountId };
          const accounts = yield* listOf(ownerUserId);
          const account = accounts.find((candidate) => candidate.id === input.accountId);
          if (account === undefined) {
            return yield* new SealantPlatformError({
              code: "connected-account-not-found",
              status: 404,
              message: `No connected account ${input.accountId} of yours.`,
              cause: null,
            });
          }
          return { name: account.name };
        }
        if (!features.connectedAccountDefaults || features.connectedAccountLoginClass) return {};
        const choice = loginChoiceOf(yield* listOf(ownerUserId), input.provider);
        switch (choice._tag) {
          case "none":
            return {};
          case "chosen":
            return { name: "default" };
          case "unchosen": {
            const [only, ...others] = choice.accounts;
            if (others.length === 0) return { accountId: only.id, makeDefault: true };
            const summary = unchosenLoginSummary(input.provider, choice.accounts.length);
            return yield* new SealantPlatformError({
              code: "connected-account-ambiguous",
              status: 409,
              message: `${summary.wordsAndSessionUse} ${summary.remedy}`,
              cause: null,
            });
          }
        }
      });
      /** What a connect asks of sealant beyond its target, refused here when sealant cannot do it. */
      const classOf = Effect.fnUntraced(function* (
        input: ConnectAccountInput,
        features: SealantFeatures,
      ) {
        if (input.login === "api-key" && !takesApiKeyLogins(features)) {
          return yield* new SealantPlatformError({
            code: "connected-account-api-keys-unsupported",
            status: 400,
            message: API_KEYS_UNSUPPORTED,
            cause: null,
          });
        }
        if (input.endpoint !== undefined && !features.connectedAccountEndpoints) {
          return yield* new SealantPlatformError({
            code: "connected-account-endpoints-unsupported",
            status: 400,
            message: ENDPOINTS_UNSUPPORTED,
            cause: null,
          });
        }
        if (input.makeDefault === true && !features.connectedAccountDefaults) {
          return yield* new SealantPlatformError({
            code: "connected-account-defaults-unsupported",
            status: 400,
            message:
              "This Mend server's Sealant cannot choose a default login, so nothing was sent. Connect it without choosing it as your default.",
            cause: null,
          });
        }
        return {
          ...(input.login === undefined || !features.connectedAccountLoginClass
            ? {}
            : { login: input.login }),
          ...(input.makeDefault === undefined ? {} : { makeDefault: input.makeDefault }),
          ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
        };
      });
      const connect = Effect.fn("SealantClients.connect")(function* (input: ConnectAccountInput) {
        const ownerUserId = yield* sealantUserIdFor(userId);
        const features = yield* wrap(() => admin.features());
        const loginClass = yield* classOf(input, features);
        const target = yield* targetOf(ownerUserId, input, features);
        return yield* createConnectedAccountOp({
          ownerUserId,
          provider: input.provider,
          secret: input.secret,
          ...loginClass,
          ...target,
        }).pipe(
          Effect.map(toConnectedAccount),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
      });
      /**
       * Removing a person's chosen login leaves the provider with no default, and their sessions
       * refuse to start. When exactly one usable login of that provider is left, it becomes the
       * default, since no other choice is possible.
       */
      const chooseTheOneLeft = Effect.fnUntraced(function* (
        ownerUserId: string,
        removed: ConnectedAccount,
        before: ReadonlyArray<ConnectedAccount>,
      ) {
        if (!removed.isDefault) return;
        const [left, ...more] = before.filter(
          (account) =>
            account.provider === removed.provider &&
            account.id !== removed.id &&
            account.status === "active",
        );
        if (left === undefined || more.length > 0) return;
        const features = yield* wrap(() => admin.features());
        if (!features.connectedAccountDefaults) return;
        yield* setConnectedAccountDefaultOp(removed.provider, {
          ownerUserId,
          connectedAccountId: left.id,
        }).pipe(Effect.provideContext(adminContext), Effect.mapError(toPlatformError));
      });
      const disconnect = Effect.fnUntraced(function* (id: string) {
        const ownerUserId = yield* sealantUserIdFor(userId);
        const before = yield* listOf(ownerUserId);
        const archived = yield* archiveConnectedAccountOp(id, ownerUserId).pipe(
          Effect.map(toConnectedAccount),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
        const removed = before.find((account) => account.id === id);
        if (removed !== undefined) {
          yield* chooseTheOneLeft(ownerUserId, removed, before).pipe(
            Effect.catchTag("SealantPlatformError", (error) =>
              Effect.logWarning("sealant: the login left was not chosen as the default").pipe(
                Effect.annotateLogs({ provider: removed.provider, code: error.code }),
              ),
            ),
          );
        }
        return archived;
      });
      return {
        list: () => sealantUserIdFor(userId).pipe(Effect.flatMap(listOf)),
        connect,
        disconnect,
      };
    };

    const workspaceSshInfo = Effect.fnUntraced(function* () {
      const state = yield* getSetupStateOp().pipe(
        Effect.provideContext(adminContext),
        Effect.mapError(toPlatformError),
      );
      return state.sshGateway === null
        ? null
        : {
            host: state.sshGateway.host,
            port: state.sshGateway.port,
            usernamePrefix: state.sshGateway.usernamePrefix,
          };
    });

    const sshKeys = (userId: string): SshKeysApi => {
      const withOwner = <A>(
        run: (ownerUserId: string) => Effect.Effect<A, unknown, SealantApiClient>,
      ): Effect.Effect<A, SealantPlatformError> =>
        sealantUserIdFor(userId).pipe(
          Effect.flatMap((ownerUserId) =>
            run(ownerUserId).pipe(
              Effect.provideContext(adminContext),
              Effect.mapError(toPlatformError),
            ),
          ),
        );
      return {
        ensure: (input) =>
          withOwner((ownerUserId) =>
            createSshKeyOp({
              ownerUserId,
              publicKey: input.publicKey,
              ...(input.name === undefined ? {} : { name: input.name }),
            }).pipe(Effect.map(toSshKey)),
          ),
        list: () =>
          withOwner((ownerUserId) =>
            listSshKeysOp(ownerUserId).pipe(Effect.map((response) => response.items.map(toSshKey))),
          ),
        // sealant archives only a row that is the owner's and still active; any other id is its 404.
        remove: (sshKeyId) =>
          withOwner((ownerUserId) =>
            archiveSshKeyOp(sshKeyId, ownerUserId).pipe(
              Effect.map(toSshKey),
              Effect.catchTag("SshKeyNotFoundError", () => Effect.succeed(null)),
            ),
          ),
      };
    };

    const imageKey = (options: CreateOptions) =>
      Effect.try({ try: () => admin.workspaces.imageKey(options), catch: toPlatformError });

    const inspectImage = Effect.fn("SealantClients.inspectImage")(function* (
      userId: string,
      options: CreateOptions,
    ) {
      // A facade as the user, for this one read: `inspectImage` plans the create exactly as that
      // user's create would, and only the facade turns `CreateOptions` into that plan.
      const ownerUserId = yield* sealantUserIdFor(userId);
      return yield* Effect.scoped(
        Effect.flatMap(facadeFor(env, ownerUserId), (facade) =>
          wrap(() => facade.workspaces.inspectImage(options)),
        ),
      );
    });

    const boatAccounts = makeBoatAccountsApi(admin, toPlatformError);

    const controlPlaneFeatures = readFeatures;

    const workspaceRuntimes = Effect.fnUntraced(function* () {
      return toWorkspaceRuntimes(yield* wrap(() => admin.workspaces.runtimes()));
    });

    const bindPerson = Effect.fnUntraced(function* (userId: string, person: PersonBindingInput) {
      const sealantUserId = yield* sealantUserIdFor(userId);
      return yield* bindUserPersonOp(sealantUserId, {
        id: person.id,
        uid: person.uid,
        home: person.home,
      }).pipe(
        Effect.provideContext(sdk),
        Effect.as("bound" as const),
        // sealant holds another binding: a different one for this user, or this person's for another.
        Effect.catchTag("UserPersonConflictError", () => Effect.succeed("refused" as const)),
        Effect.mapError(toPlatformError),
      );
    });

    return {
      forUser,
      forPrincipal,
      sealantUserId: sealantUserIdFor,
      connectedAccounts,
      workspaceSshInfo,
      sshKeys,
      imageKey,
      inspectImage,
      controlPlaneFeatures,
      workspaceRuntimes,
      bindPerson,
      createBoatAccount: boatAccounts.create,
      listBoatAccounts: boatAccounts.list,
      rotateBoatAccountKey: boatAccounts.rotateKey,
      removeBoatAccount: boatAccounts.remove,
      checkBoatAccount: boatAccounts.check,
      proveBoatAccount: boatAccounts.prove,
      boatInstallKey: boatAccounts.installKey,
      checkBoatInstallKey: boatAccounts.checkInstallKey,
      setBoatAccountOrganization: boatAccounts.setOrganization,
    };
  }),
);

// ─── The principal's platform ────────────────────────────────────────────────

/**
 * The platform services for whichever principal is in context: `SealantClients.forPrincipal`'s
 * one client, which reads the principal at each call, so one layer serves every request and every
 * session fiber. A call made for nobody fails with `NO_PRINCIPAL` before anything is sent.
 */
/** `PrincipalSealantWorkspaces` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantWorkspacesLive: Layer.Layer<
  PrincipalSealantWorkspaces,
  never,
  SealantClients
> = Layer.effect(
  PrincipalSealantWorkspaces,
  Effect.map(SealantClients, (clients) => workspacesVia(clients.forPrincipal())),
);

/** `PrincipalSealantWorkspaceAccess` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantWorkspaceAccessLive: Layer.Layer<
  PrincipalSealantWorkspaceAccess,
  never,
  SealantClients
> = Layer.effect(
  PrincipalSealantWorkspaceAccess,
  Effect.map(SealantClients, (clients) => workspaceAccessVia(clients.forPrincipal())),
);

/** `PrincipalSealantCaptures` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantCapturesLive: Layer.Layer<
  PrincipalSealantCaptures,
  never,
  SealantClients
> = Layer.effect(
  PrincipalSealantCaptures,
  Effect.map(SealantClients, (clients) => capturesVia(clients.forPrincipal())),
);

/** `PrincipalSealantRuns` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantRunsLive: Layer.Layer<PrincipalSealantRuns, never, SealantClients> =
  Layer.effect(
    PrincipalSealantRuns,
    Effect.map(SealantClients, (clients) => runsVia(clients.forPrincipal())),
  );

/** `PrincipalSealantProcesses` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantProcessesLive: Layer.Layer<
  PrincipalSealantProcesses,
  never,
  SealantClients
> = Layer.effect(
  PrincipalSealantProcesses,
  Effect.map(SealantClients, (clients) => processesVia(clients.forPrincipal())),
);

/** `PrincipalSealantControlPlane` for whichever principal is in context (`SealantClients.forPrincipal`). */
export const PrincipalSealantControlPlaneLive: Layer.Layer<
  PrincipalSealantControlPlane,
  never,
  SealantClients
> = Layer.effect(
  PrincipalSealantControlPlane,
  Effect.map(SealantClients, (clients) => controlPlaneVia(clients.forPrincipal())),
);

/** Every `PrincipalSealant*` service, over one `SealantClients`. */
export const PrincipalSealantPlatformLive: Layer.Layer<
  PrincipalSealantPlatformServices,
  never,
  SealantClients
> = Layer.mergeAll(
  PrincipalSealantWorkspacesLive,
  PrincipalSealantWorkspaceAccessLive,
  PrincipalSealantCapturesLive,
  PrincipalSealantRunsLive,
  PrincipalSealantProcessesLive,
  PrincipalSealantControlPlaneLive,
);

/** sealant's report, as Mend's own type: the one place the SDK's shape is read. */
export const toWorkspaceRuntimes = (report: SdkWorkspaceRuntimes): WorkspaceRuntimes =>
  new WorkspaceRuntimes({
    default: report.default,
    runtimes: report.runtimes.map((support) => new RuntimeSupport(support)),
  });

/**
 * The principal's platform and the per-user clients over the process environment, for the
 * application composition root: callers yield either. The principal's services are given the same
 * `SealantClientsLive` const, so all of them share one instance.
 */
export const SealantLiveFromEnv: Layer.Layer<
  PrincipalSealantPlatformServices | SealantClients,
  Config.ConfigError,
  SealantIdentityStore
> = Layer.mergeAll(
  SealantClientsLive,
  PrincipalSealantPlatformLive.pipe(Layer.provide(SealantClientsLive)),
).pipe(Layer.provide(SealantSdkLayer), Layer.provide(SealantEnv.layer));
