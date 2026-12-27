import type { CaptureManifest, SectionFormat } from "@mend/store";
import type { PlanRepository } from "@sealant/sdk";
import { type Effect, Schema } from "effect";

import type { PlanRemote } from "../capture-remotes.ts";
import type { PlanSource } from "../capture-sources.ts";
import type { CaptureRouteError } from "./errors.ts";

// ─── Wire types ─────────────────────────────────────────────────────────────

export const PlanGetRequest = Schema.Struct({
  worktree_id: Schema.optional(Schema.NullOr(Schema.String)),
  /** 0 = "not claimed yet": the first plan of a booting executor claims the lease. */
  epoch: Schema.optional(Schema.Int),
  /**
   * The executor's `<os>-<arch>-<libc>` (sealantd follow-up, PLATFORM-FEEDBACK.md 2026-09-13;
   * the key its bulk class stamps on its captures). When named, the answer's bulk section is the
   * head's `bulk` if it was captured on that platform, else the section the head's `other_bulk`
   * carries for it (sealantd PR #101), else `"pending"` with no packs presigned: the executor
   * never restores a dependency tree built for another platform (decision 2), and the engine
   * runs the install command instead. Absent = the whole head, unchanged (an older sealantd).
   */
  platform: Schema.optional(Schema.String),
  /**
   * The highest section format the executor READS (the request's half of `manifest_format`;
   * a sealantd wire addition, `registrar.rs` "`manifest_format` on `plan.get`"). Absent = 1:
   * an executor that predates dir packs, or one that does not say. Mend never hands a plan
   * holding a section above it — `plan.get` answers 409 `manifest-format` before it claims the
   * lease or presigns anything, because an older reader takes a format-2 root digest for a key
   * and can rewrite the worktree's git state before it fails — and answers `manifest_format`
   * no higher than it, so an executor never writes what it could not restore.
   */
  manifest_format: Schema.optional(Schema.Int),
  /**
   * The manifest features the executor READS (`MANIFEST_FEATURES`), beside `manifest_format`:
   * the format gate negotiates how dir objects are stored, not what a manifest means. A head
   * holding a feature the executor does not list is refused (409 `manifest-features`, naming
   * them in `missing`) before the claim, because an executor that ignores one restores less
   * than was saved or drops it from the captures it writes next. Absent = none.
   */
  manifest_features: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The launch the executor says it is (cross-repo decision 11; sealantd round 4), from its first
   * `plan.get` on: as its launcher named it, or as its own disk last recorded it. The token
   * already names a launch; a request naming another is refused (409 `launch-mismatch`, which
   * sealantd reads as a refusal of the boot) — an executor never plans, and so never holds a
   * lease or seals, as a launch its token was not issued for. Absent = the executor does not
   * say (an older daemon): the token alone decides.
   */
  launch: Schema.optional(Schema.String),
  /**
   * The `upload.urls` answer shapes the executor reads beyond `urls` and `multipart` (cross-repo
   * decision 20, review 2026-09-28 (7) #7; sealantd round 7): `present` — a key the bucket holds
   * is answered in `present`, with no URL. Absent (every older daemon, which requires a URL for
   * every key it asks about and reads a 412 as uploaded): a stored key is answered with a
   * write-once URL, as before, once its bytes are verified.
   */
  upload_answers: Schema.optional(Schema.Array(Schema.String)),
});
export type PlanGetRequest = typeof PlanGetRequest.Type;

/** The `upload.urls` answer shape an executor lists in `plan.get`'s `upload_answers` to read it. */
export const UPLOAD_ANSWER_PRESENT = "present";

/**
 * The executor sends `x-amz-checksum-sha256` on a PUT whose URL signs it, and declares in
 * `upload.urls` the SHA-256 of each key whose name does not say it (sealantd `registrar.rs`,
 * "Bytes-bound PUT URLs"). On a store that `bindsBytes` (Garage) its URLs are bound to their
 * bytes, and hold no authority to replace an object: no seal waits for them.
 */
export const UPLOAD_ANSWER_SHA256 = "sha256";

/**
 * What a manifest can say beyond its sections' formats, each of which a reader must act on:
 *
 * - `worktree_meta`: `sections.workspace.worktree_meta`, the metadata overlay a restore applies
 *   (modes, nanosecond mtimes, untracked directories, hardlink groups of the working tree).
 * - `symrefs`: `sections.git.symrefs`, symbolic refs other than `HEAD` a restore writes.
 * - `other_bulk`: `sections.other_bulk`, other platforms' bulk sections an executor carries into
 *   every capture it writes — and needed as soon as the head's own bulk section was captured on
 *   another platform than the executor's, which then carries it there.
 * - `raw_names`: `raw_name` / `raw_target` on dir entries, the bytes of names and symlink texts
 *   that are not UTF-8; and escaped keys (characters of `U+10FF80..=U+10FFFF`) among the git
 *   section's ref names, symbolic refs and targets, or `head`.
 * - `final_seal`: the manifest's `final_seal`, a completed final flush of the executor that wrote
 *   it.
 * - `git_trees`: `sections.git.worktree_tree` / `index_tree` / `raw_tree` (sealantd review 3):
 *   the trees in their own fields, `refs` the repository's refs whatever their names, and a raw
 *   tree a restore writes back without conversion. An executor that reads the trees from the
 *   pseudo-refs would restore neither the raw bytes nor a user ref under `refs/sealant/capture/`.
 * - `object_format`: `sections.git.object_format` (sealantd review 8 #10), the repository's object
 *   format when it is not `sha1`. An executor that does not read it would install a SHA-256 pack
 *   into a SHA-1 repository and fail its restore.
 * - `ref_format`: `sections.git.ref_format` (sealantd review 9 #1, cross-repo decision 24), the
 *   repository's ref backend when it is not `files` (`reftable`). An executor that does not read
 *   it would restore a files repository under a reftable one's tables.
 * - `wide_times` (sealantd review 10, 4c94bd4): a dir entry of the answered workspace or bulk
 *   section, or an entry of its worktree metadata document, has an `mtime` outside signed 64-bit
 *   nanoseconds — a time before 1677 or after 2262, a JSON integer outside i64. Mend keeps every
 *   integer mtime as the exact `bigint` its source text says (never a double, never clamped) and
 *   compares it exactly; an executor that does not read them would refuse the number or write a
 *   false time.
 */
export const MANIFEST_FEATURES = [
  "worktree_meta",
  "symrefs",
  "other_bulk",
  "raw_names",
  "final_seal",
  "git_trees",
  "object_format",
  "ref_format",
  "wide_times",
] as const;
export type ManifestFeature = (typeof MANIFEST_FEATURES)[number];

export interface PlanGetResponse {
  readonly worktree_id: string;
  /** The epoch the caller now holds; sealantd carries it on every later call. */
  readonly epoch: number;
  readonly head: {
    readonly n: number;
    readonly capture_id: string;
    readonly manifest_key: string;
    readonly manifest: CaptureManifest;
  } | null;
  readonly get_urls: Readonly<Record<string, string>>;
  /**
   * The highest section format this registrar reads (sealantd PR #99, `registrar.rs`
   * "`manifest_format` on `plan.get`"): at 2 the executor packs a section's dir objects into dir
   * packs and names them by digest; at 1 it writes one object per directory, as before. A
   * sealantd that predates dir packs ignores it. Either way Mend reads both formats: the answer
   * only decides what the executor writes next.
   */
  readonly manifest_format: SectionFormat;
  /**
   * Every manifest feature this registrar reads, validates and keeps (`MANIFEST_FEATURES`): an
   * executor may write any of them. A sealantd that predates the list ignores it.
   */
  readonly manifest_features: ReadonlyArray<ManifestFeature>;
  /**
   * The physical executor the session token was issued for — its launch identity
   * (`CaptureScope.launchId`, cross-repo decision 5): what a completed final flush's
   * `final_seal.executor` must name for register to record the seal. sealantd seals only when it
   * knows it (sealantd `registrar.rs` "`executor` on `plan.get`").
   */
  readonly executor: string;
  /**
   * Content to lay down beside the worktree — the project's folders and references, which a
   * captured workspace cannot bind-mount (`capture-sources.ts`). Absent when the project selected
   * none; a sealantd older than 0.16.0 ignores it.
   */
  readonly sources?: ReadonlyArray<PlanSource>;
  /**
   * The remotes the worktree's repository should have (`capture-remotes.ts`): sealantd builds
   * that repository itself, so it has none otherwise. Absent when the project has no origin; a
   * sealantd that predates plan remotes ignores it.
   */
  readonly remotes?: ReadonlyArray<PlanRemote>;
  /**
   * The checkouts of a worktree with several repositories, each a capture root of its own under
   * `/workspace/repo/<name>` with its own worktree id, epoch and head (docs/adr/0032, sealantd
   * ADR-0016). The answer's other fields are then the plain folder around them. Only answered to
   * an executor that reads them (`planReadsRepositories`); one that does not is refused.
   */
  readonly repositories?: ReadonlyArray<PlanRepository>;
}

/**
 * `upload.urls` (sealantd `registrar.rs` "Wire additions"): `keys` is the plain list it always
 * was; `sizes` (key → bytes, a subset of `keys`) names the keys the executor would upload as
 * multipart. A registrar without `sizes` support answers `urls` alone and gets single PUTs.
 */
export const UploadUrlsRequest = Schema.Struct({
  worktree_id: Schema.String,
  epoch: Schema.Int,
  keys: Schema.Array(Schema.String),
  sizes: Schema.optional(Schema.Record(Schema.String, Schema.Int)),
  /** `final` once the executor began a final flush (`isFinalFlush`). */
  flush: Schema.optional(Schema.String),
  /**
   * The SHA-256 (hex) of keys whose name does not say it — a pack index (`UPLOAD_ANSWER_SHA256`).
   * Every other capture key ends in it.
   */
  sha256: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type UploadUrlsRequest = typeof UploadUrlsRequest.Type;

/** A multipart plan: part `i` (1-based) is PUT to `part_urls[i - 1]`, `part_size` bytes each but the last. */
export interface MultipartPlan {
  readonly upload_id: string;
  readonly part_size: number;
  readonly part_urls: ReadonlyArray<string>;
}

/**
 * `upload.urls` response. `urls` is unchanged — one PUT URL per single-part key. A key taken
 * as multipart is present in `multipart` and absent from `urls`. A key the bucket already holds,
 * with the bytes its name says (`storedObjectProblem`), is answered in `present` and in neither
 * of the others (cross-repo decision 19, review 2026-09-28 (6) #9) — but only to a launch whose
 * `plan.get` listed `present` in `upload_answers` (cross-repo decision 20, review 2026-09-28
 * (7) #7): an older daemon requires a URL for every key, so it gets one write-once PUT URL for
 * the stored key, as before, and reads the 412 of a bucket that honours `If-None-Match` as
 * uploaded. The executor reads a `present` key as already uploaded. Omitted when empty.
 */
export interface UploadUrlsResponse {
  readonly urls: Readonly<Record<string, string>>;
  readonly multipart: Readonly<Record<string, MultipartPlan>>;
  readonly present?: ReadonlyArray<string>;
}

export const UploadCompleteRequest = Schema.Struct({
  worktree_id: Schema.String,
  epoch: Schema.Int,
  key: Schema.String,
  upload_id: Schema.String,
  parts: Schema.Array(Schema.Struct({ part_number: Schema.Int, etag: Schema.String })),
});
export type UploadCompleteRequest = typeof UploadCompleteRequest.Type;

export const RegisterRequest = Schema.Struct({
  worktree_id: Schema.String,
  epoch: Schema.Int,
  n: Schema.Int,
  parent: Schema.NullOr(Schema.String),
  capture_id: Schema.String,
  manifest_key: Schema.String,
  manifest: Schema.Unknown,
  /** `final` once the executor began a final flush (`isFinalFlush`). */
  flush: Schema.optional(Schema.String),
});
export type RegisterRequest = typeof RegisterRequest.Type;

/**
 * `flush` on `upload.urls` and `capture.register` (sealantd `registrar.rs`, cross-repo decision
 * 35, review 2026-09-28 (10) #6): from the moment an executor begins a final flush — whoever asked
 * for it: Mend's drain, sealant's deadline, the daemon's own shutdown, a recovery boot — until its
 * process exits, every request it sends says `"flush":"final"`. It is ending, and what it ships is
 * work it already admitted: the request is exempt from the byte and call quotas, whether or not a
 * Mend drain is under way (`CaptureScope.unmetered` covers only the drains Mend itself runs), and
 * the bytes it takes past the byte quota are logged. There is no cap: a final flush ships what the
 * executor's disk holds, under its own epoch prefix, and a first final flush is never refused.
 * Absent from an older executor and before a final flush; any other value is metered.
 */
export const isFinalFlush = (input: { readonly flush?: string | undefined }): boolean =>
  input.flush === "final";

export const ChangeSummaryRequest = Schema.Struct({
  worktree_id: Schema.String,
  epoch: Schema.Int,
  capture_id: Schema.String,
  summary: Schema.Unknown,
});
export type ChangeSummaryRequest = typeof ChangeSummaryRequest.Type;

export const HeartbeatRequest = Schema.Struct({
  worktree_id: Schema.String,
  epoch: Schema.Int,
});
export type HeartbeatRequest = typeof HeartbeatRequest.Type;

/**
 * What became of a registered manifest's `final_seal` (cross-repo decision 22, review 2026-09-28
 * (8) #5), answered as `seal` on `capture.register` whenever the manifest carries one — the
 * registrar's word, which the executor's own FINAL waits on before it answers complete:
 * - `recorded`: recorded, and it stands now — nothing handed out can replace what it names;
 * - `withheld`: recorded, but it does not stand yet. `reason`: `write-authority` (an upload URL of
 *   its epoch could still replace what it names, or one was handed out while its objects were read
 *   back), `verifying` (its objects are still being read back, or could not be) or `unavailable`
 *   (the checks could not finish: the store did not answer a read, or Mend failed to record the
 *   seal — nothing was observed wrong with the capture, and the next ask checks it again; review
 *   2026-09-28 (12) #4). Registering the same capture again (idempotent) answers it anew;
 * - `refused`: not recorded, or void — it never stands. `reason`: `incomplete` (not
 *   `complete`), `epoch` (another epoch than the register's), `executor` (another launch's),
 *   `unrestorable` (a section Mend did not observe restore), `not-recorded`, `void` (an object it
 *   names read back as other bytes). Answered on a lost-ack re-register too, as it stands then.
 * The shape is sealantd's `SealAnswer` (`registrar.rs`): `reason` is a short code; the detail is
 * logged here. Absent: the manifest carried no `final_seal`. An executor that does not read the
 * field ignores it (an unknown field), as before.
 */
export interface RegisterSealOutcome {
  readonly state: "recorded" | "withheld" | "refused";
  readonly reason?:
    | "write-authority"
    | "verifying"
    | "unavailable"
    | "incomplete"
    | "epoch"
    | "executor"
    | "unrestorable"
    | "not-recorded"
    | "void";
}

/** What `capture.register` answers. */
export interface RegisterAnswer {
  readonly head_n: number;
  readonly head_capture_id: string;
  readonly epoch: number;
  readonly seal?: RegisterSealOutcome;
}

/** What the network host serves for one session once the engine registers it. */
export interface SessionCaptureApi {
  readonly planGet: (input: PlanGetRequest) => Effect.Effect<PlanGetResponse, CaptureRouteError>;
  readonly uploadUrls: (
    input: UploadUrlsRequest,
  ) => Effect.Effect<UploadUrlsResponse, CaptureRouteError>;
  /**
   * Assemble a multipart upload write-once; 409 `exists` when the key already holds bytes.
   * `size` is the assembled object's, when the bucket reports it (the executor checks it).
   */
  readonly uploadComplete: (
    input: UploadCompleteRequest,
  ) => Effect.Effect<{ readonly size?: number }, CaptureRouteError>;
  readonly register: (input: RegisterRequest) => Effect.Effect<
    {
      readonly head_n: number;
      readonly head_capture_id: string;
      readonly seal?: RegisterSealOutcome;
    },
    CaptureRouteError
  >;
  readonly changeSummary: (
    input: ChangeSummaryRequest,
  ) => Effect.Effect<{ readonly accepted: true; readonly key: string }, CaptureRouteError>;
  readonly heartbeat: (
    input: HeartbeatRequest,
  ) => Effect.Effect<{ readonly expires_in_secs: number }, CaptureRouteError>;
}
