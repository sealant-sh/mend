import type { AccessPoliciesRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import { Layer } from "effect";

import { AccessPolicies, AccessPolicyStore } from "./access-policy.ts";

/**
 * Standard for every session and project, with nothing revoked: what every install had before
 * Access policies. For a world with no stored policies (a test's); a server reads its database.
 */
export const AccessPoliciesStandardLayer: Layer.Layer<AccessPolicies | AccessPolicyStore> =
  Layer.mergeAll(AccessPolicies.layerStandard, AccessPolicyStore.layerStandard);

/**
 * The database-backed policies: a session reads its worktree's pin less the organization's
 * revocations, and a launch reads the project's own copy. What the server provides.
 */
export const AccessPoliciesLayer: Layer.Layer<
  AccessPolicies | AccessPolicyStore,
  never,
  AccessPoliciesRepo | WorktreesRepo | SessionsRepo
> = Layer.mergeAll(AccessPolicyStore.layer, AccessPolicies.layer);
