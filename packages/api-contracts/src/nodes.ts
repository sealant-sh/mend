import { OrganizationId } from "@mend/domain";
import {
  ComputeNode,
  ComputeNodePairing,
  ComputeNodeScope,
  ComputePlacementPreference,
  ComputePlacementTarget,
  RevokedComputeNode,
} from "@mend/domain/workbench";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware, PersonCredentialOnly } from "./common.ts";
import { SealantUnavailable } from "./system.ts";

/** Request body for minting a single-use pairing code for a paired compute node (ADR 0030). */
export class CreateNodePairingRequest extends Schema.Class<CreateNodePairingRequest>(
  "CreateNodePairingRequest",
)({
  name: Schema.String,
  /** Explicit scope required on every pairing (never defaulted silently). */
  scope: ComputeNodeScope,
  organizationId: Schema.optionalKey(Schema.NullOr(OrganizationId)),
  ttlSeconds: Schema.optionalKey(Schema.Int),
}) {}

/** The caller's saved compute placement defaults (account-wide and per-device). */
export class ComputePlacementPreferenceView extends Schema.Class<ComputePlacementPreferenceView>(
  "ComputePlacementPreferenceView",
)({
  account: Schema.NullOr(ComputePlacementPreference),
  device: Schema.NullOr(ComputePlacementPreference),
  effective: Schema.NullOr(ComputePlacementPreference),
}) {}

/** Save a default compute placement for the account or for a specific paired device. */
export class SetComputePlacementRequest extends Schema.Class<SetComputePlacementRequest>(
  "SetComputePlacementRequest",
)({
  target: ComputePlacementTarget,
  deviceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
}) {}

/** A paired compute node or placement request rejected due to invalid input or ownership. */
export class NodeRejected extends Schema.TaggedError<NodeRejected>()(
  "NodeRejected",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/**
 * Paired personal compute nodes (`mend node`, ADR 0030) and per-device/account compute placement
 * defaults. Pairing and revocation require a person's own sign-in (`PersonCredentialOnly`); access
 * keys cannot pair or revoke personal compute nodes.
 */
export const nodesGroup = HttpApiGroup.make("nodes")
  .add(
    HttpApiEndpoint.post("createPairing", "/nodes/pairings", {
      payload: CreateNodePairingRequest,
      success: ComputeNodePairing,
      error: [NodeRejected, SealantUnavailable],
    }).middleware(PersonCredentialOnly),
  )
  .add(
    HttpApiEndpoint.get("list", "/nodes", {
      success: Schema.Array(ComputeNode),
      error: [SealantUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.get("get", "/nodes/:nodeId", {
      params: { nodeId: Schema.String },
      success: ComputeNode,
      error: [NotFound, SealantUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.delete("revoke", "/nodes/:nodeId", {
      params: { nodeId: Schema.String },
      success: RevokedComputeNode,
      error: [NotFound, SealantUnavailable],
    }).middleware(PersonCredentialOnly),
  )
  .add(
    HttpApiEndpoint.get("getPlacement", "/me/compute-placement", {
      query: { deviceId: Schema.optionalKey(Schema.String) },
      success: ComputePlacementPreferenceView,
    }),
  )
  .add(
    HttpApiEndpoint.put("setPlacement", "/me/compute-placement", {
      payload: SetComputePlacementRequest,
      success: ComputePlacementPreferenceView,
      error: [NodeRejected],
    }).middleware(PersonCredentialOnly),
  )
  .add(
    HttpApiEndpoint.delete("clearPlacement", "/me/compute-placement", {
      query: { deviceId: Schema.optionalKey(Schema.String) },
      success: ComputePlacementPreferenceView,
    }).middleware(PersonCredentialOnly),
  )
  .middleware(AuthMiddleware);
