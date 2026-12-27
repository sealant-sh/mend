import { workspaceCheckoutPath } from "@mend/domain/workbench";
import { type PlanRepository, planReadsRepositories } from "@sealant/sdk";
import { Effect } from "effect";

import type { PlanRemote } from "../capture-remotes.ts";
import type { CaptureRouteError } from "./errors.ts";
import { featuresRefusal } from "./manifest-format.ts";
import type { PlanGetRequest, PlanGetResponse } from "./wire.ts";

/**
 * Refuses an executor that reads no `repositories`: it would ignore them, make a Git repository of
 * the folder around the checkouts and start an agent on none of the project. Refused before
 * anything is claimed or planned.
 */
export const requireRepositoriesRead = (input: PlanGetRequest) =>
  planReadsRepositories(input)
    ? Effect.void
    : Effect.logWarning(
        "capture channel: plan refused · the worktree has several repositories and this executor reads none",
      ).pipe(Effect.andThen(featuresRefusal(["repositories"])));

/** A checkout's own plan as an entry of its root's. */
export const planRepositoryOf = (
  name: string,
  plan: PlanGetResponse,
  remotes: ReadonlyArray<PlanRemote> = plan.remotes ?? [],
): PlanRepository => ({
  name,
  path: workspaceCheckoutPath(name),
  worktree_id: plan.worktree_id,
  epoch: plan.epoch,
  head: plan.head,
  get_urls: plan.get_urls,
  // The executor's disk is laid out from these plans alone: whatever else is at the path goes.
  existing: "materialise",
  ...(remotes.length === 0 ? {} : { remotes }),
});

/**
 * A root's plan with its checkouts' beside it. The root is claimed first, so its lease is the one
 * two executors of the worktree meet on; each checkout is then claimed for the same launch. A
 * checkout that has to wait fails the whole answer, and the executor's next ask finds the claims
 * already its own.
 */
export const withRepositories = <C extends { readonly name: string }>(
  root: PlanGetResponse,
  checkouts: ReadonlyArray<C>,
  planOf: (checkout: C) => Effect.Effect<PlanGetResponse, CaptureRouteError>,
): Effect.Effect<PlanGetResponse, CaptureRouteError> =>
  // A project's few repositories: their plans read the store and presign, independently.
  Effect.forEach(
    checkouts,
    (checkout) =>
      planOf(checkout).pipe(Effect.map((plan) => planRepositoryOf(checkout.name, plan))),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((repositories) => ({ ...root, repositories })));
