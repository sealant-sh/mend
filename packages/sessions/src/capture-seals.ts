import { createHash } from "node:crypto";

import {
  type CaptureScopeRef,
  CaptureUploadAuthorityRepo,
  CaptureChainsRepo,
  CaptureSealsRepo,
  type SealedCompletion,
} from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import {
  BlobStore,
  CaptureCheckUnfinishedError,
  chunkedIndexKeysOf,
  keysOfSections,
  storedCaptureProblem,
} from "@mend/store";
import { Clock, Duration, Effect, Layer, Semaphore } from "effect";
import * as Context from "effect/Context";

import { makeSingleFlight } from "./single-flight.ts";

/**
 * The store's sealed record of a completed final flush (cross-repo decision 1, 2026-09-28): when
 * sealantd's final flush completes — every writer stopped, both classes snapshotted and shipped —
 * it registers a sealing capture whose manifest carries `final_seal: { complete: true, epoch,
 * executor }`, and the register records it on the chain, per worktree and epoch. With a
 * `complete: true` Mend itself observed from that exact executor and epoch, it is the only
 * evidence that an executor's work is saved; a final-kind capture without it is not.
 */
export interface CaptureCompletionSeal {
  readonly worktreeId: WorktreeId;
  readonly epoch: number;
  /** The executor the seal was recorded for: the session its channel token was issued for. */
  readonly executorId: string;
  readonly captureId: string;
  readonly n: number;
  /** When the store recorded it, by the database's clock: display only (cross-repo decision 17). */
  readonly sealedAt: Date;
  /** Where sealantd stamped the seal in its own order; null or absent when it did not. */
  readonly bootId?: string | null;
  readonly bootGeneration?: number | null;
  readonly observation?: number | null;
}

/**
 * The store's seals as they stand (`sealStandingOf`): a recorded seal is answered only while it
 * stands; withheld or void, the answer is null — nothing reads saved on it. Time is the `Clock`
 * the layer is built with.
 */
const makeCaptureSeals: Effect.Effect<
  CaptureSeals["Service"],
  never,
  CaptureUploadAuthorityRepo | CaptureChainsRepo | CaptureSealsRepo | BlobStore
> = Effect.gen(function* () {
  const stores: SealStores = {
    captureChains: yield* CaptureChainsRepo,
    captureSeals: yield* CaptureSealsRepo,
    captureUploadAuthority: yield* CaptureUploadAuthorityRepo,
    blobs: yield* BlobStore,
  };
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const sealedCompletion = Effect.fnUntraced(function* (
    worktreeId: WorktreeId,
    executorId: string,
    epoch?: number,
  ) {
    const seal = yield* stores.captureSeals.sealedCompletion(worktreeId, executorId, epoch);
    if (seal === null) return null;
    const standing = yield* sealStandingWith(stores, seal, now);
    return standing.state === "standing" ? seal : null;
  });
  return { sealedCompletion };
});

/**
 * Read the sealed record for one worktree, executor and epoch (the newest when the epoch is
 * omitted) — the same signature as `CaptureSealsRepo.sealedCompletion`, which records a seal only
 * for `final_seal.complete === true`, under the matching epoch, for the executor the session token
 * was issued for. The engine also checks that nothing registered after the sealing capture under
 * that epoch (a capture staged after it — a turn boundary — unseals the chain until the next
 * final flush seals it again).
 *
 * The API provides it from `CaptureSealsRepo.sealedCompletion` (migration 0080) beside the capture
 * runtime (`apps/api/src/app-layer.ts`), as it stands over what the bucket can still replace
 * (`CaptureSeals.layer`). Where nothing provides it — the co-located store, tests —
 * the engine reads `CaptureSeals.layerNone`: no seal is ever found, so nothing reads saved on a seal
 * and every drain still needs the executor's own `complete: true`. Never the other way round.
 */
export class CaptureSeals extends Context.Service<
  CaptureSeals,
  {
    readonly sealedCompletion: (
      worktreeId: WorktreeId,
      executorId: string,
      epoch?: number,
    ) => Effect.Effect<CaptureCompletionSeal | null>;
  }
>()("@mend/sessions/CaptureSeals") {
  /** No seal is recorded anywhere: what the engine reads when nothing provides the store's. */
  static readonly layerNone: Layer.Layer<CaptureSeals> = Layer.succeed(CaptureSeals, {
    sealedCompletion: () => Effect.succeed(null),
  });

  /**
   * The store's seals as they stand, on the `Clock` it is built with: what the API provides beside
   * the capture store.
   */
  static readonly layer: Layer.Layer<
    CaptureSeals,
    never,
    BlobStore | CaptureChainsRepo | CaptureSealsRepo | CaptureUploadAuthorityRepo
  > = Layer.effect(CaptureSeals, makeCaptureSeals);
}

/**
 * How a recorded seal stands right now (review 2026-09-28 (7) #8, (8) #5): what every reader of
 * a seal consults — the engine's attestations (`CaptureSeals`), the register's answer to the
 * executor that sealed (`seal` on `capture.register`), and the plan that would hand the seal on
 * (`final_seal` on `plan.get`).
 * - `standing`: the bytes it names are what they were and nothing handed out can replace them;
 * - `withheld`: recorded, but not standing now — an upload URL of its epoch could still replace
 *   what it names, or the store could not be read back, or a URL was handed out while it was being
 *   read back; asked again, it may stand;
 * - `void`: an object it names read back as other bytes: it never stands again.
 */
export type SealStanding =
  | { readonly state: "standing" }
  | {
      readonly state: "withheld";
      /** `write-authority` (a URL could still replace, or was handed out during the read-back), `verifying`. */
      readonly code: "write-authority" | "verifying";
      readonly reason: string;
    }
  | { readonly state: "void"; readonly code: "void"; readonly reason: string };

/** `epoch 3`, or `epochs 2, 3` — the epochs a seal's objects live under, in its own worktree. */
const epochsWords = (seal: SealedCompletion, scopes: ReadonlyArray<CaptureScopeRef>): string => {
  const words = scopes.map((scope) =>
    scope.worktreeId === seal.worktreeId ? `${scope.epoch}` : `${scope.worktreeId}:${scope.epoch}`,
  );
  return words.length === 1 ? `epoch ${words[0]}` : `epochs ${words.join(", ")}`;
};

/**
 * One seal verification at a time in this process (alpha, Mend 0.34.2): a seal's checks
 * (`capture-channel.ts`, `sealJobFor`) and a seal's read-back (`sealStandingOf`) each read,
 * decompress and hash a whole capture on the thread that serves every request. Two at once only
 * share that thread's time, and both finish later; one waiting here is still `withheld`
 * (`verifying`) to the executor that asks, exactly as a slow one is, and runs once the permit is
 * free.
 */
export const sealVerifications: Semaphore.Semaphore = Semaphore.makeUnsafe(1);

/**
 * How long one seal verification may hold `sealVerifications`. The store client sets no request
 * timeout, so one read that never answers would otherwise keep every other seal in this process
 * waiting. Past it the verification concludes nothing (`unavailable`, or `withheld` for a
 * read-back) and is asked again; a 1.57 GB capture reads in a few minutes.
 */
export const SEAL_VERIFICATION_LIMIT = Duration.minutes(30);
export const SEAL_VERIFICATION_LIMIT_WORDS = "30 minutes";

/**
 * The first pack index among `listed` that a live bytes-bound upload URL names other bytes for
 * (`CaptureUploadAuthorityRepo.reserveBoundIndex`, migration 0099), with until when; null when there is
 * none. Reads only the indexes that have a live binding, and each is small.
 */
const boundIndexHold = (stores: SealStores, listed: ReadonlyArray<string>, at: number) =>
  Effect.gen(function* () {
    const { blobs, captureUploadAuthority } = stores;
    const bindings = yield* captureUploadAuthority.boundIndexesAmong(
      listed.filter((key) => key.endsWith(".idx")),
      new Date(at),
    );
    for (const binding of bindings) {
      const stored = yield* blobs.get(binding.key).pipe(
        Effect.map((bytes) => createHash("sha256").update(bytes).digest("hex")),
        Effect.orElseSucceed(() => null),
      );
      if (stored !== binding.sha256) return { key: binding.key, until: binding.until.getTime() };
    }
    return null;
  });

/** Seal read-backs in flight (`sealStandingOf`), by store, seal and the authority it waited out. */
const readBacks = makeSingleFlight<SealStanding, never>();

/**
 * Whether `seal` stands. On a bucket that refuses to replace an object (`BlobStore.replaceableUntil`
 * answers 0: S3, R2, MinIO, the directory store) its bytes stay those bytes, and the seal stands as
 * recorded. On one that does not (Garage ignores `If-None-Match`), an upload URL handed out under
 * any epoch its objects live under could replace an object until it expires — the seal's own and
 * every earlier one whose packs it carries (`scopes`, cross-repo decision 31) — the latest such
 * expiry is recorded before any URL is handed out (`CaptureUploadAuthorityRepo.recordPutAuthority`), and the
 * store adds what this process minted and a URL minted before it started could still do. So:
 * - while any such URL could still be used: withheld;
 * - once none can, every object the sealed capture names is read back (`storedCaptureProblem`):
 *   all what their names say → it is marked re-verified from the earliest read that answer rests
 *   on, and stands until another URL is handed out under one of those epochs. The mark is a
 *   compare-and-set against all of that authority (`markSealReverified`): a URL handed out since
 *   that read voids it, and the seal stays withheld. Any other bytes → void, for good;
 * - a store that could not be read concludes nothing: withheld, asked again on the next read.
 *
 * Two things keep that from costing a Stop (ADR 0002 decision 49). The store's window after a
 * start (`BlobStore.startupUntil`) is not waited out when Mend still speaks for every epoch the
 * seal's objects live under (`sealAuthorityOver`): every URL a process before this one handed out
 * that could replace one of them is on record, in that epoch's authority or in the pack index
 * bindings. And the read-back does not read again what this process already read whole, and
 * found to be what its name says, since the last moment a URL could have replaced it.
 */
export const sealStandingOf = Effect.fnUntraced(function* (
  seal: SealedCompletion,
  now: () => number,
) {
  const stores: SealStores = {
    captureChains: yield* CaptureChainsRepo,
    captureSeals: yield* CaptureSealsRepo,
    captureUploadAuthority: yield* CaptureUploadAuthorityRepo,
    blobs: yield* BlobStore,
  };
  return yield* sealStandingWith(stores, seal, now);
});

/** The stores a seal's standing reads, as the reader holds them. */
interface SealStores {
  readonly captureChains: CaptureChainsRepo["Service"];
  readonly captureSeals: CaptureSealsRepo["Service"];
  readonly captureUploadAuthority: CaptureUploadAuthorityRepo["Service"];
  readonly blobs: BlobStore["Service"];
}

/** `sealStandingOf` over the stores a reader already holds. */
const sealStandingWith = Effect.fnUntraced(function* (
  stores: SealStores,
  seal: SealedCompletion,
  now: () => number,
) {
  const { captureChains, captureSeals, captureUploadAuthority, blobs } = stores;
  const annotations = {
    worktreeId: seal.worktreeId,
    epoch: seal.epoch,
    n: seal.n,
    captureId: seal.captureId,
  };
  const voidReason = seal.voidReason ?? null;
  if (voidReason !== null)
    return { state: "void", code: "void", reason: voidReason } satisfies SealStanding;
  const row = yield* captureChains.captureById(seal.captureId);
  if (row === null) {
    return {
      state: "withheld",
      code: "verifying",
      reason: "the sealed capture is not registered",
    } satisfies SealStanding;
  }
  // A capture an older server registered may list a pack index key as a chunk pack, which a
  // register refuses now: no read-back can vouch for one (`chunkedIndexKeysOf`). On any store.
  const disguised = chunkedIndexKeysOf(row.sections);
  if (disguised.length > 0) {
    const reason = `a chunked section lists a pack index as a pack: ${disguised[0] ?? ""}`;
    yield* captureSeals.voidSeal(seal.worktreeId, seal.epoch, seal.captureId, reason);
    yield* Effect.logError(
      "capture seals: the sealed capture lists a pack index as a chunk pack · the seal is void",
    ).pipe(Effect.annotateLogs({ ...annotations, key: disguised[0] ?? "" }));
    return { state: "void", code: "void", reason } satisfies SealStanding;
  }
  // Every object the capture lists, not only its manifest: the store remembers URLs by key.
  const listed = [row.manifestKey, ...keysOfSections(row.sections)];
  let storeUntil = 0;
  for (const key of listed) storeUntil = Math.max(storeUntil, yield* blobs.replaceableUntil(key));
  if (storeUntil === 0) return { state: "standing" } satisfies SealStanding;
  // Every epoch its objects live under — an inherited pack's included (cross-repo decision 31,
  // review 2026-09-28 (10) #5): a URL of an earlier epoch could replace that pack as surely as
  // one of the seal's own.
  const scopes = seal.scopes ?? [{ worktreeId: seal.worktreeId, epoch: seal.epoch }];
  // The store's window after a start stands for URLs a process before this one handed out.
  // Each of those that could replace an object the seal names is on record: an unbound one in
  // its epoch's write authority (written before the URL left), one bound to a pack index in the
  // index bindings (0099). So while Mend still speaks for every scope (each worktree is there,
  // its rows with it), the window adds nothing, and a restart holds no seal for 20 minutes
  // (2026-10-02). What this process itself minted for these keys past that window still counts.
  // Whether the record is whole and what it holds are read together, in one statement: a
  // worktree removed meanwhile is seen gone, or seen with its authority, never neither. The
  // record is not whole before the cutover of migration 0099 either: the server this one
  // replaced kept its index bindings in memory (Astra review, 2026-10-02).
  const startupUntil = yield* blobs.startupUntil;
  const record = yield* captureUploadAuthority.sealAuthorityOver(scopes, new Date(now()));
  if (startupUntil > 0 && storeUntil <= startupUntil && record.spokenFor) storeUntil = 0;
  const until = Math.max(storeUntil, record.until?.getTime() ?? 0);
  const at = now();
  // A pack index a live bytes-bound URL names other bytes for could be replaced by them: never
  // standing over it until that URL is dead (ADR 0002 decision 48).
  const bound = yield* boundIndexHold(stores, listed, at);
  if (bound !== null) {
    yield* Effect.logInfo(
      "capture seals: sealed, but a bound upload URL names other bytes for a pack index it names · withheld until it expires",
    ).pipe(
      Effect.annotateLogs({
        ...annotations,
        key: bound.key,
        until: new Date(bound.until).toISOString(),
      }),
    );
    return {
      state: "withheld",
      code: "write-authority",
      reason: `an upload URL bound to other bytes could replace ${bound.key} until ${new Date(bound.until).toISOString()}`,
    } satisfies SealStanding;
  }
  if (at < until) {
    const words = `an upload URL of ${epochsWords(seal, scopes)} could replace what it names until ${new Date(until).toISOString()}`;
    yield* Effect.logInfo(
      "capture seals: sealed, but an upload URL of its epoch could still replace what it names · withheld until it expires",
    ).pipe(
      Effect.annotateLogs({ ...annotations, replaceableUntil: new Date(until).toISOString() }),
    );
    return { state: "withheld", code: "write-authority", reason: words } satisfies SealStanding;
  }
  const reverified = seal.reverifiedAt?.getTime() ?? null;
  if (reverified !== null && reverified >= until)
    return { state: "standing" } satisfies SealStanding;
  // One read-back per seal and authority at a time (e2e8 F2): the engine's attestations and the
  // executor's re-asks ask together, and a caller that gives up leaves it running for the next.
  const readBack = Effect.gen(function* () {
    // What this process already read whole since nothing could replace it (`until`) is not read
    // again: a sealing register has just read every pack it lists. The mark below is then asked
    // from the earliest read the answer rests on, so a URL handed out since voids it as before.
    const proofs = { sinceMs: until, usedFromMs: at };
    const problem = yield* storedCaptureProblem(row.manifestKey, { proofs }).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.timeoutOrElse({
        duration: SEAL_VERIFICATION_LIMIT,
        orElse: () =>
          Effect.fail(
            new CaptureCheckUnfinishedError({
              key: row.manifestKey,
              reason: `the read-back did not finish within ${SEAL_VERIFICATION_LIMIT_WORDS}`,
            }),
          ),
      }),
      Semaphore.withPermit(sealVerifications),
      Effect.result,
    );
    if (problem._tag === "Failure") {
      // The store did not answer, or the Mend host could not finish a check (review 2026-09-28
      // (13) #1): nothing about the bytes was observed.
      const failure = problem.failure;
      const words =
        failure._tag === "CaptureCheckUnfinishedError"
          ? `${failure.key}: ${failure.reason}`
          : failure.message;
      yield* Effect.logWarning(
        "capture seals: sealed, but its objects could not be read back · withheld",
      ).pipe(Effect.annotateLogs({ ...annotations, error: words }));
      return {
        state: "withheld",
        code: "verifying",
        reason: `its objects could not be read back: ${words}`,
      } satisfies SealStanding;
    }
    if (problem.success !== null) {
      yield* captureSeals.voidSeal(seal.worktreeId, seal.epoch, seal.captureId, problem.success);
      yield* Effect.logError(
        "capture seals: an object the seal names read back as other bytes · the seal is void",
      ).pipe(Effect.annotateLogs({ ...annotations, problem: problem.success }));
      return { state: "void", code: "void", reason: problem.success } satisfies SealStanding;
    }
    // A bound URL for other bytes handed out while the objects were read back.
    if ((yield* boundIndexHold(stores, listed, now())) !== null) {
      return {
        state: "withheld",
        code: "write-authority",
        reason:
          "an upload URL bound to other bytes for a pack index it names was handed out while its objects were read back",
      } satisfies SealStanding;
    }
    // Marked only if no URL of the epoch was handed out since the earliest read it rests on.
    const marked = yield* captureSeals.markSealReverified(
      seal.worktreeId,
      seal.epoch,
      seal.captureId,
      new Date(Math.min(at, proofs.usedFromMs)),
    );
    yield* Effect.logInfo("capture seals: read back").pipe(
      Effect.annotateLogs({
        ...annotations,
        marked,
        readBackMs: now() - at,
        restsOnReadsFrom: new Date(Math.min(at, proofs.usedFromMs)).toISOString(),
      }),
    );
    if (!marked) {
      yield* Effect.logWarning(
        "capture seals: an upload URL of its epoch was handed out while its objects were read back · withheld",
      ).pipe(Effect.annotateLogs(annotations));
      return {
        state: "withheld",
        code: "write-authority",
        reason: `an upload URL of ${epochsWords(seal, scopes)} was handed out while its objects were read back`,
      } satisfies SealStanding;
    }
    return { state: "standing" } satisfies SealStanding;
  });
  return yield* readBacks.run(
    [blobs.identity, seal.worktreeId, seal.epoch, seal.captureId, until].join("\u0000"),
    null,
    readBack,
  );
});
