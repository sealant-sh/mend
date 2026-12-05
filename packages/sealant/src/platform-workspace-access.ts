import type {
  WorkspaceCredentialHome,
  WorkspaceCredentialsPutOptions,
  WorkspaceCredentialsPutResult,
  WorkspaceDotfilesApplyOptions,
} from "@sealant/sdk";
import type {
  AccessRevoked,
  ApplyNetworkPolicyOptions,
  NetworkPolicyApplied,
  RevokeAccessOptions,
} from "@sealant/sdk";
import { applyWorkspaceNetworkPolicyOp, revokeWorkspaceAccessOp } from "@sealant/sdk/effect";
import { Effect, Stream } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import { type PlatformCall, platformFailure, wrap } from "./platform-call.ts";
import { type DotfilesApplyReading } from "./platform-readings.ts";


/** What a workspace holds for the people in it: their logins and homes, their dotfiles, its network policy and the access sealant brokers. */
export interface SealantWorkspaceAccessShape {
  /** A person's logins written into a home of the workspace (`POST …/credentials`, ADR 0016). */
  readonly putCredentials: (
    workspaceId: string,
    options: WorkspaceCredentialsPutOptions,
  ) => Effect.Effect<WorkspaceCredentialsPutResult, SealantPlatformError>;
  /** A home's logins and record removed (`DELETE …/credentials`); idempotent. */
  readonly releaseCredentials: (
    workspaceId: string,
    home: string,
  ) => Effect.Effect<{ readonly released: boolean }, SealantPlatformError>;
  /** The homes of the running executor (`GET …/credentials`). */
  readonly listCredentials: (
    workspaceId: string,
  ) => Effect.Effect<ReadonlyArray<WorkspaceCredentialHome>, SealantPlatformError>;
  /**
   * A person's dotfiles applied as their user into their home (`workspace.dotfiles.apply`,
   * ADR 0016 decision 11). Answers once every file is applied; the bootstrap, when one runs, ends
   * with the run `runId` (`waitRun`).
   */
  readonly applyDotfiles: (
    workspaceId: string,
    options: WorkspaceDotfilesApplyOptions,
  ) => Effect.Effect<DotfilesApplyReading, SealantPlatformError>;
  /**
   * Replace a running workspace's network policy and brokered secrets ("Apply updated policy").
   * Revocations sealant holds still win over anything listed here.
   */
  readonly applyNetworkPolicy: (
    workspaceId: string,
    options: ApplyNetworkPolicyOptions,
  ) => Effect.Effect<NetworkPolicyApplied, SealantPlatformError>;
  /** Durably revoke brokered secrets, hosts or every grant of a workspace. */
  readonly revokeAccess: (
    workspaceId: string,
    options: RevokeAccessOptions,
  ) => Effect.Effect<AccessRevoked, SealantPlatformError>;
}

/**
 * What a workspace holds for the people in it: their logins and homes, their dotfiles, its network policy and the access sealant brokers. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`).
 */
export class SealantWorkspaceAccess extends Context.Service<SealantWorkspaceAccess, SealantWorkspaceAccessShape>()(
  "@mend/sealant/SealantWorkspaceAccess",
) {}

/**
 * `SealantWorkspaceAccess` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantWorkspaceAccess extends Context.Service<PrincipalSealantWorkspaceAccess, SealantWorkspaceAccessShape>()(
  "@mend/sealant/PrincipalSealantWorkspaceAccess",
) {}

/** `SealantWorkspaceAccess` as the owner `call` acts for. Building one is a handful of closures. */
export const makeWorkspaceAccess = (call: PlatformCall): SealantWorkspaceAccessShape => {
  const { asOwner, details, onFacade, requireProcessUserRoutes, ownerOf, env, sdk, reading } = call;

  // A person's credential homes and dotfiles are composed on the facade alone (the placement
  // receipts, the feature checks, the apply's wait for its files): one facade per call.
  const putCredentials = Effect.fn("SealantWorkspaceAccess.putCredentials")(
    (workspaceId: string, options: WorkspaceCredentialsPutOptions) =>
      onFacade((sealant) =>
        wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.put(options)),
      ),
  );
  const releaseCredentials = (workspaceId: string, home: string) =>
    onFacade((sealant) =>
      wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.release(home)),
    );
  const listCredentials = (workspaceId: string) =>
    onFacade((sealant) =>
      wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.list()),
    );
  // The bootstrap ends with its run, which `waitRun` follows on the shared services: the facade
  // is closed once every file is applied.
  const applyDotfiles = Effect.fn("SealantWorkspaceAccess.applyDotfiles")(
    (workspaceId: string, options: WorkspaceDotfilesApplyOptions) =>
      onFacade((sealant) =>
        wrap(async () => (await sealant.workspaces.get(workspaceId)).dotfiles.apply(options)),
      ).pipe(
        Effect.map(
          (applied): DotfilesApplyReading => ({
            runId: applied.runId,
            bootstrap:
              applied.bootstrap === null ? null : { processId: applied.bootstrap.processId },
          }),
        ),
      ),
  );
  const applyNetworkPolicy = (workspaceId: string, options: ApplyNetworkPolicyOptions) =>
    asOwner((ownerUserId) =>
      applyWorkspaceNetworkPolicyOp(workspaceId, {
        ownerUserId,
        networkPolicy: options.networkPolicy,
        ...(options.brokeredSecrets === undefined
          ? {}
          : { brokeredSecrets: options.brokeredSecrets }),
        ...(options.brokeredSecretValues === undefined
          ? {}
          : { brokeredSecretValues: options.brokeredSecretValues }),
      }),
    ).pipe(
      Effect.map(
        (answered): NetworkPolicyApplied => ({
          policyHash: answered.policyHash,
          revocationWatermark: answered.revocationWatermark,
          enforcement: answered.enforcement,
          ...(answered.closed === undefined ? {} : { closed: answered.closed }),
        }),
      ),
    );
  const revokeAccess = (workspaceId: string, options: RevokeAccessOptions) => {
    const secretIds = options.secretIds ?? [];
    const hosts = options.hosts ?? [];
    if (secretIds.length === 0 && hosts.length === 0 && options.all !== true) {
      // The control plane's words for the same refusal, said before anything is sent.
      return Effect.fail(
        platformFailure(
          "invalid_revocation",
          "workspace.revokeAccess was rejected: revocation: name secretIds, hosts or all",
        ),
      );
    }
    return asOwner((ownerUserId) =>
      revokeWorkspaceAccessOp(workspaceId, {
        ownerUserId,
        ...(secretIds.length === 0 ? {} : { secretIds: [...secretIds] }),
        ...(hosts.length === 0 ? {} : { hosts: [...hosts] }),
        ...(options.all === true ? { all: true } : {}),
      }),
    ).pipe(
      Effect.map(
        (answered): AccessRevoked => ({
          revocationWatermark: answered.revocationWatermark,
          enforcement: answered.enforcement,
          ...(answered.closed === undefined ? {} : { closed: answered.closed }),
        }),
      ),
    );
  };

  return {
    putCredentials,
    releaseCredentials,
    listCredentials,
    applyDotfiles,
    applyNetworkPolicy,
    revokeAccess,
  };
};

/**
 * `SealantWorkspaceAccess` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const workspaceAccessVia = (current: Effect.Effect<SealantWorkspaceAccessShape, SealantPlatformError>): SealantWorkspaceAccessShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantWorkspaceAccessShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  const viaStream = <A>(
    call: (client: SealantWorkspaceAccessShape) => Stream.Stream<A, SealantPlatformError>,
  ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));
  return {
        putCredentials: (workspaceId, options) =>
          via((c) => c.putCredentials(workspaceId, options)),
        releaseCredentials: (workspaceId, home) =>
          via((c) => c.releaseCredentials(workspaceId, home)),
        listCredentials: (workspaceId) => via((c) => c.listCredentials(workspaceId)),
        applyDotfiles: (workspaceId, options) => via((c) => c.applyDotfiles(workspaceId, options)),
        applyNetworkPolicy: (workspaceId, options) =>
          via((c) => c.applyNetworkPolicy(workspaceId, options)),
        revokeAccess: (workspaceId, options) => via((c) => c.revokeAccess(workspaceId, options)),
  };
};
