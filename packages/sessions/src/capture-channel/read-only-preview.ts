import { BlobStore, decodeManifest, keysNeededBy, type CaptureManifest } from "@mend/store";
import { Effect } from "effect";

import { CaptureRouteError, storeError } from "./errors.ts";
import {
  answeredFormat,
  featuresRefusal,
  formatRefusal,
  missingManifestFeatures,
  planFormatOf,
  planForPlatform,
  readerFormatOf,
} from "./manifest-format.ts";
import { refuseOtherLaunch } from "./plan-get.ts";
import { requireRepositoriesRead, withRepositories } from "./plan-repositories.ts";
import { LEASE_EXPIRES_IN_SECS, PRESIGN_TTL_SECONDS } from "./policy.ts";
import type { ReadOnlyPreviewScope } from "./scopes.ts";
import type { ChannelDeps } from "./session-context.ts";
import {
  MANIFEST_FEATURES,
  type PlanGetRequest,
  type PlanGetResponse,
  type SessionCaptureApi,
} from "./wire.ts";

const readOnlyRefused = <A>(): Effect.Effect<A, CaptureRouteError> =>
  Effect.fail(
    new CaptureRouteError({
      status: 403,
      reason: "read-only-preview",
      message:
        "this workspace is a read-only server preview and cannot upload or register captures",
    }),
  );

/**
 * The capture routes served to a dedicated read-only server preview workspace (ADR 0030 §6):
 * - `plan.get` returns the worktree's current head capture under a synthetic read-only epoch
 *   without reading, claiming, or mutating `worktree_leases`.
 * - `lease.heartbeat` acknowledges cleanly so `sealantd` keeps running without touching leases.
 * - `upload.urls`, `upload.complete`, `capture.register`, and `change.summary` fail closed with
 *   `403 read-only-preview`.
 */
export const makeReadOnlyPreviewApi = (
  channel: ChannelDeps,
  scope: ReadOnlyPreviewScope,
  /** Planned beside a root, whose own plan carries what travels once per workspace. */
  besideRoot = false,
): SessionCaptureApi => {
  const {
    chains,
    blobs,
    policy,
    sources,
    remotes,
    state: { noteUploadAnswers },
  } = channel;

  const sourceUrls = (beside: ReadonlyArray<{ readonly key: string }>) =>
    Effect.gen(function* () {
      const urls: Record<string, string> = {};
      for (const source of beside) {
        urls[source.key] = yield* blobs.presign(source.key, "GET", PRESIGN_TTL_SECONDS);
      }
      return urls;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("read-only preview capture: presigning a source GET failed").pipe(
          Effect.annotateLogs({ cause: error.message }),
          Effect.as<Record<string, string>>({}),
        ),
      ),
    );

  const readManifest = (manifestKey: string): Effect.Effect<CaptureManifest, CaptureRouteError> =>
    blobs.get(manifestKey).pipe(
      Effect.catch(storeError("reading the head manifest for read-only preview", manifestKey)),
      Effect.flatMap((bytes) =>
        decodeManifest(manifestKey, bytes).pipe(
          Effect.catch(storeError("decoding the head manifest for read-only preview", manifestKey)),
        ),
      ),
    );

  const planOwn = Effect.fnUntraced(function* (input: PlanGetRequest) {
    if (
      input.worktree_id !== undefined &&
      input.worktree_id !== null &&
      input.worktree_id !== scope.worktreeId
    ) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "wrong-worktree",
        message: "this read-only preview token is scoped to another worktree",
      });
    }
    yield* refuseOtherLaunch(input, scope.launchId);
    yield* noteUploadAnswers(scope.launchId, input);
    const reads = readerFormatOf(input);

    // Strictly read-only: read `headOf` without checking or claiming `worktree_leases`.
    const chain = yield* chains.headOf(scope.worktreeId);
    const head = chain?.head ?? null;
    const beside = besideRoot
      ? []
      : yield* sources.forProject(scope.projectId, scope.worktreeId, scope.epoch);
    const origin = scope.checkouts === undefined ? yield* remotes.ofWorktree(scope.worktreeId) : [];
    const manifestFormat = answeredFormat(policy.manifestFormat, reads);

    if (head === null) {
      if (scope.onPlanned !== undefined) yield* scope.onPlanned(null);
      return {
        worktree_id: scope.worktreeId,
        epoch: scope.epoch,
        head: null,
        get_urls: yield* sourceUrls(beside),
        manifest_format: manifestFormat,
        manifest_features: MANIFEST_FEATURES,
        executor: scope.launchId,
        ...(beside.length === 0 ? {} : { sources: beside }),
        ...(origin.length === 0 ? {} : { remotes: origin }),
      } satisfies PlanGetResponse;
    }

    const stored = yield* readManifest(head.manifestKey);
    const { final_seal: _droppedSeal, ...unsealed } = planForPlatform(stored, input.platform);
    const manifest: CaptureManifest = unsealed;
    const holds = planFormatOf(manifest);
    if (holds > reads) return yield* formatRefusal(reads, holds);

    const missing = yield* missingManifestFeatures(stored, manifest, input).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(storeError("reading read-only preview manifest features", head.manifestKey)),
    );
    if (missing.length > 0) return yield* featuresRefusal(missing);

    const keys = yield* keysNeededBy(manifest).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(storeError("walking the read-only preview head capture", head.manifestKey)),
    );
    const urls: Record<string, string> = yield* sourceUrls(beside);
    for (const key of [...keys, head.manifestKey]) {
      urls[key] = yield* blobs
        .presign(key, "GET", PRESIGN_TTL_SECONDS)
        .pipe(Effect.catch(storeError("presigning a read-only preview GET", key)));
    }
    if (scope.onPlanned !== undefined) {
      yield* scope.onPlanned({ n: head.n, captureId: head.id });
    }
    return {
      worktree_id: scope.worktreeId,
      epoch: scope.epoch,
      head: {
        n: head.n,
        capture_id: head.id,
        manifest_key: head.manifestKey,
        manifest,
      },
      get_urls: urls,
      manifest_format: manifestFormat,
      manifest_features: MANIFEST_FEATURES,
      executor: scope.launchId,
      ...(beside.length === 0 ? {} : { sources: beside }),
      ...(origin.length === 0 ? {} : { remotes: origin }),
    } satisfies PlanGetResponse;
  });

  const { checkouts, onPlanned: _observer, ...own } = scope;
  const planGet: SessionCaptureApi["planGet"] =
    checkouts === undefined
      ? planOwn
      : Effect.fnUntraced(function* (input: PlanGetRequest) {
          yield* requireRepositoriesRead(input);
          const root = yield* planOwn(input);
          const { worktree_id: _root, ...asked } = input;
          return yield* withRepositories(root, checkouts, (checkout) =>
            makeReadOnlyPreviewApi(
              channel,
              { ...own, worktreeId: checkout.worktreeId },
              true,
            ).planGet(asked),
          );
        });
  return {
    planGet,
    uploadUrls: () => readOnlyRefused(),
    uploadComplete: () => readOnlyRefused(),
    register: () => readOnlyRefused(),
    changeSummary: () => readOnlyRefused(),
    heartbeat: () => Effect.succeed({ expires_in_secs: LEASE_EXPIRES_IN_SECS }),
  };
};
