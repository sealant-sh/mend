import {
  type CaptureRow,
  CaptureChainsRepo,
  CaptureSealsRepo,
  CaptureUploadAuthorityRepo,
} from "@mend/db";
import {
  BlobStore,
  type CaptureManifest,
  type ChunkedSection,
  crossLinksProblem,
  inodeMetadataProblem,
  linkTopologyProblem,
  rawTreeOf,
  restoreNamespaceProblem,
  type RestoreTreePath,
  verifyPackPayloads,
  verifyWorktreeMeta,
  withCaptureReadPass,
  type WorktreeMetaDocument,
} from "@mend/store";
import { Cause, type Clock, Deferred, Effect, Option, Result } from "effect";

import { sealStandingOf } from "../capture-seals.ts";
import { GIT_SECTION_FAILED, gitSectionUnverified } from "./scopes.ts";
import { type SealVerdict, verdictUnavailable } from "./seal-jobs.ts";
import type { SessionContext } from "./session-context.ts";
import type { RegisterRequest, RegisterSealOutcome } from "./wire.ts";
import { catchUnlessInterrupted } from "@mend/telemetry";

/**
 * `blobs`, each read the store fails (`BlobStoreError`: a 503, a timeout, a reset) noted in
 * `failed` — whatever the reader then makes of it — for seal checks to tell the store not
 * answering from bytes that are wrong (review 2026-09-28 (12) #4).
 */
const noteStoreFailures = (
  blobs: typeof BlobStore.Service,
  failed: Array<string>,
): typeof BlobStore.Service => {
  const noted =
    (what: string) =>
    <A, E extends { readonly _tag: string }>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      self.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === "BlobStoreError") failed.push(what);
          }),
        ),
      );
  return {
    ...blobs,
    get: (key) => blobs.get(key).pipe(noted(`get ${key}`)),
    getRange: (key, start, length) =>
      blobs.getRange(key, start, length).pipe(noted(`get ${key} @${start}+${length}`)),
    getStream: (key) => blobs.getStream(key).pipe(noted(`get ${key}`)),
    head: (key) => blobs.head(key).pipe(noted(`head ${key}`)),
    list: (prefix) => blobs.list(prefix).pipe(noted(`list ${prefix}`)),
  };
};

/** Run an effect and note how long it took, in milliseconds, under `name` in `into`. */
export const timedInto =
  (clock: Clock.Clock, into: Record<string, number>, name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const started = clock.currentTimeNanosUnsafe();
      return effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            into[name] = Math.round(Number(clock.currentTimeNanosUnsafe() - started) / 1_000_000);
          }),
        ),
      );
    });

/** A seal whose checks concluded nothing (`SealVerdict.unavailable`): asked again, checked again. */
const unavailableAnswer = (verdict: SealVerdict) => ({
  outcome: { state: "withheld", reason: "unavailable" } satisfies RegisterSealOutcome,
  detail: `its checks could not finish (${(verdict.unavailable ?? []).join("; ")}); registering the same capture again checks it again`,
  unfinished: (verdict.unavailable ?? []).join("; "),
});

/**
 * A register's seal for one session: the checks that read a sealing capture back, and how its
 * seal stands when the register answers or is asked again.
 */
export const makeSealChecks = (session: SessionContext) => {
  const {
    channel: {
      chains,
      sealRecords,
      uploadAuthority,
      blobs,
      verifier,
      clock,
      epochMillis,
      seals: { sealJobFor, recordWhenChecked },
    },
    scope,
    worktreeId,
    launchId,
    checkRow,
  } = session;
  /** A sealing register's key: its worktree, launch, epoch, n and capture (e2e8 F2). */
  const sealKeyOf = (input: RegisterRequest) =>
    [worktreeId, launchId, input.epoch, input.n, input.capture_id].join("\u0000");
  const verifyingAnswer = {
    outcome: { state: "withheld", reason: "verifying" } satisfies RegisterSealOutcome,
    detail:
      "its objects are still being read back; registering the same capture again reads how the seal stands",
  };

  /**
   * `checks` over the store, every read the store failed noted (review 2026-09-28 (12) #4): a
   * `BlobStoreError` — a 503, a timeout — is the store not answering, never a fact about the
   * capture, so checks that met one conclude nothing (`unavailable`), whatever they made of
   * the reads that failed. A missing object (`BlobNotFoundError`) or other bytes are facts.
   */
  const againstStore = (
    checks: Effect.Effect<SealVerdict, never, BlobStore>,
  ): Effect.Effect<SealVerdict> =>
    Effect.suspend(() => {
      const failed: Array<string> = [];
      return checks.pipe(
        Effect.provideService(BlobStore, noteStoreFailures(blobs, failed)),
        Effect.map((verdict) =>
          failed.length === 0
            ? verdict
            : {
                problems: verdict.problems,
                unavailable: [
                  ...(verdict.unavailable ?? []),
                  `the store failed ${failed.length} read(s), first ${failed[0]}`,
                ],
              },
        ),
      );
    });

  /**
   * What a seal needs read back from the store, beyond what the register already knows: every
   * chunk of every pack the chunked sections list decompresses and hashes to what it names
   * (review 2026-09-28 (4) #13) — a pack that does not is kept and registered, and nothing is
   * sealed on it; the worktree metadata's cross-class hardlinks restore as declared (review
   * 2026-09-28 (5) #11) — sealantd's apply leaves a missing or differing member unlinked without
   * a word; the tracked side's links restore too (review 2026-09-28 (6) #10) — every
   * `hardlinks` group one blob of the tree the restore checks out, every `shared` link a
   * tracked file of that tree and a file of its class holding that blob's bytes, and a tree
   * Mend could not list seals nothing; and every inode those links make is promised one mode
   * and one mtime (review 2026-09-28 (7) #10, (8) #9). One verification pass: each object
   * read at most once (`withCaptureReadPass`, e2e8 F2). No problems: the seal may stand. A
   * read the store failed makes the verdict `unavailable` (`againstStore`).
   */
  const sealChecks = (
    manifest: CaptureManifest,
    chunked: ReadonlyArray<ChunkedSection>,
    metaDocument: WorktreeMetaDocument | null,
    restoreTree: ReadonlyMap<string, RestoreTreePath> | null,
    annotations: Readonly<Record<string, unknown>>,
  ): Effect.Effect<SealVerdict> =>
    againstStore(
      withCaptureReadPass(
        Effect.gen(function* () {
          const problems: Array<string> = [];
          // How long each check took: a Stop waits on them (2026-10-02).
          const took: Record<string, number> = {};
          yield* Effect.addFinalizer(() =>
            Effect.logInfo("capture channel: seal checks · timings").pipe(
              Effect.annotateLogs({ ...annotations, ...took }),
            ),
          );
          const payloads = yield* verifyPackPayloads(
            chunked.flatMap((section) => section.packs),
          ).pipe(timedInto(clock, took, "payloadsMs"), Effect.result);
          if (Result.isFailure(payloads)) {
            const error = payloads.failure;
            yield* Effect.logWarning(
              "capture channel: a final seal over a pack whose chunks do not read · registered without it",
            ).pipe(
              Effect.annotateLogs({
                ...annotations,
                error: error._tag,
                detail:
                  error._tag === "CaptureFormatError"
                    ? `${error.key}: ${error.reason}`
                    : error._tag === "CaptureIntegrityError"
                      ? `${error.key} does not hash to ${error.expected}`
                      : error._tag === "ChunkNotFoundError"
                        ? error.hash
                        : error._tag === "BlobNotFoundError"
                          ? error.key
                          : error.message,
              }),
            );
            problems.push("chunk payloads not read");
          }
          if (metaDocument === null) return { problems };
          const crossLinks = yield* crossLinksProblem(manifest, metaDocument).pipe(
            timedInto(clock, took, "crossLinksMs"),
          );
          if (crossLinks !== null) problems.push(`cross-class links: ${crossLinks}`);
          if ((metaDocument.hardlinks ?? []).length > 0 || (metaDocument.shared ?? []).length > 0) {
            const trackedLinks =
              restoreTree === null
                ? "the tree a restore checks out was not listed"
                : yield* linkTopologyProblem(manifest, metaDocument, restoreTree).pipe(
                    timedInto(clock, took, "linkTopologyMs"),
                  );
            if (trackedLinks !== null) problems.push(`tracked links: ${trackedLinks}`);
          }
          const inodeMeta = yield* inodeMetadataProblem(manifest, metaDocument).pipe(
            timedInto(clock, took, "inodeMetadataMs"),
          );
          if (inodeMeta !== null) problems.push(`inode metadata: ${inodeMeta}`);
          return { problems };
        }).pipe(Effect.scoped),
      ),
    );

  /**
   * `sealChecks` for a capture registered before — by a register whose checks this process no
   * longer holds (Mend restarted, or the verdict was dropped): what that register knew is read
   * again first — the git section's recorded verification, the worktree metadata against the
   * namespace it applies to — then the rest.
   */
  const lateSealChecks = (
    manifest: CaptureManifest,
    chunked: ReadonlyArray<ChunkedSection>,
    row: CaptureRow,
    annotations: Readonly<Record<string, unknown>>,
  ): Effect.Effect<SealVerdict> =>
    withCaptureReadPass(
      Effect.gen(function* () {
        if (manifest.sections.bulk === "pending") return { problems: ["bulk class pending"] };
        // A git section the register could not verify is verified again now (review
        // 2026-09-28 (12) #4), and so is one recorded `failed` (review 2026-09-28 (13) #1: a
        // re-ask checks once more before it refuses); still not verifiable, the checks
        // conclude nothing.
        const git =
          row.gitFsck === "verified"
            ? { outcome: row.gitFsck, detail: null }
            : yield* checkRow(row, manifest);
        if (git.outcome === "unverified") {
          return { problems: [], unavailable: [gitSectionUnverified(git.detail)] };
        }
        if (git.outcome !== "verified") return { problems: [GIT_SECTION_FAILED] };
        const meta = yield* verifyWorktreeMeta(manifest.sections.workspace).pipe(Effect.result);
        if (Result.isFailure(meta)) {
          return { problems: [`worktree metadata unrestorable: ${meta.failure._tag}`] };
        }
        const metaDocument = meta.success;
        if (metaDocument === null) {
          return yield* sealChecks(manifest, chunked, null, null, annotations);
        }
        const tree = rawTreeOf(manifest.sections.git);
        const restoreTree =
          tree === undefined
            ? new Map<string, RestoreTreePath>()
            : yield* verifier.treeObjects(scope.projectId, manifest, tree);
        if (restoreTree === null) {
          return {
            problems: [],
            unavailable: ["the tree a restore checks out could not be listed"],
          };
        }
        const namespace = yield* restoreNamespaceProblem(manifest, metaDocument, restoreTree);
        if (namespace !== null) return { problems: [`worktree metadata: ${namespace}`] };
        return yield* sealChecks(manifest, chunked, metaDocument, restoreTree, annotations);
      }),
    ).pipe(
      againstStore,
      catchUnlessInterrupted((cause) =>
        Effect.succeed({
          problems: [],
          unavailable: [`the seal checks ended without a verdict: ${Cause.pretty(cause)}`],
        }),
      ),
    );

  /**
   * Where the seal of a capture registered before stands, for the executor's re-ask (the same
   * register again): recorded for it — as `sealStandingOf` says; its checks still running —
   * `withheld` (`verifying`), waited for within what is left of the budget; its checks found
   * problems — refused; nothing known here (Mend restarted), or its checks or its record
   * concluded nothing (`unavailable`: the store failed a read, the database failed the record)
   * — checked again, the seal recorded if they pass.
   */
  const reAsked = Effect.fnUntraced(function* (
    input: RegisterRequest,
    manifest: CaptureManifest,
    chunked: ReadonlyArray<ChunkedSection>,
    names: ReadonlyArray<string>,
    waitMs: number,
  ) {
    const recorded = yield* sealRecords.sealedCompletion(worktreeId, launchId, input.epoch);
    if (recorded !== null && recorded.captureId === input.capture_id) {
      return yield* registeredSealOutcome(input.epoch, input.capture_id, null);
    }
    const row = yield* chains.captureById(input.capture_id);
    if (row === null) return yield* registeredSealOutcome(input.epoch, input.capture_id, null);
    const key = sealKeyOf(input);
    const annotations = {
      worktreeId,
      n: input.n,
      captureId: input.capture_id,
      epoch: input.epoch,
    };
    const job = yield* sealJobFor(
      key,
      lateSealChecks(manifest, chunked, row, annotations),
      false,
      annotations,
    );
    if (!(yield* Deferred.isDone(job.settled))) {
      yield* recordWhenChecked(job, {
        worktreeId,
        epoch: input.epoch,
        captureId: input.capture_id,
        n: input.n,
        manifestKey: input.manifest_key,
        names,
        seal: {
          executorId: launchId,
          holder: scope.executorId,
          bootId: manifest.final_seal?.boot_id ?? null,
          bootGeneration: manifest.final_seal?.boot_generation ?? null,
          observation: manifest.final_seal?.observation ?? null,
        },
      });
    }
    const settled = yield* Deferred.await(job.settled).pipe(Effect.timeoutOption(waitMs));
    if (Option.isNone(settled)) return verifyingAnswer;
    // Checks or a record that concluded nothing (review 2026-09-28 (12) #4): the job is
    // dropped, and the next ask checks and records again — unless the record went through.
    if (verdictUnavailable(settled.value)) {
      const sealed = yield* sealRecords.sealedCompletion(worktreeId, launchId, input.epoch);
      if (sealed === null || sealed.captureId !== input.capture_id) {
        return unavailableAnswer(settled.value);
      }
      return yield* registeredSealOutcome(input.epoch, input.capture_id, null);
    }
    return yield* registeredSealOutcome(
      input.epoch,
      input.capture_id,
      settled.value.problems.length === 0 ? null : settled.value.problems.join("; "),
    );
  });

  /**
   * How the seal of `captureId` under `epoch` stands for this launch now: `recorded` only when
   * the store holds it for that very capture and it stands (`sealStandingOf`).
   */
  const registeredSealOutcome = Effect.fnUntraced(function* (
    epoch: number,
    captureId: string,
    problem: string | null,
  ) {
    const recorded = yield* sealRecords.sealedCompletion(worktreeId, launchId, epoch);
    if (recorded === null || recorded.captureId !== captureId) {
      return problem === null
        ? {
            outcome: { state: "refused", reason: "not-recorded" } satisfies RegisterSealOutcome,
            detail: "not recorded when this capture registered",
          }
        : {
            outcome: { state: "refused", reason: "unrestorable" } satisfies RegisterSealOutcome,
            detail: `not observed restorable: ${problem}`,
            gitSectionFailed: problem.split("; ").includes(GIT_SECTION_FAILED),
          };
    }
    const standing = yield* sealStandingOf(recorded, epochMillis).pipe(
      Effect.provideService(CaptureChainsRepo, chains),
      Effect.provideService(CaptureSealsRepo, sealRecords),
      Effect.provideService(CaptureUploadAuthorityRepo, uploadAuthority),
      Effect.provideService(BlobStore, blobs),
    );
    return standing.state === "standing"
      ? { outcome: { state: "recorded" } satisfies RegisterSealOutcome, detail: null }
      : {
          outcome: {
            state: standing.state === "void" ? "refused" : "withheld",
            reason: standing.code,
          } satisfies RegisterSealOutcome,
          detail: standing.reason,
        };
  });
  return {
    sealKeyOf,
    verifyingAnswer,
    unavailableAnswer,
    sealChecks,
    reAsked,
    registeredSealOutcome,
  };
};
