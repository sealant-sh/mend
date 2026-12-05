import { isDeepStrictEqual } from "node:util";

import type { CaptureConflictError, PackRecord } from "@mend/db";
import { WorktreeId } from "@mend/domain";
import {
  BlobStore,
  type BulkSectionReady,
  captureKeyOwner,
  type CaptureManifest,
  type CaptureReadError,
  CaptureSections,
  type ChunkedSection,
  dirPacksOf,
  keysOfSections,
  packIdxKeyOf,
  rawTreeOf,
  restoreNamespaceProblem,
  type RestoreTreePath,
  sameBulkSection,
  sectionFormatOf,
  treePrefixesOfSections,
  verifyPackPayloads,
  verifySectionRestorable,
  verifyWorktreeMeta,
  withCaptureReadPass,
  type WorktreeMetaDocument,
} from "@mend/store";
import { Cause, Deferred, Duration, Effect, FiberSet, Option, Schema } from "effect";

import { sumOf } from "./channel-state.ts";
import { CaptureRouteError, storeError } from "./errors.ts";
import { CaptureRegisterBudget } from "./policy.ts";
import { bulkKeysOf, readRegisteredManifest } from "./register-manifest.ts";
import { GIT_SECTION_FAILED, gitSectionUnverified } from "./scopes.ts";
import { makeSealChecks, timedInto } from "./seal-checks.ts";
import { type SealJob, type SealVerdict, verdictUnavailable } from "./seal-jobs.ts";
import type { SessionContext } from "./session-context.ts";
import { isFinalFlush, type RegisterRequest, type RegisterSealOutcome } from "./wire.ts";

/** How long the background verification of one register's packs may run (`register`). */
const PACK_WARM_UP_LIMIT = Duration.minutes(5);

/** The kinds Mend verifies at register; `auto` captures are verified lazily, at the plan that would restore them. */
const VERIFIED_AT_REGISTER = new Set<CaptureManifest["kind"]>([
  "checkpoint",
  "turn",
  "suspend",
  "final",
]);

/** How many times a register reads the guards again after retention moved one under it. */
const GUARD_ATTEMPTS = 3;

/** Retention condemned something a register names between its read and its CAS: read again. */
class GuardMovedError extends Schema.TaggedError<GuardMovedError>()("GuardMovedError", {}) {}

const WorktreeIdOf = (id: string): WorktreeId => WorktreeId.make(id);

const sameKeys = (x: ReadonlyArray<string>, y: ReadonlyArray<string>): boolean =>
  x.length === y.length && x.every((key, at) => key === y[at]);

/** Two chunked sections name the same tree from the same objects. */
const sameTree = (a: ChunkedSection, b: ChunkedSection): boolean =>
  a.root === b.root &&
  sectionFormatOf(a) === sectionFormatOf(b) &&
  sameKeys(a.packs, b.packs) &&
  sameKeys(dirPacksOf(a), dirPacksOf(b));

/** A section's tree failed the restorability check: 422, and what was missing when known. */
const unrestorable =
  (section: ChunkedSection) =>
  (error: CaptureReadError): Effect.Effect<never, CaptureRouteError> =>
    error._tag === "BlobStoreError"
      ? storeError("checking a section restores", section.root)(error)
      : error._tag === "BlobNotFoundError"
        ? Effect.fail(
            new CaptureRouteError({
              status: 422,
              reason: "missing-objects",
              message: `an object the section rooted at ${section.root} needs is not in the bucket`,
              missing: [error.key],
            }),
          )
        : Effect.fail(
            new CaptureRouteError({
              status: 422,
              reason: "unrestorable",
              message: `the section rooted at ${section.root} would not restore: ${
                error._tag === "ChunkNotFoundError"
                  ? `chunk ${error.hash} is in no listed pack`
                  : error._tag === "CaptureIntegrityError"
                    ? `${error.key} does not hash to ${error.expected}`
                    : `${error.key}: ${error.reason}`
              }`,
            }),
          );

const bulkPackKeys = (section: BulkSectionReady) =>
  bulkKeysOf(section).map((key) => ({
    key,
    cls: "bulk" as const,
    platform: section.platform,
  }));

/**
 * `capture.register` for one session: a capture is acknowledged only once Mend could restore it,
 * and its `final_seal` recorded only once its checks pass.
 */
export const makeRegister = (session: SessionContext) => {
  const {
    channel: {
      chains,
      retention,
      blobs,
      verifier,
      clock,
      epochMillis,
      fibers,
      registersInFlight,
      publish,
      seals: { dropSealJob, sealJobFor, recordWhenChecked },
    },
    scope,
    worktreeId,
    launchId,
    underOwnPrefix,
    underOwnWorktree,
    byteBudget,
    ledger,
    publicationGate,
    preserving,
    overByteQuota,
    holder,
    requireLease,
    requireWorktree,
  } = session;
  const {
    sealKeyOf,
    verifyingAnswer,
    unavailableAnswer,
    sealChecks,
    reAsked,
    registeredSealOutcome,
  } = makeSealChecks(session);
  const conflictToRoute = (error: CaptureConflictError) =>
    Effect.gen(function* () {
      if (error.reason === "stale_epoch") {
        const lease = yield* chains.leaseOf(worktreeId);
        return new CaptureRouteError({
          status: 409,
          reason: "stale-epoch",
          message: "the capture was registered under a stale epoch",
          ...(lease === null || lease.epoch === error.n ? {} : { live_epoch: lease.epoch }),
        });
      }
      const chain = yield* chains.headOf(worktreeId);
      return new CaptureRouteError({
        status: 409,
        reason: "wrong-parent",
        message: `the chain head is n=${chain?.headN ?? -1}, not the register's parent`,
        head_n: chain?.headN ?? -1,
        head_capture_id: chain?.head?.id ?? "",
      });
    });

  /**
   * Every bulk section the capture a register names as its parent holds, whatever its
   * platform; none for capture 0, a parent that is not on this chain, or a row that does not
   * decode (then nothing counts as carried and everything is checked).
   */
  const parentBulkSections = (parent: string | null) =>
    Effect.gen(function* () {
      if (parent === null) return [];
      const row = yield* chains.captureById(parent);
      if (row === null || row.worktreeId !== worktreeId) return [];
      const decoded = Schema.decodeUnknownOption(CaptureSections)(row.sections);
      if (Option.isNone(decoded)) return [];
      const { bulk, other_bulk } = decoded.value;
      return [...(bulk === "pending" ? [] : [bulk]), ...Object.values(other_bulk ?? {})];
    });

  /**
   * Every chunked section the parent capture holds — its workspace, its bulk, every
   * `other_bulk` entry — for the restorability check to skip what is carried unchanged.
   */
  const parentChunkedSections = (parent: string | null) =>
    Effect.gen(function* () {
      if (parent === null) return [];
      const row = yield* chains.captureById(parent);
      if (row === null || row.worktreeId !== worktreeId) return [];
      const decoded = Schema.decodeUnknownOption(CaptureSections)(row.sections);
      if (Option.isNone(decoded)) return [];
      const { workspace, bulk, other_bulk } = decoded.value;
      const trees: Array<ChunkedSection> = [workspace];
      if (bulk !== "pending") trees.push(bulk);
      trees.push(...Object.values(other_bulk ?? {}));
      return trees;
    });

  const registerOnce = Effect.fnUntraced(function* (input: RegisterRequest) {
    const startedAt = epochMillis();
    const budget = yield* CaptureRegisterBudget;
    const remaining = () => Math.max(0, budget - (epochMillis() - startedAt));
    yield* requireWorktree(input.worktree_id);
    const lease = yield* requireLease(input.epoch);
    const { manifest, bulk, otherBulk, chunked } = yield* readRegisteredManifest(session, input);
    // Another platform's bulk section the parent already holds — as its `bulk` or in its
    // `other_bulk` — was registered with the parent or before it: HEAD-ed, priced and
    // recorded then, and kept alive by retention since through every row that names it. It
    // is carried, not new, and asks nothing more of the bucket or the byte budget. One the
    // parent does not hold is checked below like a bulk section.
    const held = yield* parentBulkSections(input.parent);
    const newOtherBulk = otherBulk.filter(
      (section) => !held.some((parentSection) => sameBulkSection(parentSection, section)),
    );
    // HEAD every pack the manifest names (across epochs) before the CAS, and price the
    // ones under this epoch against the session's byte budget — once per key, at the size
    // the bucket reports (a reservation `upload.urls` took at the declared size is replaced;
    // a pack priced by an earlier register of this epoch costs nothing again).
    const named: Array<{
      readonly key: string;
      readonly cls: PackRecord["class"];
      readonly platform: string | null;
    }> = [
      ...manifest.sections.git.packs.flatMap((key) => [
        { key, cls: "git" as const, platform: null },
        { key: packIdxKeyOf(key), cls: "git" as const, platform: null },
      ]),
      // Dir packs are packs like any other: HEAD-ed, priced, recorded (and so kept alive by
      // retention through their row) under their section's class.
      ...[...manifest.sections.workspace.packs, ...dirPacksOf(manifest.sections.workspace)].map(
        (key) => ({ key, cls: "workspace" as const, platform: null }),
      ),
      ...(bulk === null ? [] : bulkPackKeys(bulk)),
      ...newOtherBulk.flatMap(bulkPackKeys),
    ];
    // A key two sections share is asked about, priced and recorded once.
    const seen = new Set<string>();
    const packKeys = named.filter(({ key }) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // The packs a capture that seals nothing lists are verified on worker threads from now
    // on, beside the register's own checks and after it answers. The sealing register that
    // follows waits for what is left of that, not for all of it (2026-10-02: a Stop's seal
    // decompressed 788 MB the register before it had just walked). What it finds wrong is
    // the seal's to say (`sealChecks`), which reads the packs again: here it is only logged, so
    // a warm-up that failed is not taken for one that finished. A sealing register runs those
    // checks itself. It runs in the channel's fibers, interrupted quietly when the channel closes.
    // Bounded: a store that stops answering must not hold the verification permits for good.
    if (manifest.final_seal === undefined) {
      yield* FiberSet.run(
        fibers,
        withCaptureReadPass(verifyPackPayloads(chunked.flatMap((section) => section.packs))).pipe(
          Effect.provideService(BlobStore, blobs),
          Effect.timeoutOption(PACK_WARM_UP_LIMIT),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(
                  "capture channel: pack warm-up ended before every pack was verified · the seal checks read them again",
                ).pipe(
                  Effect.annotateLogs({
                    worktreeId,
                    n: input.n,
                    captureId: input.capture_id,
                    epoch: input.epoch,
                    cause: Cause.pretty(cause),
                  }),
                ),
          ),
        ),
      );
    }
    // Every chunked section the parent holds: one this capture holds unchanged was checked
    // restorable when the parent registered, and the parent — the head — keeps its objects
    // alive; only what is new is walked.
    const parentTrees = yield* parentChunkedSections(input.parent);
    // Everything the capture names, carried sections included, and the chains those objects
    // belong to: retention may condemn any of them (`capture-retention.ts`).
    const referenced = [
      ...new Set([
        ...keysOfSections(manifest.sections),
        ...treePrefixesOfSections(manifest.sections),
      ]),
    ];
    const owners = [
      ...new Set([
        worktreeId,
        ...referenced.flatMap((key) => {
          const owner = captureKeyOwner(key);
          return owner === null ? [] : [WorktreeIdOf(owner)];
        }),
      ]),
    ];

    // `final_seal` (cross-repo decision 1): sealantd's word that this executor's final flush
    // completed. It is recorded with the CAS — so only on a capture that lands on a chain
    // registered up to it — and only when complete and naming the executor this token is
    // scoped to and the epoch it registers under, and only once Mend observed every section
    // restore: the chunked ones walked below, the git section verified, the worktree
    // metadata checked against the tree it applies to (`sealed`, in the attempt). Anything
    // else registers the capture and seals nothing: the bytes are kept, and no completion is
    // claimed on their behalf.
    const seal = manifest.final_seal ?? null;
    const sealHolds =
      seal !== null && seal.complete && seal.epoch === input.epoch && seal.executor === launchId;
    if (seal !== null && !sealHolds) {
      yield* Effect.logWarning(
        "capture channel: a final seal that does not hold · registered without it",
      ).pipe(
        Effect.annotateLogs({
          worktreeId,
          n: input.n,
          captureId: input.capture_id,
          epoch: input.epoch,
          executorId: scope.executorId,
          launchId,
          seal: JSON.stringify(seal),
        }),
      );
    }

    const sealKey = sealKeyOf(input);
    const annotations = {
      worktreeId,
      n: input.n,
      captureId: input.capture_id,
      epoch: input.epoch,
    };
    /** This register's seal checks, kept across its guard retries. */
    let job: SealJob | undefined;
    // How long each step of this register took; logged for the kinds a person waits on.
    const registerTook: Record<string, number> = {};
    /** What the store records of the seal, with the CAS or once its checks pass. */
    const sealFields = {
      executorId: launchId,
      holder: scope.executorId,
      bootId: seal?.boot_id ?? null,
      bootGeneration: seal?.boot_generation ?? null,
      observation: seal?.observation ?? null,
    };

    // One attempt: read the guards and the tombstones, check the bucket and the trees, then
    // the CAS under those guards. A retention pass that condemned anything named here after
    // the read makes the CAS miss (`guard_moved`), and the next attempt sees its tombstones.
    const attempt = Effect.gen(function* () {
      const state = yield* retention.referenceState(owners, referenced);
      const ownerless = referenced.filter((key) => {
        const owner = captureKeyOwner(key);
        return owner !== null && !state.guards.has(WorktreeIdOf(owner));
      });
      if (ownerless.length > 0 || !state.guards.has(worktreeId)) {
        return yield* new CaptureRouteError({
          status: 422,
          reason: "missing-objects",
          message: `${ownerless.length} object(s) the manifest names belong to a worktree that is gone`,
          missing: ownerless,
        });
      }
      // A key retention condemned is never registered again, whatever became of its bytes
      // since (cross-repo decision 6): a pass that checked, stalled and deleted after its
      // claim lapsed can still remove the bytes at that key, so bytes uploaded there again
      // are never a capture's. The executor uploads the content under a new key — a new
      // generation (`captures/<worktree>/<epoch>/g<generation>/…`) — and registers that.
      if (state.tombstones.length > 0) {
        return yield* new CaptureRouteError({
          status: 422,
          reason: "missing-objects",
          message: `retention condemned ${state.tombstones.length} object(s) the manifest names: a condemned key is never registered again — upload the content under a new key`,
          missing: state.tombstones.map((tombstone) => tombstone.key),
        });
      }
      const missing: Array<string> = [];
      const records: Array<PackRecord> = [];
      const sizes = new Map<string, number>();
      const priced = new Map(ledger);
      let newBytes = 0;
      for (const { key, cls, platform } of packKeys) {
        const head = yield* blobs.head(key).pipe(Effect.catch(storeError("HEAD on a pack", key)));
        if (head === null) {
          missing.push(key);
          continue;
        }
        sizes.set(key, head.size);
        if (key.endsWith(".idx")) continue;
        if (underOwnPrefix(key, input.epoch)) {
          const reserved = ledger.get(key);
          if (reserved !== undefined && reserved !== head.size) {
            // Refuse without removing: an earlier register of this epoch may already
            // reference the object, and the manifest never commits past this point.
            return yield* new CaptureRouteError({
              status: 409,
              reason: "size-mismatch",
              message: `${key} holds ${head.size} bytes, not the ${reserved} declared`,
              key,
            });
          }
          if (reserved === undefined) newBytes += head.size;
          priced.set(key, head.size);
        }
        records.push({
          key,
          class: cls,
          bytes: head.size,
          worktreeId: underOwnWorktree(key) ? worktreeId : null,
          epoch: underOwnPrefix(key, input.epoch) ? input.epoch : null,
          platform,
        });
      }
      if (missing.length > 0) {
        return yield* new CaptureRouteError({
          status: 422,
          reason: "missing-objects",
          message: `${missing.length} pack(s) the manifest names are not in the bucket`,
          missing,
        });
      }
      const already = yield* chains.captureById(input.capture_id);
      let metaDocument: WorktreeMetaDocument | null = null;
      // Restorability before acknowledgement: every chunked section this capture brings —
      // one the parent did not hold — must restore from what it names: its root and every
      // dir object below it, every chunk in a listed pack, every hardlink's canonical member.
      // A register acknowledges preservation; a capture Mend could not restore is refused,
      // never registered.
      if (already === null) {
        for (const section of chunked) {
          if (parentTrees.some((parent) => sameTree(parent, section))) continue;
          yield* verifySectionRestorable(section, { sizes }).pipe(
            Effect.provideService(BlobStore, blobs),
            Effect.catch(unrestorable(section)),
          );
        }
        // The worktree metadata document is walked whatever the parent held: a restore
        // needs it whenever the manifest names it, and a parent's row does not say it held
        // this very document (review 2026-09-28 #17).
        metaDocument = yield* verifyWorktreeMeta(manifest.sections.workspace, { sizes }).pipe(
          Effect.provideService(BlobStore, blobs),
          Effect.catch(unrestorable(manifest.sections.workspace)),
        );
      }
      // The backstop for bytes that landed unpriced (keys the daemon sent no size for): a
      // 409 the executor's registrar reads as a refusal of THIS capture, not a transport
      // failure to retry — the bytes are in the bucket and the same register can never
      // pass. What landed is off-chain and retires with its epoch prefix.
      let quotaExemptionReported = false;
      const checkRegisterQuota = Effect.fnUntraced(function* (
        currentPriced: ReadonlyMap<string, number>,
        additional: number,
      ) {
        const used = sumOf(ledger);
        if (already === null && sumOf(currentPriced) > byteBudget) {
          const finalFlush = isFinalFlush(input);
          if (!preserving && manifest.kind !== "final" && !finalFlush) {
            return yield* overByteQuota(409, used, additional);
          }
          if (quotaExemptionReported) return;
          yield* Effect.logInfo(
            "capture channel: register over the byte quota while preserving what the executor holds · not refused",
          ).pipe(
            Effect.annotateLogs({
              worktreeId,
              n: input.n,
              epoch: input.epoch,
              kind: manifest.kind,
              launchId,
              limit: byteBudget,
              used,
              requested: additional,
              exemptedBytes: sumOf(currentPriced) - byteBudget,
              exemptedFor: preserving ? "drain" : finalFlush ? "flush: final" : "final capture",
            }),
          );
          quotaExemptionReported = true;
        }
      });
      yield* checkRegisterQuota(priced, newBytes);
      // `git_fsck` records Mend's observation, never the executor's claim: the kinds a
      // pickup or a review would restore are verified before the CAS (index-pack --verify
      // and a connectivity walk on the runner); `auto` captures land `unverified` and are
      // verified by the first plan that would restore them. A failed section is accepted
      // and marked — the chain advances, the plan and the reads route around it.
      const verification =
        already !== null || !VERIFIED_AT_REGISTER.has(manifest.kind)
          ? null
          : yield* verifier
              .verify(scope.projectId, manifest)
              .pipe(timedInto(clock, registerTook, "gitVerifyMs"));
      const gitFsck = already?.gitFsck ?? verification?.outcome ?? "unverified";
      if (verification !== null && verification.outcome !== "verified") {
        yield* Effect.logWarning(
          `capture channel: git section ${verification.outcome === "failed" ? "failed verification" : "not verified"} at register · observed`,
        ).pipe(
          Effect.annotateLogs({
            worktreeId,
            n: input.n,
            captureId: input.capture_id,
            kind: manifest.kind,
            epoch: input.epoch,
            claimed: manifest.sections.git.fsck,
            detail: verification.detail,
          }),
        );
      }
      // The tree a restore checks out (`rawTreeOf`: `raw_tree` when the section has one, else
      // the worktree tree), listed once from the packs the verification installed: what the
      // worktree metadata document and its links are checked against. Null when Mend could
      // not list it (git not verified, the runner unavailable); an empty map when the capture
      // names no tree (nothing tracked).
      const restoreTree = yield* Effect.gen(function* () {
        if (metaDocument === null) return null;
        const tree = rawTreeOf(manifest.sections.git);
        if (tree === undefined) return new Map<string, RestoreTreePath>();
        return verification?.outcome === "verified"
          ? yield* verifier
              .treeObjects(scope.projectId, manifest, tree)
              .pipe(timedInto(clock, registerTook, "restoreTreeMs"))
          : null;
      });
      // The worktree metadata document against the namespace it applies to (review
      // 2026-09-28 (3) #20, (7) #9): sealantd applies it over the tree the git class checked
      // out — the raw tree, not the worktree tree, when the section has one — and the classes
      // restored over it, and fails the whole materialize on a file or a symlink it names
      // that is not there. A document that names what that namespace does not hold is
      // refused (422 `unrestorable`); one Mend could not list registers unchecked and seals
      // nothing.
      const metaNamespace = yield* Effect.gen(function* () {
        if (metaDocument === null) return "verified" as const;
        if (restoreTree === null) return "unverified" as const;
        const problem = yield* restoreNamespaceProblem(manifest, metaDocument, restoreTree).pipe(
          Effect.provideService(BlobStore, blobs),
          timedInto(clock, registerTook, "namespaceMs"),
        );
        if (problem !== null) {
          return yield* new CaptureRouteError({
            status: 422,
            reason: "unrestorable",
            message: `the worktree metadata would not apply over the tree the restore checks out: ${problem}`,
          });
        }
        return "verified" as const;
      });
      // A seal needs, first, what is already known here: the git section verified, the
      // worktree metadata verified against the namespace it applies to, and every class
      // captured — a manifest whose bulk class is still `"pending"` names work it does not
      // hold (review 2026-09-28 (5) #10); a class captured empty is a ready section naming
      // nothing, never pending.
      const bulkCaptured = manifest.sections.bulk !== "pending";
      const factProblems = [
        gitFsck === "failed" ? GIT_SECTION_FAILED : null,
        bulkCaptured ? null : "bulk class pending",
      ].filter((problem) => problem !== null);
      // What could not be observed is no fact about the capture (review 2026-09-28 (12) #4):
      // a git section the verifier could not walk (its cache not prepared, the bucket not
      // answering), a tree it could not list. Withheld (`unavailable`); the re-ask verifies
      // again (`lateSealChecks`).
      const factUnavailable = [
        gitFsck === "unverified" ? gitSectionUnverified(verification?.detail ?? null) : null,
        gitFsck !== "failed" && metaNamespace === "unverified"
          ? "the tree a restore checks out could not be listed"
          : null,
      ].filter((reason) => reason !== null);
      // Then what reads the objects back (`sealChecks`): the chunk payloads, the cross-class
      // links, the tracked links, the inode promises. One verification per sealing capture
      // at a time (`sealJobFor`, e2e8 F2), waited for only within the register's budget: past
      // it, the capture registers without the seal and the checks go on.
      if (
        already === null &&
        sealHolds &&
        factProblems.length === 0 &&
        factUnavailable.length === 0
      ) {
        job ??= yield* sealJobFor(
          sealKey,
          sealChecks(manifest, chunked, metaDocument, restoreTree, annotations),
          true,
          annotations,
        );
      }
      const verdict =
        job === undefined
          ? null
          : yield* Deferred.await(job.verdict).pipe(
              Effect.timeoutOption(remaining()),
              timedInto(clock, registerTook, "sealChecksMs"),
            );
      const pendingSeal = verdict !== null && Option.isNone(verdict);
      // Checks that concluded nothing (the store failed a read, review 2026-09-28 (12) #4):
      // registered without the seal, answered `withheld` (`unavailable`), checked again on
      // the next ask — never a verdict about the capture.
      const unavailable: SealVerdict | null =
        factProblems.length === 0 && factUnavailable.length > 0
          ? { problems: [], unavailable: factUnavailable }
          : verdict !== null && Option.isSome(verdict) && verdictUnavailable(verdict.value)
            ? verdict.value
            : null;
      const problems = [
        ...factProblems,
        ...(verdict !== null && Option.isSome(verdict) ? verdict.value.problems : []),
      ];
      const sealed =
        sealHolds &&
        already === null &&
        !pendingSeal &&
        unavailable === null &&
        problems.length === 0;
      const sealProblem =
        !sealHolds || sealed || pendingSeal || unavailable !== null || already !== null
          ? null
          : problems.join("; ");
      if (sealProblem !== null) {
        yield* Effect.logWarning(
          "capture channel: a final seal over sections not verified restorable · registered without it",
        ).pipe(Effect.annotateLogs({ ...annotations, problems: sealProblem }));
      }
      // Verification and bucket reads are done. Competing uploads/registers use this
      // same short gate only for fresh quota facts, durable CAS and local accounting.
      const outcome = yield* publicationGate.withPermits(1)(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const currentPriced = new Map(ledger);
            const ownPrices = new Map<string, number>();
            let additional = 0;
            for (const [key, bytes] of sizes) {
              if (!underOwnPrefix(key, input.epoch) || key.endsWith(".idx")) continue;
              const reserved = ledger.get(key);
              if (reserved !== undefined && reserved !== bytes)
                return yield* new CaptureRouteError({
                  status: 409,
                  reason: "size-mismatch",
                  message: `${key} holds ${bytes} bytes, not the ${reserved} declared`,
                  key,
                });
              if (reserved === undefined) additional += bytes;
              currentPriced.set(key, bytes);
              ownPrices.set(key, bytes);
            }
            yield* restore(checkRegisterQuota(currentPriced, additional));
            const accepted = yield* restore(
              chains
                .register({
                  ...(sealed ? { seal: sealFields } : {}),
                  holder,
                  worktreeId,
                  id: input.capture_id,
                  n: input.n,
                  parent: input.parent,
                  epoch: input.epoch,
                  seq: BigInt(manifest.seq),
                  kind: manifest.kind,
                  manifestKey: input.manifest_key,
                  sections: manifest.sections,
                  gitFsck,
                  guards: owners.map((owner) => ({
                    worktreeId: owner,
                    guard: state.guards.get(owner) ?? 0,
                  })),
                  names: referenced,
                })
                .pipe(
                  Effect.catch(
                    (error): Effect.Effect<never, CaptureRouteError | GuardMovedError> =>
                      error.reason === "guard_moved"
                        ? Effect.fail(new GuardMovedError())
                        : conflictToRoute(error).pipe(Effect.flatMap(Effect.fail)),
                  ),
                ),
            );
            if (!accepted.lostAck) {
              for (const [key, bytes] of ownPrices) ledger.set(key, bytes);
            }
            return accepted;
          }),
        ),
      );
      return {
        outcome,
        records,
        sealProblem,
        pendingSeal,
        unavailable,
        verdict,
        already,
      };
    });
    // One verification pass (e2e8 F2): whatever the attempts read — dir packs, pack indexes,
    // pack payloads, the chunks a member's digest needs — is read once for all of them.
    const { outcome, records, sealProblem, pendingSeal, unavailable, verdict, already } =
      yield* attempt.pipe(
        Effect.retry({
          while: (error) => error._tag === "GuardMovedError",
          times: GUARD_ATTEMPTS - 1,
        }),
        Effect.catchTag("GuardMovedError", () =>
          Effect.die(
            new Error(
              `capture channel: retention kept moving the chains this capture names (${GUARD_ATTEMPTS} attempts)`,
            ),
          ),
        ),
        withCaptureReadPass,
        Effect.provideService(BlobStore, blobs),
      );
    if (!outcome.lostAck) {
      yield* retention.recordPacks(records);
      const row = yield* chains.captureById(input.capture_id);
      if (row !== null) publish(row);
    }
    // A verdict that concluded nothing is not kept: the next ask checks again.
    if (unavailable !== null && job !== undefined) yield* dropSealJob(job);
    // The seal's outcome, as the store holds it now (cross-repo decision 22): the executor
    // answers its FINAL complete only on `recorded`. A lost-answer retry reads it anew.
    const sealAnswer =
      seal === null
        ? null
        : !sealHolds
          ? {
              outcome: {
                state: "refused",
                reason: !seal.complete
                  ? "incomplete"
                  : seal.epoch !== input.epoch
                    ? "epoch"
                    : "executor",
              } satisfies RegisterSealOutcome,
              detail: `the seal is not this launch's completed final flush under epoch ${input.epoch}`,
            }
          : pendingSeal && !outcome.lostAck && job !== undefined
            ? yield* Effect.gen(function* () {
                // Past the budget: registered without the seal, which is recorded once the
                // checks pass. The executor's re-ask (this register again) reads it then.
                if (job !== undefined) {
                  yield* recordWhenChecked(job, {
                    worktreeId,
                    epoch: input.epoch,
                    captureId: input.capture_id,
                    n: input.n,
                    manifestKey: input.manifest_key,
                    names: referenced,
                    seal: sealFields,
                  });
                }
                return verifyingAnswer;
              })
            : already !== null || outcome.lostAck
              ? yield* reAsked(input, manifest, chunked, referenced, remaining())
              : unavailable !== null
                ? unavailableAnswer(unavailable)
                : yield* Effect.gen(function* () {
                    // Answered within the budget: the CAS carried the seal, or its problems
                    // kept it out. Re-asks read that.
                    if (job !== undefined && verdict !== null && Option.isSome(verdict)) {
                      yield* Deferred.succeed(job.settled, verdict.value);
                    }
                    return yield* registeredSealOutcome(
                      input.epoch,
                      input.capture_id,
                      sealProblem,
                    ).pipe(timedInto(clock, registerTook, "sealStandingMs"));
                  });
    // A Stop waits on a final capture's register: where its time went.
    if (manifest.kind === "final" && Object.keys(registerTook).length > 0) {
      yield* Effect.logInfo("capture channel: register · timings").pipe(
        Effect.annotateLogs({
          worktreeId,
          n: input.n,
          captureId: input.capture_id,
          epoch: input.epoch,
          ...registerTook,
        }),
      );
    }
    if (sealAnswer !== null && scope.sealNotice !== undefined) {
      yield* scope.sealNotice({
        n: input.n,
        captureId: input.capture_id,
        epoch: input.epoch,
        outcome: sealAnswer.outcome,
        gitSectionFailed: "gitSectionFailed" in sealAnswer && sealAnswer.gitSectionFailed,
        ...("unfinished" in sealAnswer ? { unfinished: sealAnswer.unfinished } : {}),
      });
    }
    if (sealAnswer !== null && sealAnswer.outcome.state !== "recorded") {
      yield* Effect.logInfo(`capture channel: final seal · ${sealAnswer.outcome.state}`).pipe(
        Effect.annotateLogs({
          worktreeId,
          n: input.n,
          captureId: input.capture_id,
          epoch: input.epoch,
          reason: sealAnswer.outcome.reason,
          detail: sealAnswer.detail,
        }),
      );
    }
    return {
      head_n: input.n,
      head_capture_id: input.capture_id,
      epoch: lease.epoch,
      ...(sealAnswer === null ? {} : { seal: sealAnswer.outcome }),
    };
  });

  /**
   * `registerOnce`, single-flight (e2e8 F2): a register identical to one still running — the
   * executor's retry of a register it timed out — joins it and gets its answer.
   */
  const register = (input: RegisterRequest) =>
    registersInFlight.run(sealKeyOf(input), input, registerOnce(input), (running) =>
      isDeepStrictEqual(running, input),
    );
  return register;
};
