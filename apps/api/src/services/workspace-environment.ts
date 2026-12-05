import {
  SettingsFailure,
  WorkspaceEnvironmentSaveResult,
  WorkspacePackageResolutionView,
} from "@mend/api-contracts";
import { SettingsRepo } from "@mend/db";
import { MendSettings, screenRefusal, workspaceImagePackages } from "@mend/domain";
import type { ImageArchitecture, WorkspaceImage, WorkspaceImageOs } from "@mend/domain";
import { SealantControlPlane } from "@mend/sealant";
import type { WorkspacePackageResolution } from "@mend/sealant";
import { Effect } from "effect";

export interface ResolvedWorkspaceEnvironment {
  readonly workspaceImage: WorkspaceImage | null;
  readonly resolutions: ReadonlyArray<WorkspacePackageResolution>;
}

/**
 * The machine a workspace image builds for, taken as the machine Mend's server runs on: the SDK
 * reports no executor's architecture.
 */
export const serverImageArchitecture: ImageArchitecture =
  process.arch === "arm64" ? "aarch64" : "x86_64";

interface WorkspaceEnvironmentPersistence<E> {
  readonly architecture: ImageArchitecture;
  readonly getSettings: () => Effect.Effect<MendSettings, E>;
  readonly modifySettings: (
    update: (current: MendSettings) => MendSettings,
  ) => Effect.Effect<MendSettings, E>;
  readonly resolvePackage: (
    packageName: string,
    os: WorkspaceImageOs,
  ) => Effect.Effect<WorkspacePackageResolution, E>;
}

/**
 * Resolve the complete package draft for one OS, the screen's packages with it when the image has
 * a screen; no partial environment is ever accepted.
 */
export const resolveWorkspaceEnvironment = <E>(
  workspaceImage: WorkspaceImage,
  architecture: ImageArchitecture,
  resolvePackage: (
    packageName: string,
    os: WorkspaceImageOs,
  ) => Effect.Effect<WorkspacePackageResolution, E>,
): Effect.Effect<ResolvedWorkspaceEnvironment, E | SettingsFailure> =>
  Effect.gen(function* () {
    const refusal = screenRefusal(workspaceImage, architecture);
    if (refusal !== null) return yield* new SettingsFailure({ message: refusal });
    // Custom bases have no managed package catalog: names pass through verbatim to whatever
    // package manager the base itself carries (the platform fails the build readable when it
    // has none). There is nothing to resolve, so the draft saves as-is.
    if (workspaceImage.mode === "custom") {
      return { workspaceImage, resolutions: [] };
    }
    const resolved = yield* Effect.forEach(
      workspaceImagePackages(workspaceImage),
      (packageName) => resolvePackage(packageName, workspaceImage.os),
      { concurrency: 4 },
    );
    // A managed family installs the platform catalog's packages only. A name outside it resolves
    // to Repology's nearest project with no catalog id (`tree` → `python-urwidtrees`), which saved
    // and then failed every launch (RC 0.36.0-next.754, B-F2): it is not available here.
    const resolutions = resolved.map(
      (resolution): WorkspacePackageResolution =>
        resolution.status === "resolved" && resolution.canonicalId === null
          ? { ...resolution, status: "unsupported", supported: false }
          : resolution,
    );
    const canSave = resolutions.every(
      (resolution) => resolution.status === "resolved" && resolution.supported,
    );
    if (!canSave) return { workspaceImage: null, resolutions };

    const ownResolutions = resolutions.slice(0, workspaceImage.packages.length);
    const packages = [
      ...new Set(
        ownResolutions.map(
          (resolution) => resolution.canonicalId ?? resolution.packageName ?? resolution.normalized,
        ),
      ),
    ];
    return {
      workspaceImage: { ...workspaceImage, packages },
      resolutions,
    };
  });

/**
 * `resolveWorkspaceEnvironment` against the platform's package catalog, as every save runs it: the
 * instance's, an organization's and a project's. A platform failure is the save's failure.
 */
export const resolveWorkspaceEnvironmentWithSealant = (workspaceImage: WorkspaceImage) =>
  Effect.gen(function* () {
    const sealantControlPlane = yield* SealantControlPlane;
    return yield* resolveWorkspaceEnvironment(
      workspaceImage,
      serverImageArchitecture,
      sealantControlPlane.resolveWorkspacePackage,
    );
  }).pipe(
    Effect.catchTag("SealantPlatformError", (error) =>
      Effect.fail(new SettingsFailure({ message: error.message })),
    ),
  );

/** Why a whole-settings save was refused: each package that did not resolve, and why. */
export const unresolvedPackagesMessage = (
  workspaceImage: WorkspaceImage,
  resolutions: ReadonlyArray<WorkspacePackageResolution>,
): string => {
  const rejected = resolutions
    .filter((resolution) => resolution.status !== "resolved" || !resolution.supported)
    .map((resolution) =>
      resolution.status === "resolved"
        ? `${resolution.requested} (unsupported)`
        : `${resolution.requested} (${resolution.status})`,
    );
  const target = workspaceImage.mode === "custom" ? workspaceImage.baseImage : workspaceImage.os;
  return `Workspace packages did not resolve for ${target}: ${rejected.join(", ")}.`;
};

/**
 * Validate one complete environment draft, then merge it into the latest
 * settings snapshot. Reading after Sealant resolves prevents a slow save from
 * restoring settings that changed while validation was in flight.
 */
export const saveResolvedWorkspaceEnvironmentWith = <E>(
  workspaceImage: WorkspaceImage,
  merge: (latest: MendSettings, resolved: WorkspaceImage) => MendSettings,
  persistence: WorkspaceEnvironmentPersistence<E>,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolveWorkspaceEnvironment(
      workspaceImage,
      persistence.architecture,
      persistence.resolvePackage,
    );
    const resolutions = resolved.resolutions.map(
      (resolution) => new WorkspacePackageResolutionView(resolution),
    );

    if (resolved.workspaceImage === null) {
      const latest = yield* persistence.getSettings();
      return new WorkspaceEnvironmentSaveResult({
        saved: false,
        settings: latest,
        resolutions,
      });
    }

    const resolvedImage = resolved.workspaceImage;
    const saved = yield* persistence.modifySettings((latest) => merge(latest, resolvedImage));
    return new WorkspaceEnvironmentSaveResult({ saved: true, settings: saved, resolutions });
  });

export const saveResolvedWorkspaceEnvironment = (
  workspaceImage: WorkspaceImage,
  merge: (latest: MendSettings, resolved: WorkspaceImage) => MendSettings,
) =>
  Effect.gen(function* () {
    const settings = yield* SettingsRepo;
    const sealantControlPlane = yield* SealantControlPlane;
    return yield* saveResolvedWorkspaceEnvironmentWith(workspaceImage, merge, {
      architecture: serverImageArchitecture,
      getSettings: settings.get,
      modifySettings: settings.modify,
      resolvePackage: sealantControlPlane.resolveWorkspacePackage,
    });
  }).pipe(
    Effect.catchTag("SealantPlatformError", (error) =>
      Effect.fail(new SettingsFailure({ message: error.message })),
    ),
  );
