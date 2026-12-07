import {
  type CaptureRow,
  CaptureChainsRepo,
  CaptureSealsRepo,
  CaptureSummariesRepo,
  CaptureUploadAuthorityRepo,
  CaptureRetentionRepo,
} from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { BlobStore } from "@mend/store";
import { Clock, type Duration, Effect, FiberSet, Layer, type Scope } from "effect";
import * as Context from "effect/Context";

import { makeChannelState } from "./capture-channel/channel-state.ts";
import type { CaptureRouteError } from "./capture-channel/errors.ts";
import { makePlanGet } from "./capture-channel/plan-get.ts";
import { CaptureUploadPolicy } from "./capture-channel/policy.ts";
import { makeReadOnlyPreviewApi } from "./capture-channel/read-only-preview.ts";
import { makeRegisterEvents } from "./capture-channel/register-events.ts";
import { makeRegister } from "./capture-channel/register.ts";
import type { CaptureScope, ReadOnlyPreviewScope, StandbyScope } from "./capture-channel/scopes.ts";
import { makeSealJobs } from "./capture-channel/seal-jobs.ts";
import { type ChannelDeps, makeSessionContext } from "./capture-channel/session-context.ts";
import { makeStandbyApi } from "./capture-channel/standby.ts";
import { makeChangeSummary, makeHeartbeat } from "./capture-channel/summary-and-heartbeat.ts";
import { makeUploadComplete } from "./capture-channel/upload-complete.ts";
import { makeUploadUrls } from "./capture-channel/upload-urls.ts";
import type { RegisterAnswer, RegisterRequest, SessionCaptureApi } from "./capture-channel/wire.ts";
import { CaptureRemotes } from "./capture-remotes.ts";
import { CaptureSources } from "./capture-sources.ts";
import { CaptureGitVerifier } from "./capture-verify.ts";
import { makeSingleFlight } from "./single-flight.ts";

/**
 * The capture half of the session channel (ADR-0002 "Session channel routes"): sealantd's
 * `Registrar` port as six POST routes — `plan.get`, `upload.urls`, `upload.complete`,
 * `capture.register`, `change.summary`, `lease.heartbeat` — each carrying the caller's `epoch`. Authentication is
 * the tunnel's (the per-session token, hash-verified before the session resolves); every closure
 * here is already scoped to ONE session's worktree, so the route table has nothing to check
 * beyond what the request says about itself.
 *
 * The wire shape mirrors sealantd's `crates/sealant-capture/src/registrar.rs` (snake_case
 * fields; a 409 body carries `reason` and, where it helps the executor decide, `live_epoch`,
 * the head it collided with, or the byte quota's `limit`/`used`/`requested`). The manifest and
 * the summary travel over this channel; bulk bytes never do — they go straight to the bucket
 * through presigned URLs minted here.
 *
 * Each route lives in its own module under `capture-channel/`; this one assembles them and names
 * the package's public surface.
 */

export {
  CAPTURE_ROUTES,
  dispatchCaptureRoute,
  MAX_CAPTURE_BODY_BYTES,
} from "./capture-channel/dispatch.ts";
export { CaptureRefusalReason, CaptureRouteError } from "./capture-channel/errors.ts";
export {
  missingManifestFeatures,
  planFormatOf,
  planForPlatform,
  readerFormatOf,
} from "./capture-channel/manifest-format.ts";
export {
  BOUND_SINGLE_PUT_MAX_BYTES,
  BOUND_URL_LIFETIME_MS,
  BYTE_QUOTA_FLOOR,
  BYTE_QUOTA_MULTIPLIER,
  CaptureRegisterBudget,
  CaptureUploadPolicy,
  CaptureUploadPolicyError,
  type CaptureUploadPolicyEnvLike,
  LAUNCH_CLAIM_TTL_SECONDS,
  LEASE_EXPIRES_IN_SECS,
  LEDGERS_KEPT,
  MULTIPART_MAX_PARTS,
  MULTIPART_PART_SIZE_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  PRESIGN_TTL_SECONDS,
  PUT_URL_ASSUMED_BYTES_PER_SECOND,
  PUT_URL_CLOCK_MARGIN_SECONDS,
  PUT_URL_TTL_MIN_SECONDS,
  putUrlTtlSeconds,
  REGISTER_ANSWER_BUDGET_MS,
  resolveCaptureUploadPolicy,
  UPLOAD_CALLS_PER_HOUR,
  UPLOAD_KEYS_PER_CALL,
} from "./capture-channel/policy.ts";
export {
  type CapturePlanNotice,
  type CaptureScope,
  type CaptureSealNotice,
  GIT_SECTION_FAILED,
  PLAN_BLOCKED_PREFIX,
  PLAN_WAITING_PREFIX,
  planBlockedWords,
  planWaitingWords,
  type ReadOnlyPreviewScope,
  type StandbyPlan,
  type StandbyScope,
  UNEXPLAINED_CHECKS_BOUND,
} from "./capture-channel/scopes.ts";
export {
  ChangeSummaryRequest,
  HeartbeatRequest,
  isFinalFlush,
  MANIFEST_FEATURES,
  type ManifestFeature,
  type MultipartPlan,
  PlanGetRequest,
  type PlanGetResponse,
  RegisterRequest,
  type RegisterSealOutcome,
  type SessionCaptureApi,
  UPLOAD_ANSWER_PRESENT,
  UPLOAD_ANSWER_SHA256,
  UploadCompleteRequest,
  UploadUrlsRequest,
  type UploadUrlsResponse,
} from "./capture-channel/wire.ts";

/**
 * The channel: its dependencies and in-memory state, read once, and each session's routes built
 * over them when the engine asks (`apiFor`). Background work a route starts (a seal's checks and
 * its recorder, a register's pack warm-up) runs in the channel's own fibers, interrupted when the
 * layer's scope closes.
 */
const make: Effect.Effect<
  CaptureChannel["Service"],
  never,
  | BlobStore
  | CaptureUploadPolicy
  | CaptureGitVerifier
  | CaptureSources
  | CaptureRemotes
  | Scope.Scope
  | CaptureChainsRepo
  | CaptureRetentionRepo
  | CaptureSealsRepo
  | CaptureSummariesRepo
  | CaptureUploadAuthorityRepo
> = Effect.gen(function* () {
  const chains = yield* CaptureChainsRepo;
  const sealRecords = yield* CaptureSealsRepo;
  const summaries = yield* CaptureSummariesRepo;
  const uploadAuthority = yield* CaptureUploadAuthorityRepo;
  const retention = yield* CaptureRetentionRepo;
  const clock = yield* Clock.Clock;
  const fibers = yield* FiberSet.make();
  const events = makeRegisterEvents();
  const channel: ChannelDeps = {
    chains,
    sealRecords,
    summaries,
    uploadAuthority,
    retention,
    blobs: yield* BlobStore,
    policy: yield* CaptureUploadPolicy,
    verifier: yield* CaptureGitVerifier,
    sources: yield* CaptureSources,
    remotes: yield* CaptureRemotes,
    clock,
    epochMillis: () => clock.currentTimeMillisUnsafe(),
    state: makeChannelState(uploadAuthority),
    seals: makeSealJobs(sealRecords, fibers),
    fibers,
    registersInFlight: makeSingleFlight<RegisterAnswer, CaptureRouteError, RegisterRequest>(),
    publish: events.publish,
  };
  const apiFor = (scope: CaptureScope): SessionCaptureApi => {
    const session = makeSessionContext(channel, scope);
    return {
      planGet: makePlanGet(session),
      uploadUrls: makeUploadUrls(session),
      uploadComplete: makeUploadComplete(session),
      register: makeRegister(session),
      changeSummary: makeChangeSummary(session),
      heartbeat: makeHeartbeat(session),
    };
  };
  return CaptureChannel.of({
    apiFor,
    standbyApiFor: (scope) => makeStandbyApi(channel, scope),
    readOnlyPreviewApiFor: (scope) => makeReadOnlyPreviewApi(channel, scope),
    awaitRegister: events.awaitRegister,
    subscribeRegister: events.subscribe,
    publish: events.publish,
  });
});

// ─── Register events (the checkpoint wait) ──────────────────────────────────

/**
 * One in-process hub both listeners share: a register on any worktree wakes whoever is waiting
 * for it. `awaitRegister` is how `SessionRepositoryCapturedLayer.checkpoint` learns that the
 * executor's `checkpoint` capture landed — until the runtime client grows a `capture.now`
 * control command, waiting is the only ask Mend can make.
 */
export class CaptureChannel extends Context.Service<
  CaptureChannel,
  {
    readonly apiFor: (scope: CaptureScope) => SessionCaptureApi;
    readonly standbyApiFor: (scope: StandbyScope) => SessionCaptureApi;
    readonly readOnlyPreviewApiFor: (scope: ReadOnlyPreviewScope) => SessionCaptureApi;
    readonly awaitRegister: (
      worktreeId: WorktreeId,
      accept: (row: CaptureRow) => boolean,
      timeout: Duration.Duration,
    ) => Effect.Effect<CaptureRow | null>;
    /** Subscribe to all newly registered captures across worktrees; returns an unsubscribe hook. */
    readonly subscribeRegister: (listener: (row: CaptureRow) => void) => () => void;
    /** Tests and the reaper: wake listeners for a register that happened elsewhere. */
    readonly publish: (row: CaptureRow) => void;
  }
>()("@mend/sessions/CaptureChannel") {
  static readonly layer: Layer.Layer<
    CaptureChannel,
    never,
    | BlobStore
    | CaptureUploadPolicy
    | CaptureGitVerifier
    | CaptureSources
    | CaptureRemotes
    | CaptureChainsRepo
    | CaptureRetentionRepo
    | CaptureSealsRepo
    | CaptureSummariesRepo
    | CaptureUploadAuthorityRepo
  > = Layer.effect(CaptureChannel, make);
}
