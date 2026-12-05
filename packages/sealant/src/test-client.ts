import { Effect, Layer, Stream } from "effect";

import type {
  PrincipalSealantPlatformServices,
  SealantClientShape,
  SealantPlatformServices,
} from "./client.ts";
import { PrincipalSealantCaptures, SealantCaptures } from "./platform-captures.ts";
import { PrincipalSealantControlPlane, SealantControlPlane } from "./platform-control-plane.ts";
import { PrincipalSealantProcesses, SealantProcesses } from "./platform-processes.ts";
import { PrincipalSealantRuns, SealantRuns } from "./platform-runs.ts";
import {
  PrincipalSealantWorkspaceAccess,
  SealantWorkspaceAccess,
} from "./platform-workspace-access.ts";
import { PrincipalSealantWorkspaces, SealantWorkspaces } from "./platform-workspaces.ts";

const notInTest = () => Effect.die(new Error("not in test"));

/** A whole platform whose every verb dies: what a test overrides the verbs it exercises over. */
export const deadSealantClient: SealantClientShape = {
  createWorkspace: notInTest,
  findWorkspaceByKey: notInTest,
  fenceWorkspaceCreate: notInTest,
  workspaceStatus: notInTest,
  restartWorkspace: notInTest,
  workspaceProcessUser: notInTest,
  sshAsRoot: notInTest,
  putCredentials: notInTest,
  releaseCredentials: notInTest,
  listCredentials: notInTest,
  applyDotfiles: notInTest,
  launchProgress: notInTest,
  readRun: notInTest,
  runHarness: notInTest,
  startHarness: notInTest,
  waitRun: notInTest,
  openSession: notInTest,
  forwardUdp: notInTest,
  forwardTarget: notInTest,
  stopWorkspace: notInTest,
  runtimeResourceId: notInTest,
  launchedRuntime: notInTest,
  executorScope: notInTest,
  captureDrain: notInTest,
  captureFlush: notInTest,
  captureStatus: notInTest,
  captureReplan: notInTest,
  runtimeDeadline: notInTest,
  bootedImage: notInTest,
  applyNetworkPolicy: notInTest,
  revokeAccess: notInTest,
  expireWorkspace: notInTest,
  sessionOutput: notInTest,
  sessionStatus: notInTest,
  attachSession: notInTest,
  sessionOutputStream: () => Stream.die("not in test"),
  writeSession: notInTest,
  closeSession: notInTest,
  execSync: notInTest,
  exec: notInTest,
  bindWorkspace: notInTest,
  diffCommits: notInTest,
  inferenceRespond: notInTest,
  recordStream: () => Stream.die("not in test"),
  recordTimeline: () => Stream.die("not in test"),
  recordCommands: notInTest,
  recordAudit: notInTest,
  recordScrollback: notInTest,
  runChanges: notInTest,
  connectionCheck: notInTest,
  resolveWorkspacePackage: notInTest,
};

/** The verbs each platform service carries: what splits one test platform into its services. */
const VERBS = {
  Workspaces: [
    "createWorkspace",
    "findWorkspaceByKey",
    "fenceWorkspaceCreate",
    "workspaceStatus",
    "restartWorkspace",
    "workspaceProcessUser",
    "sshAsRoot",
    "launchProgress",
    "stopWorkspace",
    "runtimeResourceId",
    "launchedRuntime",
    "executorScope",
    "runtimeDeadline",
    "bootedImage",
    "expireWorkspace",
    "bindWorkspace",
  ],
  WorkspaceAccess: [
    "putCredentials",
    "releaseCredentials",
    "listCredentials",
    "applyDotfiles",
    "applyNetworkPolicy",
    "revokeAccess",
  ],
  Captures: ["captureDrain", "captureFlush", "captureStatus", "captureReplan"],
  Runs: [
    "readRun",
    "runHarness",
    "startHarness",
    "waitRun",
    "recordStream",
    "recordTimeline",
    "recordCommands",
    "recordAudit",
    "recordScrollback",
    "runChanges",
  ],
  Processes: [
    "openSession",
    "forwardUdp",
    "forwardTarget",
    "sessionOutput",
    "sessionStatus",
    "attachSession",
    "sessionOutputStream",
    "writeSession",
    "closeSession",
    "execSync",
    "exec",
    "diffCommits",
  ],
  ControlPlane: ["inferenceRespond", "connectionCheck", "resolveWorkspacePackage"],
} as const;

const only = (verbs: ReadonlyArray<string>, partial: Partial<SealantClientShape>) =>
  Object.fromEntries(Object.entries(partial).filter(([verb]) => verbs.includes(verb)));

/**
 * Every platform service from one test platform: what a test that writes its platform as one
 * object (`SealantClientShape`) provides. Each service gets the same object's verbs.
 */
export const sealantPlatformLayer = (
  platform: SealantClientShape,
): Layer.Layer<SealantPlatformServices> =>
  Layer.mergeAll(
    Layer.succeed(SealantWorkspaces, platform),
    Layer.succeed(SealantWorkspaceAccess, platform),
    Layer.succeed(SealantCaptures, platform),
    Layer.succeed(SealantRuns, platform),
    Layer.succeed(SealantProcesses, platform),
    Layer.succeed(SealantControlPlane, platform),
  );

/** `sealantPlatformLayer` for the principal's services (`PrincipalSealant*`). */
export const principalSealantPlatformLayer = (
  platform: SealantClientShape,
): Layer.Layer<PrincipalSealantPlatformServices> =>
  Layer.mergeAll(
    Layer.succeed(PrincipalSealantWorkspaces, platform),
    Layer.succeed(PrincipalSealantWorkspaceAccess, platform),
    Layer.succeed(PrincipalSealantCaptures, platform),
    Layer.succeed(PrincipalSealantRuns, platform),
    Layer.succeed(PrincipalSealantProcesses, platform),
    Layer.succeed(PrincipalSealantControlPlane, platform),
  );

/** Every platform service mocked from the verbs a test writes; any other verb dies when called. */
export const sealantPlatformMock = (
  partial: Partial<SealantClientShape>,
): Layer.Layer<SealantPlatformServices> =>
  Layer.mergeAll(
    Layer.mock(SealantWorkspaces, only(VERBS.Workspaces, partial)),
    Layer.mock(SealantWorkspaceAccess, only(VERBS.WorkspaceAccess, partial)),
    Layer.mock(SealantCaptures, only(VERBS.Captures, partial)),
    Layer.mock(SealantRuns, only(VERBS.Runs, partial)),
    Layer.mock(SealantProcesses, only(VERBS.Processes, partial)),
    Layer.mock(SealantControlPlane, only(VERBS.ControlPlane, partial)),
  );

/** `sealantPlatformMock` for the principal's services (`PrincipalSealant*`). */
export const principalSealantPlatformMock = (
  partial: Partial<SealantClientShape>,
): Layer.Layer<PrincipalSealantPlatformServices> =>
  Layer.mergeAll(
    Layer.mock(PrincipalSealantWorkspaces, only(VERBS.Workspaces, partial)),
    Layer.mock(PrincipalSealantWorkspaceAccess, only(VERBS.WorkspaceAccess, partial)),
    Layer.mock(PrincipalSealantCaptures, only(VERBS.Captures, partial)),
    Layer.mock(PrincipalSealantRuns, only(VERBS.Runs, partial)),
    Layer.mock(PrincipalSealantProcesses, only(VERBS.Processes, partial)),
    Layer.mock(PrincipalSealantControlPlane, only(VERBS.ControlPlane, partial)),
  );

/** The platform services in context, read back as one object: what a test wraps or calls. */
export const sealantPlatform: Effect.Effect<SealantClientShape, never, SealantPlatformServices> =
  Effect.gen(function* () {
    return {
      ...(yield* SealantWorkspaces),
      ...(yield* SealantWorkspaceAccess),
      ...(yield* SealantCaptures),
      ...(yield* SealantRuns),
      ...(yield* SealantProcesses),
      ...(yield* SealantControlPlane),
    };
  });

/** `sealantPlatform` for the principal's services. */
export const principalSealantPlatform: Effect.Effect<
  SealantClientShape,
  never,
  PrincipalSealantPlatformServices
> = Effect.gen(function* () {
  return {
    ...(yield* PrincipalSealantWorkspaces),
    ...(yield* PrincipalSealantWorkspaceAccess),
    ...(yield* PrincipalSealantCaptures),
    ...(yield* PrincipalSealantRuns),
    ...(yield* PrincipalSealantProcesses),
    ...(yield* PrincipalSealantControlPlane),
  };
});

/** Every platform service from one effect that builds a test platform (often over `sealantPlatform`). */
export const sealantPlatformFrom = <E, R>(
  platform: Effect.Effect<SealantClientShape, E, R>,
): Layer.Layer<SealantPlatformServices, E, R> =>
  Layer.unwrap(Effect.map(platform, sealantPlatformLayer));

/** `sealantPlatformFrom` for the principal's services. */
export const principalSealantPlatformFrom = <E, R>(
  platform: Effect.Effect<SealantClientShape, E, R>,
): Layer.Layer<PrincipalSealantPlatformServices, E, R> =>
  Layer.unwrap(Effect.map(platform, principalSealantPlatformLayer));
