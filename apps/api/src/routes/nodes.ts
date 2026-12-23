import {
  accessKeyIdOf,
  ComputePlacementPreferenceView,
  CurrentUser,
  deviceIdOf,
  MendApi,
  NodeRejected,
  NotFound,
  SealantUnavailable,
} from "@mend/api-contracts";
import {
  AuditEventsRepo,
  ComputePlacementRepo,
  FencedNodePreservationsRepo,
  type FencedNodePreservationRow,
  OrganizationMembersRepo,
  SessionChannelTokensRepo,
  UserEvents,
} from "@mend/db";
import { OrganizationId } from "@mend/domain";
import { SealantNodes, SealantPlatformError } from "@mend/sealant";
import { Cause, Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { signInOf } from "../access.ts";

const mapNodeError = (error: SealantPlatformError) =>
  error.status !== null && error.status >= 400 && error.status < 500
    ? new NodeRejected({ message: error.message })
    : new SealantUnavailable({ code: error.code, message: error.message });

const mapLookupError = (nodeId: string) => (error: SealantPlatformError) =>
  error.status === 404
    ? new NotFound({ id: nodeId })
    : new SealantUnavailable({ code: error.code, message: error.message });

const toPlacementView = (snapshot: {
  readonly account: ComputePlacementPreferenceView["account"];
  readonly device: ComputePlacementPreferenceView["device"];
  readonly effective: ComputePlacementPreferenceView["effective"];
}) =>
  new ComputePlacementPreferenceView({
    account: snapshot.account,
    device: snapshot.device,
    effective: snapshot.effective,
  });

/**
 * Paired personal compute nodes (`mend node`, ADR 0030) and per-device/account compute placement
 * preferences. All node mutations act as the signed-in caller; pairing and revocation are gated
 * by `PersonCredentialOnly` in the contract.
 */
export const NodesHandlers = HttpApiBuilder.group(MendApi, "nodes", (handlers) =>
  handlers
    .handle("createPairing", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const nodes = yield* SealantNodes;
        const organizations = yield* OrganizationMembersRepo;
        const userEvents = yield* UserEvents;

        const name = payload.name.trim();
        if (name.length === 0) {
          return yield* new NodeRejected({ message: "Node name must not be empty." });
        }
        if (
          payload.ttlSeconds !== undefined &&
          (payload.ttlSeconds < 30 || payload.ttlSeconds > 3600)
        ) {
          return yield* new NodeRejected({
            message: "Pairing code lifetime must be between 30 and 3600 seconds.",
          });
        }

        let organizationId: string | null = null;
        let callerRole: "owner" | "member" | null = null;
        if (payload.organizationId !== undefined && payload.organizationId !== null) {
          const role = yield* organizations.roleOf(payload.organizationId, caller.user.id);
          if (role === null) {
            return yield* new NodeRejected({
              message: "You are not a member of the requested organization.",
            });
          }
          organizationId = payload.organizationId;
          callerRole = role;
        } else if (payload.organizationId === undefined) {
          const active = yield* organizations.activeMembership(signInOf(caller));
          organizationId = active?.organization.id ?? null;
          callerRole = active?.role ?? null;
        }

        if (payload.scope === "organization") {
          if (organizationId === null) {
            return yield* new NodeRejected({
              message: "Team machines require an active organization.",
            });
          }
          if (callerRole !== "owner") {
            return yield* new NodeRejected({
              message: "Only organization owners can pair team machines.",
            });
          }
        }

        const pairing = yield* nodes
          .pair(caller.user.id, {
            name,
            scope: payload.scope,
            organizationId,
            ...(payload.ttlSeconds === undefined ? {} : { ttlSeconds: payload.ttlSeconds }),
          })
          .pipe(Effect.mapError(mapNodeError));

        yield* userEvents
          .changed(caller.user.id, "accounts")
          .pipe(Effect.ignore({ log: "Debug", message: "nodes: notify pairing failed; skipped" }));
        return pairing;
      }),
    )
    .handle("list", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const nodes = yield* SealantNodes;
        const organizations = yield* OrganizationMembersRepo;
        const active = yield* organizations.activeMembership(signInOf(caller));
        const activeOrgId = active?.organization.id ?? null;
        const allNodes = yield* nodes
          .list(caller.user.id, activeOrgId === null ? undefined : { organizationId: activeOrgId })
          .pipe(
            Effect.mapError(
              (error) => new SealantUnavailable({ code: error.code, message: error.message }),
            ),
          );
        // An organization-scoped access key sees only nodes bound to its own organization.
        if (accessKeyIdOf(caller.credential) !== undefined) {
          if (activeOrgId === null) return [];
          return allNodes.filter((node) => node.organizationId === activeOrgId);
        }
        return allNodes;
      }),
    )
    .handle("get", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const nodes = yield* SealantNodes;
        const organizations = yield* OrganizationMembersRepo;
        const active = yield* organizations.activeMembership(signInOf(caller));
        const activeOrgId = active?.organization.id ?? null;
        const found = yield* nodes
          .get(
            caller.user.id,
            params.nodeId,
            activeOrgId === null ? undefined : { organizationId: activeOrgId },
          )
          .pipe(Effect.mapError(mapLookupError(params.nodeId)));
        if (accessKeyIdOf(caller.credential) !== undefined) {
          if (activeOrgId === null || found.organizationId !== activeOrgId) {
            return yield* new NotFound({ id: params.nodeId });
          }
        }
        return found;
      }),
    )
    .handle("revoke", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const nodes = yield* SealantNodes;
        const organizations = yield* OrganizationMembersRepo;
        const audit = yield* AuditEventsRepo;
        const fencedPreservations = yield* FencedNodePreservationsRepo;
        const sessionChannelTokens = yield* SessionChannelTokensRepo;
        const userEvents = yield* UserEvents;

        const active = yield* organizations.activeMembership(signInOf(caller));
        const activeOrgId = active?.organization.id ?? null;
        const scopeOpts =
          activeOrgId !== null && active?.role === "owner"
            ? { organizationId: activeOrgId }
            : undefined;

        const revoked = yield* nodes
          .revoke(caller.user.id, params.nodeId, scopeOpts)
          .pipe(Effect.mapError(mapLookupError(params.nodeId)));

        const revokedRows = yield* fencedPreservations
          .markNodeRevoked(revoked.node.id)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "nodes: clearing fenced preservations on revoke failed; skipped",
              ).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                Effect.as<ReadonlyArray<FencedNodePreservationRow>>([]),
              ),
            ),
          );
        for (const row of revokedRows) {
          yield* sessionChannelTokens.revokeLaunch(row.fencedLaunchId ?? row.sessionId).pipe(
            Effect.ignoreCause({
              log: "Warn",
              message: "nodes: revoking fenced launch token on node revoke failed; skipped",
            }),
          );
        }

        const activeMembership =
          revoked.node.organizationId === null
            ? yield* organizations.activeMembership(signInOf(caller))
            : null;
        const auditOrgId = revoked.node.organizationId ?? activeMembership?.organization.id ?? null;
        if (auditOrgId !== null) {
          yield* audit
            .record({
              organizationId: OrganizationId.make(auditOrgId),
              actorUserId: caller.user.id,
              action: "node.revoked",
              subjectType: "compute_node",
              subjectId: revoked.node.id,
              data: { name: revoked.node.name, disconnected: revoked.disconnected },
            })
            .pipe(Effect.ignore({ log: "Warn", message: "nodes: audit revoke failed; skipped" }));
        }
        yield* userEvents
          .changed(caller.user.id, "accounts")
          .pipe(Effect.ignore({ log: "Debug", message: "nodes: notify revoke failed; skipped" }));
        return revoked;
      }),
    )
    .handle("getPlacement", ({ query }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const placement = yield* ComputePlacementRepo;
        const scopeDeviceId = query.deviceId ?? deviceIdOf(caller.credential) ?? null;
        return toPlacementView(yield* placement.forUser(caller.user.id, scopeDeviceId));
      }),
    )
    .handle("setPlacement", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const placement = yield* ComputePlacementRepo;
        const userEvents = yield* UserEvents;

        if (payload.target.kind === "node" && payload.target.nodeId.trim().length === 0) {
          return yield* new NodeRejected({ message: "Node placement requires a nodeId." });
        }
        const deviceId = payload.deviceId === undefined ? null : payload.deviceId;
        yield* placement.set(caller.user.id, deviceId, payload.target);
        yield* userEvents.changed(caller.user.id, "accounts").pipe(
          Effect.ignore({
            log: "Debug",
            message: "nodes: notify placement change failed; skipped",
          }),
        );
        const viewDeviceId = deviceId ?? deviceIdOf(caller.credential) ?? null;
        return toPlacementView(yield* placement.forUser(caller.user.id, viewDeviceId));
      }),
    )
    .handle("clearPlacement", ({ query }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const placement = yield* ComputePlacementRepo;
        const userEvents = yield* UserEvents;

        const targetDeviceId = query.deviceId ?? null;
        yield* placement.clear(caller.user.id, targetDeviceId);
        yield* userEvents.changed(caller.user.id, "accounts").pipe(
          Effect.ignore({
            log: "Debug",
            message: "nodes: notify placement clear failed; skipped",
          }),
        );
        const viewDeviceId = targetDeviceId ?? deviceIdOf(caller.credential) ?? null;
        return toPlacementView(yield* placement.forUser(caller.user.id, viewDeviceId));
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "nodes">>(),
  Layer.satisfiesErrorType<never>(),
);
