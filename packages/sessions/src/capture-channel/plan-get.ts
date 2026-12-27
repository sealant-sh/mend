import {
  type CaptureRow,
  CaptureChainsRepo,
  CaptureSealsRepo,
  CaptureUploadAuthorityRepo,
} from "@mend/db";
import { BlobStore, type CaptureManifest, keysNeededBy } from "@mend/store";
import { Effect } from "effect";

import { sealStandingOf } from "../capture-seals.ts";
import type { PlanSource } from "../capture-sources.ts";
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
import { requireRepositoriesRead, withRepositories } from "./plan-repositories.ts";
import { PRESIGN_TTL_SECONDS } from "./policy.ts";
import { planBlockedWords, planWaitingWords } from "./scopes.ts";
import { makeSessionContext, type SessionContext } from "./session-context.ts";
import { MANIFEST_FEATURES, type PlanGetRequest, type PlanGetResponse } from "./wire.ts";

/**
 * 409 `launch-mismatch`: the request names a launch other than the one the token was issued
 * for. Nothing is claimed, planned or told.
 */
export const refuseOtherLaunch = (input: PlanGetRequest, tokenLaunch: string) =>
  input.launch === undefined || input.launch === tokenLaunch
    ? Effect.void
    : Effect.fail(
        new CaptureRouteError({
          status: 409,
          reason: "launch-mismatch",
          message: "the request names a launch this token was not issued for",
        }),
      );

/** What `planManifest` decided. */
type PlanOf =
  | { readonly kind: "head"; readonly manifest: CaptureManifest }
  | { readonly kind: "wait"; readonly unverified: CaptureRow }
  | { readonly kind: "blocked"; readonly failed: CaptureRow; readonly detail: string | null };

/** `plan.get` for one session: the claim, and the head to restore with its URLs. */
export const makePlanGet = (
  session: SessionContext,
): ((input: PlanGetRequest) => Effect.Effect<PlanGetResponse, CaptureRouteError>) => {
  const {
    channel: {
      chains,
      sealRecords,
      uploadAuthority,
      blobs,
      policy,
      sources,
      remotes,
      epochMillis,
      state: { noteUploadAnswers },
    },
    scope,
    worktreeId,
    launchId,
    heldByAnother,
    requireWorktree,
    readManifest,
    checkRow,
    notePlan,
  } = session;
  /**
   * A GET URL per source archive, minted like the head's objects. A source whose URL cannot be
   * minted is dropped rather than named without one: sealantd would only skip it anyway.
   */
  const sourceUrls = (beside: ReadonlyArray<PlanSource>) =>
    Effect.gen(function* () {
      const urls: Record<string, string> = {};
      for (const source of beside) {
        urls[source.key] = yield* blobs.presign(source.key, "GET", PRESIGN_TTL_SECONDS);
      }
      return urls;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("capture sources: presigning a source GET failed")
          .pipe(Effect.annotateLogs({ cause: error.message }))
          .pipe(Effect.as<Record<string, string>>({})),
      ),
    );

  /**
   * The manifest a plan restores (review 2026-09-28 (13) #1, (14) #3). A head whose git
   * section is not recorded `verified` — an `auto` capture, one registered while the Mend host
   * could not finish a check, or one recorded `failed`, checked once more — is verified now,
   * at the moment it matters. Then:
   * - verified: the head;
   * - still unverifiable (the Mend host could not finish the check): no plan. The executor is
   *   answered `worktree-leased`, the one `plan.get` answer sealantd waits on and asks again
   *   after, touching nothing, and the session says why (`PLAN_WAITING_PREFIX`);
   * - never verifiable here (a format Mend does not read): the head as registered;
   * - failed (git rejected its pack or its closure): no plan. The executor is refused, and the
   *   session says so (`PLAN_BLOCKED_PREFIX`). Never another capture under the head's
   *   identity: sealantd restores the head's own manifest from its key, so an older capture's
   *   sections planned in its place are not what it lays down — its boot fails part way and
   *   the session would name a restore that never happened.
   */
  const planManifest = (head: CaptureRow, stored: CaptureManifest) =>
    Effect.gen(function* () {
      if (head.gitFsck === "verified") return { kind: "head", manifest: stored } satisfies PlanOf;
      const headCheck = yield* checkRow(head, stored);
      if (headCheck.outcome === "verified") {
        return { kind: "head", manifest: stored } satisfies PlanOf;
      }
      if (headCheck.outcome === "unverified") {
        // Nothing here can verify it, whenever asked (a format Mend does not read, no
        // verifier): the head as registered, as before any check existed.
        return headCheck.transient === true
          ? ({ kind: "wait", unverified: head } satisfies PlanOf)
          : ({ kind: "head", manifest: stored } satisfies PlanOf);
      }
      return { kind: "blocked", failed: head, detail: headCheck.detail } satisfies PlanOf;
    });

  /**
   * The plan hands a seal on only while it stands (cross-repo decision 22, review 2026-09-28
   * (8) #5): the head's `final_seal` is answered when the store holds that very seal for the
   * head and `sealStandingOf` says it stands. Withheld, void or never recorded, the plan carries
   * the head without it — the bytes restore the same; nothing reads complete on them.
   */
  const planSealStanding = (head: CaptureRow, manifest: CaptureManifest) =>
    Effect.gen(function* () {
      const planned = manifest.final_seal;
      if (planned === undefined) return manifest;
      const { final_seal: _unstanding, ...unsealed } = manifest;
      const recorded = planned.complete
        ? yield* sealRecords.sealedCompletion(worktreeId, planned.executor, planned.epoch)
        : null;
      const standing =
        recorded === null || recorded.captureId !== head.id
          ? null
          : yield* sealStandingOf(recorded, epochMillis).pipe(
              Effect.provideService(CaptureChainsRepo, chains),
              Effect.provideService(CaptureSealsRepo, sealRecords),
              Effect.provideService(CaptureUploadAuthorityRepo, uploadAuthority),
              Effect.provideService(BlobStore, blobs),
            );
      if (standing?.state === "standing") return manifest;
      yield* Effect.logInfo(
        "capture channel: plan carries the head without its final seal · not standing",
      ).pipe(
        Effect.annotateLogs({
          worktreeId,
          headN: head.n,
          headCaptureId: head.id,
          seal: standing === null ? "not recorded for this capture" : standing.state,
        }),
      );
      return unsealed satisfies CaptureManifest;
    });

  const planOwn = Effect.fnUntraced(function* (input: PlanGetRequest) {
    yield* requireWorktree(input.worktree_id);
    yield* refuseOtherLaunch(input, launchId);
    yield* noteUploadAnswers(launchId, input);
    const asked = input.epoch ?? 0;
    const reads = readerFormatOf(input);
    const lease = yield* chains.leaseOf(worktreeId);
    let held: number | null = null;
    if (lease !== null && lease.live && heldByAnother(lease)) {
      // Another executor holds it: a second executor for a leased worktree is refused
      // (ADR-0002 "Decisions made here" 9); joins run inside the holder. Another launch of
      // this very session is another executor (cross-repo decision 11): an older launch's
      // token never learns or joins a newer launch's epoch, by asking zero or the epoch.
      return yield* new CaptureRouteError({
        status: 409,
        reason: "worktree-leased",
        message: "another executor holds this worktree's lease",
      });
    }
    if (lease !== null && lease.live && (asked === 0 || asked === lease.epoch)) {
      held = lease.epoch;
    } else if (lease !== null && lease.live) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "stale-epoch",
        message: `epoch ${asked} is stale; the worktree is held under epoch ${lease.epoch}`,
        live_epoch: lease.epoch,
      });
    }
    // The plan's head, decided before the claim: an executor that does not read a section
    // the plan holds is refused before it holds the lease, fences anyone, or is handed a
    // manifest it would misread. Nothing can register between this read and the claim — a
    // register needs the live lease the claim below is the only way to take.
    const chain = yield* chains.headOf(worktreeId);
    const head = chain?.head ?? null;
    const stored = head === null ? null : yield* readManifest(head);
    // Only a plan that lays the head down checks it (review 2026-09-28 (14) #2). The launch
    // that holds or last held the lease, asking about a head registered under that lease's
    // epoch — its own work — restores nothing from the plan: sealantd resumes its own disk (a
    // daemon restart, a recovery boot shipping what the disk holds, a re-plan). It gets the
    // head as it stands, verified or not, and never waits on a check it has no use for.
    const ownHead =
      head !== null && lease !== null && !heldByAnother(lease) && head.epoch === lease.epoch;
    const planned =
      head === null || stored === null
        ? null
        : ownHead
          ? ({ kind: "head", manifest: stored } satisfies PlanOf)
          : yield* planManifest(head, stored);
    if (planned !== null && planned.kind === "wait") {
      // Nothing is claimed and nothing is handed out: the executor waits and asks again, and
      // the session says why (review 2026-09-28 (13) #1).
      const words = planWaitingWords(planned.unverified.n);
      yield* notePlan({ kind: "waiting", words, launchId });
      return yield* new CaptureRouteError({
        status: 409,
        reason: "worktree-leased",
        message: `${words}: the plan waits until Mend can verify it, rather than restore an older capture — ask again`,
      });
    }
    if (planned !== null && planned.kind === "blocked") {
      // Git rejected the head's content: nothing is claimed and nothing is handed out, and
      // no other capture is planned in its place (review 2026-09-28 (14) #3). sealantd reads
      // a 422 on `plan.get` as a refusal of the boot, touching nothing.
      const words = planBlockedWords(planned.failed.n);
      yield* notePlan({ kind: "blocked", words, launchId });
      return yield* new CaptureRouteError({
        status: 422,
        reason: "unrestorable",
        message: `${words}: git rejected it${planned.detail === null ? "" : ` (${planned.detail})`} — nothing is planned`,
      });
    }
    const manifest =
      head === null || planned === null
        ? null
        : yield* planSealStanding(head, planForPlatform(planned.manifest, input.platform));
    yield* notePlan({ kind: "planned", launchId });
    if (manifest !== null && stored !== null && head !== null) {
      const holds = planFormatOf(manifest);
      if (holds > reads) {
        yield* Effect.logWarning(
          "capture channel: plan refused · the head holds a section format this executor does not read",
        ).pipe(Effect.annotateLogs({ worktreeId, reads, holds }));
        return yield* formatRefusal(reads, holds);
      }
      const missing = yield* missingManifestFeatures(stored, manifest, input).pipe(
        Effect.provideService(BlobStore, blobs),
        Effect.catch(storeError("reading the head's manifest features", head.manifestKey)),
      );
      if (missing.length > 0) {
        yield* Effect.logWarning(
          "capture channel: plan refused · the head holds manifest features this executor does not read",
        ).pipe(Effect.annotateLogs({ worktreeId, missing: missing.join(",") }));
        return yield* featuresRefusal(missing);
      }
    }
    let epoch: number;
    if (held !== null) {
      epoch = held;
    } else {
      // Not held: this plan is the claim (start, pickup, replacement — one path).
      const claimed = yield* chains.claim(worktreeId, scope.executorId, undefined, launchId).pipe(
        Effect.mapError(
          () =>
            new CaptureRouteError({
              status: 409,
              reason: "worktree-leased",
              message: "another executor claimed this worktree first",
            }),
        ),
      );
      epoch = claimed.epoch;
    }
    // Folders and references travel with the plan, so a captured workspace has them beside
    // the worktree; an empty chain gets them too (the session still reads its folders).
    // Once for the workspace: with the root when the worktree has several repositories.
    const beside =
      scope.besideRoot === true
        ? []
        : yield* sources.forProject(scope.projectId, worktreeId, epoch);
    const origin = scope.checkouts === undefined ? yield* remotes.ofWorktree(worktreeId) : [];
    const manifestFormat = answeredFormat(policy.manifestFormat, reads);
    if (head === null || manifest === null) {
      return {
        worktree_id: worktreeId,
        epoch,
        head: null,
        get_urls: yield* sourceUrls(beside),
        manifest_format: manifestFormat,
        manifest_features: MANIFEST_FEATURES,
        executor: launchId,
        ...(beside.length === 0 ? {} : { sources: beside }),
        ...(origin.length === 0 ? {} : { remotes: origin }),
      };
    }
    const keys = yield* keysNeededBy(manifest).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(storeError("walking the head capture", head.manifestKey)),
    );
    const urls: Record<string, string> = yield* sourceUrls(beside);
    for (const key of [...keys, head.manifestKey]) {
      urls[key] = yield* blobs
        .presign(key, "GET", PRESIGN_TTL_SECONDS)
        .pipe(Effect.catch(storeError("presigning a GET", key)));
    }
    return {
      worktree_id: worktreeId,
      epoch,
      head: {
        n: head.n,
        capture_id: head.id,
        manifest_key: head.manifestKey,
        manifest,
      },
      get_urls: urls,
      manifest_format: manifestFormat,
      manifest_features: MANIFEST_FEATURES,
      executor: launchId,
      ...(beside.length === 0 ? {} : { sources: beside }),
      ...(origin.length === 0 ? {} : { remotes: origin }),
    } satisfies PlanGetResponse;
  });
  const { checkouts } = scope;
  if (checkouts === undefined) return planOwn;
  return Effect.fnUntraced(function* (input: PlanGetRequest) {
    yield* requireRepositoriesRead(input);
    const root = yield* planOwn(input);
    // Each asks as an executor that holds nothing yet: the claim, or the lease this launch has.
    const { worktree_id: _root, epoch: _epoch, ...asked } = input;
    return yield* withRepositories(root, checkouts, (checkout) => {
      const { checkouts: _checkouts, ...own } = scope;
      return makePlanGet(
        makeSessionContext(session.channel, {
          ...own,
          worktreeId: checkout.worktreeId,
          besideRoot: true,
        }),
      )(asked);
    });
  });
};
