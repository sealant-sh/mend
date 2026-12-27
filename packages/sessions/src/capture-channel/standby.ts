import { BlobStore, keysNeededBy } from "@mend/store";
import { Effect } from "effect";

import { CaptureRouteError, storeError } from "./errors.ts";
import {
  answeredFormat,
  featuresRefusal,
  formatRefusal,
  missingManifestFeatures,
  planFormatOf,
  readerFormatOf,
} from "./manifest-format.ts";
import { refuseOtherLaunch } from "./plan-get.ts";
import { requireRepositoriesRead, withRepositories } from "./plan-repositories.ts";
import { LEASE_EXPIRES_IN_SECS, PRESIGN_TTL_SECONDS } from "./policy.ts";
import type { StandbyScope } from "./scopes.ts";
import type { ChannelDeps } from "./session-context.ts";
import {
  MANIFEST_FEATURES,
  type PlanGetRequest,
  type PlanGetResponse,
  type SessionCaptureApi,
} from "./wire.ts";

const notClaimed = <A>(): Effect.Effect<A, CaptureRouteError> =>
  Effect.fail(
    new CaptureRouteError({
      status: 409,
      reason: "lease-lost",
      message: "a standby executor holds no worktree yet — nothing to ship until it is claimed",
    }),
  );

type StandbyPlanner = StandbyScope["plan"];

/** The routes a standby executor is served (`StandbyScope`). */
export const makeStandbyApi = (channel: ChannelDeps, scope: StandbyScope): SessionCaptureApi => {
  const {
    blobs,
    policy,
    state: { noteUploadAnswers },
  } = channel;
  const launch = scope.launchId ?? scope.executorId;
  /** One root of the standby, planned under its placeholder. */
  const planRoot = Effect.fnUntraced(function* (
    alias: string,
    prepare: StandbyPlanner,
    input: PlanGetRequest,
  ) {
    const plan = yield* prepare(input.platform).pipe(
      Effect.catch(() => storeError("preparing the standby plan")({ _tag: "plan" })),
    );
    const reads = readerFormatOf(input);
    const holds = planFormatOf(plan.manifest);
    if (holds > reads) return yield* formatRefusal(reads, holds);
    const missing = yield* missingManifestFeatures(plan.manifest, plan.manifest, input).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(storeError("reading the standby plan's features", plan.manifestKey)),
    );
    if (missing.length > 0) return yield* featuresRefusal(missing);
    const keys = yield* keysNeededBy(plan.manifest).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(storeError("walking the standby plan", plan.manifestKey)),
    );
    const urls: Record<string, string> = {};
    for (const key of [...keys, plan.manifestKey]) {
      urls[key] = yield* blobs
        .presign(key, "GET", PRESIGN_TTL_SECONDS)
        .pipe(Effect.catch(storeError("presigning a GET", key)));
    }
    return {
      worktree_id: alias,
      epoch: scope.epoch,
      head: {
        n: 0,
        capture_id: plan.captureId,
        manifest_key: plan.manifestKey,
        manifest: plan.manifest,
      },
      get_urls: urls,
      manifest_format: answeredFormat(policy.manifestFormat, reads),
      manifest_features: MANIFEST_FEATURES,
      executor: launch,
    } satisfies PlanGetResponse;
  });
  const planGet = Effect.fnUntraced(function* (input: PlanGetRequest) {
    if (
      input.worktree_id !== undefined &&
      input.worktree_id !== null &&
      input.worktree_id !== scope.alias
    ) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "wrong-worktree",
        message: "this standby token is scoped to its placeholder worktree",
      });
    }
    yield* refuseOtherLaunch(input, launch);
    yield* noteUploadAnswers(launch, input);
    const { checkouts } = scope;
    if (checkouts === undefined) return yield* planRoot(scope.alias, scope.plan, input);
    yield* requireRepositoriesRead(input);
    return yield* withRepositories(
      yield* planRoot(scope.alias, scope.plan, input),
      checkouts,
      (checkout) => planRoot(checkout.alias, checkout.plan, input),
    );
  });
  return {
    planGet,
    uploadUrls: () => notClaimed(),
    uploadComplete: () => notClaimed(),
    register: () => notClaimed(),
    changeSummary: () => notClaimed(),
    heartbeat: () => Effect.succeed({ expires_in_secs: LEASE_EXPIRES_IN_SECS }),
  };
};
