import {
  type BlobStore,
  bulkSectionFor,
  type CaptureManifest,
  type CaptureReadError,
  FORMAT_DIR_OBJECTS,
  FORMAT_DIR_PACKS,
  gitSectionHoldsRawNames,
  gitSectionHoldsTrees,
  MAX_SECTION_FORMAT,
  type SectionFormat,
  sectionFormatOf,
  sectionHoldsRawNames,
  sectionHoldsWideTimes,
  verifyWorktreeMeta,
  worktreeMetaHoldsWideTimes,
} from "@mend/store";
import { Effect } from "effect";

import { CaptureRouteError } from "./errors.ts";
import type { ManifestFeature, PlanGetRequest } from "./wire.ts";

/**
 * The features a plan's head holds that the executor did not say it reads. `stored` is the head
 * as registered, `planned` as this executor would restore it; the dir objects are walked for raw
 * names, and they and the worktree metadata document for wide times, only when the executor does
 * not read them.
 */
export const missingManifestFeatures = (
  stored: CaptureManifest,
  planned: CaptureManifest,
  input: PlanGetRequest,
): Effect.Effect<ReadonlyArray<ManifestFeature>, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const reads = new Set(input.manifest_features ?? []);
    const held: Array<ManifestFeature> = [];
    const holds = (feature: ManifestFeature, present: boolean) => {
      if (present && !reads.has(feature)) held.push(feature);
    };
    holds("worktree_meta", planned.sections.workspace.worktree_meta !== undefined);
    holds("symrefs", Object.keys(planned.sections.git.symrefs ?? {}).length > 0);
    const storedBulk = stored.sections.bulk;
    holds(
      "other_bulk",
      Object.keys(stored.sections.other_bulk ?? {}).length > 0 ||
        (input.platform !== undefined &&
          storedBulk !== "pending" &&
          storedBulk.platform !== input.platform),
    );
    holds("final_seal", planned.final_seal !== undefined);
    holds("git_trees", gitSectionHoldsTrees(planned.sections.git));
    holds("object_format", planned.sections.git.object_format !== undefined);
    holds("ref_format", planned.sections.git.ref_format !== undefined);
    if (!reads.has("raw_names")) {
      const bulk = planned.sections.bulk;
      const raw =
        gitSectionHoldsRawNames(planned.sections.git) ||
        (yield* sectionHoldsRawNames(planned.sections.workspace)) ||
        (bulk !== "pending" && (yield* sectionHoldsRawNames(bulk)));
      holds("raw_names", raw);
    }
    if (!reads.has("wide_times")) {
      const bulk = planned.sections.bulk;
      const wide =
        (yield* sectionHoldsWideTimes(planned.sections.workspace)) ||
        (bulk !== "pending" && (yield* sectionHoldsWideTimes(bulk))) ||
        worktreeMetaHoldsWideTimes(yield* verifyWorktreeMeta(planned.sections.workspace));
      holds("wide_times", wide);
    }
    return held;
  });

/** 409 `manifest-features`: the plan holds manifest features the executor did not say it reads. */
export const featuresRefusal = (missing: ReadonlyArray<ManifestFeature>) =>
  new CaptureRouteError({
    status: 409,
    reason: "manifest-features",
    message: `the head holds ${missing.join(", ")}; this executor does not say it reads ${missing.length === 1 ? "it" : "them"} (plan.get manifest_features) — run a sealantd that does`,
    missing,
  });

/** What an executor says it reads: 1 unless it names a higher format (capped at what Mend reads). */
export const readerFormatOf = (input: PlanGetRequest): SectionFormat =>
  input.manifest_format !== undefined && input.manifest_format >= FORMAT_DIR_PACKS
    ? MAX_SECTION_FORMAT
    : FORMAT_DIR_OBJECTS;

/** The format `plan.get` answers: the configured one, never above what the executor reads. */
export const answeredFormat = (configured: SectionFormat, reads: SectionFormat): SectionFormat =>
  configured === FORMAT_DIR_PACKS && reads === FORMAT_DIR_PACKS
    ? FORMAT_DIR_PACKS
    : FORMAT_DIR_OBJECTS;

/** The highest section format a plan's manifest asks its reader to read: its workspace and bulk. */
export const planFormatOf = (manifest: CaptureManifest): SectionFormat => {
  const bulk = manifest.sections.bulk;
  return bulk !== "pending" && sectionFormatOf(bulk) === FORMAT_DIR_PACKS
    ? FORMAT_DIR_PACKS
    : sectionFormatOf(manifest.sections.workspace);
};

/** 409 `manifest-format`: the plan holds a section the executor did not say it reads. */
export const formatRefusal = (reads: SectionFormat, holds: SectionFormat) =>
  new CaptureRouteError({
    status: 409,
    reason: "manifest-format",
    message: `the head holds a format-${holds} section; this executor reads format ${reads} (plan.get manifest_format) — run a sealantd that reads format ${holds}`,
  });

/**
 * The head as this executor may restore it: as `bulk`, the bulk section captured on its own
 * platform — the head's `bulk`, else the one `other_bulk` carries for it — else `"pending"`.
 * `other_bulk` is answered as stored: sealantd reads the head's stored manifest for what it
 * carries on, and takes only the bulk section from this answer (`boot/capture.rs`
 * `continue_bulk`), which it restores only when it is one of the head's own, stamped for its
 * platform.
 */
export const planForPlatform = (
  manifest: CaptureManifest,
  platform: string | undefined,
): CaptureManifest => {
  if (platform === undefined) return manifest;
  const bulk = bulkSectionFor(manifest.sections, platform);
  return bulk === manifest.sections.bulk
    ? manifest
    : { ...manifest, sections: { ...manifest.sections, bulk } };
};
