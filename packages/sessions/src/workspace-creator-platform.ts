import {
  PrincipalSealantCaptures,
  PrincipalSealantControlPlane,
  PrincipalSealantProcesses,
  PrincipalSealantRuns,
  PrincipalSealantWorkspaceAccess,
  PrincipalSealantWorkspaces,
  type PrincipalSealantPlatformServices,
  SealantCaptures,
  SealantControlPlane,
  SealantProcesses,
  SealantRuns,
  SealantWorkspaceAccess,
  SealantWorkspaces,
  type SealantPlatformServices,
} from "@mend/sealant";
import { Effect, Layer } from "effect";

import {
  capturesByWorkspaceCreator,
  controlPlaneByWorkspaceCreator,
  processesByWorkspaceCreator,
  runsByWorkspaceCreator,
  workspaceAccessByWorkspaceCreator,
  workspacesByWorkspaceCreator,
  WorkspaceCaller,
} from "./workspace-caller.ts";

/*
 * The platform services every part of the server reaches the platform through, under the rule: the
 * principal's own services (`PrincipalSealant*`), with every call about a workspace made as its
 * creator for whoever may work there. The only readers of `PrincipalSealant*`.
 */
const SealantWorkspacesByWorkspaceCreatorLayer: Layer.Layer<
  SealantWorkspaces,
  never,
  PrincipalSealantWorkspaces | WorkspaceCaller
> = Layer.effect(
  SealantWorkspaces,
  Effect.gen(function* () {
    return workspacesByWorkspaceCreator(yield* PrincipalSealantWorkspaces, yield* WorkspaceCaller);
  }),
);

const SealantWorkspaceAccessByWorkspaceCreatorLayer: Layer.Layer<
  SealantWorkspaceAccess,
  never,
  PrincipalSealantWorkspaceAccess | WorkspaceCaller
> = Layer.effect(
  SealantWorkspaceAccess,
  Effect.gen(function* () {
    return workspaceAccessByWorkspaceCreator(
      yield* PrincipalSealantWorkspaceAccess,
      yield* WorkspaceCaller,
    );
  }),
);

const SealantCapturesByWorkspaceCreatorLayer: Layer.Layer<
  SealantCaptures,
  never,
  PrincipalSealantCaptures | WorkspaceCaller
> = Layer.effect(
  SealantCaptures,
  Effect.gen(function* () {
    return capturesByWorkspaceCreator(yield* PrincipalSealantCaptures, yield* WorkspaceCaller);
  }),
);

const SealantRunsByWorkspaceCreatorLayer: Layer.Layer<
  SealantRuns,
  never,
  PrincipalSealantRuns | WorkspaceCaller
> = Layer.effect(
  SealantRuns,
  Effect.gen(function* () {
    return runsByWorkspaceCreator(yield* PrincipalSealantRuns, yield* WorkspaceCaller);
  }),
);

const SealantProcessesByWorkspaceCreatorLayer: Layer.Layer<
  SealantProcesses,
  never,
  PrincipalSealantProcesses | WorkspaceCaller
> = Layer.effect(
  SealantProcesses,
  Effect.gen(function* () {
    return processesByWorkspaceCreator(yield* PrincipalSealantProcesses, yield* WorkspaceCaller);
  }),
);

const SealantControlPlaneByWorkspaceCreatorLayer: Layer.Layer<
  SealantControlPlane,
  never,
  PrincipalSealantControlPlane | WorkspaceCaller
> = Layer.effect(
  SealantControlPlane,
  Effect.gen(function* () {
    return controlPlaneByWorkspaceCreator(
      yield* PrincipalSealantControlPlane,
      yield* WorkspaceCaller,
    );
  }),
);

/** Every platform service under the rule (`Sealant*ByWorkspaceCreatorLayer`). */
export const SealantPlatformByWorkspaceCreatorLayer: Layer.Layer<
  SealantPlatformServices,
  never,
  PrincipalSealantPlatformServices | WorkspaceCaller
> = Layer.mergeAll(
  SealantWorkspacesByWorkspaceCreatorLayer,
  SealantWorkspaceAccessByWorkspaceCreatorLayer,
  SealantCapturesByWorkspaceCreatorLayer,
  SealantRunsByWorkspaceCreatorLayer,
  SealantProcessesByWorkspaceCreatorLayer,
  SealantControlPlaneByWorkspaceCreatorLayer,
);
