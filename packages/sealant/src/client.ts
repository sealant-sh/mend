import { RuntimeSupport, type WorkspaceImageOs, WorkspaceRuntimes } from "@mend/domain";
import { isChosenDefault, loginChoiceOf, unchosenLoginSummary } from "@mend/domain/default-login";
import type { LoginClass } from "@mend/domain/workbench";
import { reportStrayCall, untraced } from "@mend/telemetry";
import type {
  WorkspaceBind,
  WorkspaceBindOptions,
  CreateOptions,
  InferenceContinueOptions,
  InferenceRespondOptions,
  InferenceResponse,
  LossReport,
  RunCommand,
  RunFileChange,
  RunOptions,
  RunStatus,
  TimelineEntry,
  WorkspaceCaptureReplanned,
  WorkspaceCaptureStatus,
  WorkspaceCredentialHome,
  WorkspaceCredentialsPutOptions,
  WorkspaceCredentialsPutResult,
  WorkspaceDotfilesApplyOptions,
  WorkspaceProcessUserCapability,
  WorkspaceForward,
  WorkspaceCaptureOwnerMap,
  WorkspaceImageInspection,
  WorkspacePhase,
  WorkspaceStatus,
  SealantFeatures,
  SessionMode,
} from "@sealant/sdk";
import { Sealant, SealantApiError, SealantBoatError, SealantError } from "@sealant/sdk";
import type {
  Harness,
  SealantConfig,
  WorkspaceRuntimes as SdkWorkspaceRuntimes,
} from "@sealant/sdk";
import type { SshKey, WorkspaceSshInfo } from "@sealant/sdk";
import type {
  AccessRevoked,
  ApplyNetworkPolicyOptions,
  NetworkPolicyApplied,
  RevokeAccessOptions,
} from "@sealant/sdk";
import {
  ActingOwner,
  type AttachedSession,
  applyWorkspaceNetworkPolicyOp,
  archiveConnectedAccountOp,
  archiveSshKeyOp,
  bindUserPersonOp,
  cancelWorkspaceCreateOp,
  clearWorkspaceSshUserOp,
  createConnectedAccountOp,
  createRunOp,
  createSshKeyOp,
  ensureUserOp,
  expireWorkspaceOp,
  flushWorkspaceCaptureOp,
  getRunScrollbackOp,
  getRunTimelineOp,
  getSessionOutputOp,
  getSetupStateOp,
  getWorkspaceCaptureStatusOp,
  getWorkspaceCreateOp,
  inferenceRespondOp,
  listConnectedAccountsOp,
  listSshKeysOp,
  listWorkspacesOp,
  replanWorkspaceCaptureOp,
  revokeWorkspaceAccessOp,
  Runs,
  type RunsShape,
  SealantApiClient,
  type SessionAttachError,
  type SessionOutputChunk,
  Sessions,
  type SessionsShape,
  setConnectedAccountDefaultOp,
  Workspaces,
  type WorkspacesShape,
} from "@sealant/sdk/effect";
import {
  Clock,
  type Config,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  SchemaAST,
  Scope,
  Stream,
} from "effect";
import * as Context from "effect/Context";

import { ConnectedAccount, type ConnectAccountInput } from "./accounts.ts";
import { type BoatAccountsApi, boatFailureOf, makeBoatAccountsApi } from "./boat-accounts.ts";
import { SealantEnv } from "./config.ts";
import { SealantConnection } from "./connection.ts";
import { SealantPlatformError } from "./errors.ts";
import { type ForwardDestination, type OpenedForward, openWorkspaceForward } from "./forward.ts";
import { SealantIdentityStore } from "./identity.ts";
import {
  type PersonExecOptions,
  type PersonSessionOptions,
  personProcessRefusal,
  withProcessUser,
} from "./person-layout.ts";
import { SealantPrincipal } from "./principal.ts";
import {
  facadeRequestPriority,
  type SealantRequestPriority,
  withSealantRequestPriority,
} from "./request-priority.ts";
import { SealantSdkLayer } from "./sdk.ts";

export interface SessionOutputPage {
  readonly sessionId: string;
  readonly chunks: ReadonlyArray<{
    readonly sequence: string;
    readonly dataBase64: string;
  }>;
  readonly nextFrom: string;
  readonly status: "exited" | "failed" | "running" | "starting";
}

/** A session as the control plane reports it now (`Sessions.get`): its status and output high water. */
export type PlatformSession = Effect.Success<ReturnType<SessionsShape["get"]>>;

/**
 * One short command's answer (`Workspaces.execSync`): its exit code (null when its exit was not
 * seen), the first 64 KiB of each stream, and `truncated` when some of its output is not here.
 * A nonzero exit is data, not a failure.
 */
export interface WorkspaceExecSyncReading {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly runId: string;
}

export interface WorkspacePackageResolution {
  readonly requested: string;
  readonly normalized: string;
  readonly status: "resolved" | "ambiguous" | "unsupported" | "not-found" | "invalid";
  readonly canonicalId: string | null;
  readonly supported: boolean;
  readonly packageName: string | null;
  readonly alternatives: ReadonlyArray<string>;
}
/**
 * Which `capture.flush` an executor is asked for: `suspend` (processes keep running) or `final`
 * (the executor is ending: quiesce, snapshot both classes, ship everything).
 */
export type CaptureFlushKind = "suspend" | "final";

/**
 * What a stop came to, as the platform observed it (sealant's `WorkspaceStopResult`): `stopped` the
 * runtime is gone — the only termination; `draining` the platform is saving the executor's
 * captures before it removes the runtime; `kept` it keeps the runtime because they did not save;
 * `requested` the stop was accepted and nothing more is known. SDK 0.37.2's `stop()` resolves with
 * nothing, which reads `requested`.
 */
export type WorkspaceStopState = "stopped" | "draining" | "kept" | "requested";

/**
 * `discardUnsaved`: the owner's audited "discard unsaved and stop" — the platform ends the
 * workspace without draining its captures. SDK 0.37.2's `stop()` takes no options and drains
 * (sealant keeps a workspace whose queue does not move), so until the SDK carries it the option is
 * sent and ignored, and the stop reads what the platform did (PLATFORM-FEEDBACK.md 2026-09-27,
 * "A stop that discards").
 */
export interface WorkspaceStopOptions {
  readonly discardUnsaved?: boolean;
  /**
   * The control plane's attestation that this executor's final flush completed: the store's
   * sealed record of it (`final_seal`), by chain position, lease epoch and the executor the seal
   * names. sealant keeps a capture-sourced executor's disk unless it observed `complete: true`
   * itself, this attestation says so, or the owner discarded. SDK 0.37.2 takes no stop options:
   * it is sent and ignored there, and sealant keeps what it cannot confirm (PLATFORM-FEEDBACK.md
   * 2026-09-28, "A stop that carries the completion").
   */
  readonly completion?: CaptureCompletionAttestation;
}

/**
 * A completed final flush as the store sealed it: what a stop carries to sealant. `executorId` is
 * the executor's runtime identity as the platform reports it (`workspace.details().runtime
 * .resourceId`: the Docker container, the Pod, the MicroVM) — never the Sealant workspace id.
 */
export interface CaptureCompletionAttestation {
  readonly captureN: number;
  readonly epoch: number;
  readonly executorId: string;
  /**
   * The launch the seal names (`final_seal.executor`, cross-repo decision 5): sealant ignores an
   * attestation whose launch is not the one the executor's create named (sealant's next SDK).
   */
  readonly launchId?: string;
  /**
   * When the store recorded the seal (ISO 8601), by the database's clock: for display. It orders
   * nothing (cross-repo decision 17): `origin` does.
   */
  readonly sealedAt?: string;
  /**
   * Where the executor sealed in its own order (`final_seal.boot_id`, `.boot_generation`,
   * `.observation`, with the seal's epoch, launch and `n`): what sealant weighs the attestation
   * against its own latest observation of the executor by — an answer the executor made after
   * the seal, or one nothing orders against it, and the attestation does not stand (cross-repo
   * decisions 10 and 17). Absent when the seal carries no stamp (an older daemon); an SDK that
   * does not read it ignores it.
   */
  readonly origin?: CaptureCompletionOrigin;
}

/** A seal's stamp in the executor's own order, as sealant's stop reads it (`completion.origin`). */
export interface CaptureCompletionOrigin {
  readonly epoch: number;
  readonly launch: string;
  readonly bootId: string;
  readonly bootGeneration: number;
  readonly observation: number;
  readonly headN?: number;
}

/**
 * What a stop came to, with what else sealant said of it: `retained` when it keeps the executor for
 * recovery (its disk holds work not confirmed saved), and what became of a `completion`
 * attestation (`accepted` · `ignored`). Both null when the answer does not say (SDK 0.37.2).
 */
export interface WorkspaceStopAnswer {
  readonly state: WorkspaceStopState;
  readonly retained: {
    readonly reason: string | null;
    readonly recoverable: boolean | null;
  } | null;
  readonly completion: {
    readonly outcome: "accepted" | "ignored";
    readonly detail: string | null;
  } | null;
}

/** A workspace that takes stop options: every SDK's, the older ones ignoring them. */
interface StoppableWorkspace {
  readonly stop: (options?: WorkspaceStopOptions) => Promise<unknown>;
}

/**
 * `workspace.stop(options)` as Mend sends it: the options exactly as given — the completion
 * attestation whole, `sealedAt` included — or no argument at all when there are none.
 */
export const stopWith = (
  workspace: StoppableWorkspace,
  options: WorkspaceStopOptions | undefined,
) => (options === undefined ? workspace.stop() : workspace.stop(options));

const numberIn = (value: object, key: string): boolean =>
  key in value && typeof Reflect.get(value, key) === "number";

/** An answer with every field `WorkspaceCaptureStatus` requires, of the type it requires. */
export const isCaptureStatus = (value: unknown): value is WorkspaceCaptureStatus =>
  typeof value === "object" &&
  value !== null &&
  ["epoch", "pending", "stagedBytes", "uploadedObjects", "uploadedBytes", "registered"].every(
    (key) => numberIn(value, key),
  ) &&
  "worktreeId" in value &&
  typeof value.worktreeId === "string" &&
  "fenced" in value &&
  typeof value.fenced === "boolean" &&
  "paused" in value &&
  typeof value.paused === "boolean";

/**
 * A capture status as sealant answered it (`GET …/capture/status`, `POST …/capture/flush`), checked
 * for what Mend reads. A control plane that predates `refused` sends none: it reads empty, as the
 * SDK reads it.
 */
export const captureStatusOf = (
  answer: unknown,
): Effect.Effect<WorkspaceCaptureStatus, SealantPlatformError> => {
  const withRefused =
    typeof answer === "object" && answer !== null && !("refused" in answer)
      ? { ...answer, refused: [] }
      : answer;
  return isCaptureStatus(withRefused)
    ? Effect.succeed(withRefused)
    : Effect.fail(
        new SealantPlatformError({
          code: "capture_status_unreadable",
          status: null,
          message: "the capture status answer is not one Mend can read",
          cause: null,
        }),
      );
};

/** A workspace as sealant reports it now (`Workspaces.get`), in the contract's wire types. */
export type PlatformWorkspaceDetails = Effect.Success<ReturnType<WorkspacesShape["get"]>>;

/**
 * The instant the runtime itself ends the executor (a MicroVM's maximum duration), from a read of
 * the workspace: null where the runtime imposes none, none is launched yet, or the answer is not a
 * readable time.
 */
export const runtimeDeadlineOf = (details: PlatformWorkspaceDetails): Date | null => {
  const answer = details.runtime?.deadline;
  if (typeof answer !== "string" || answer === "") return null;
  const at = new Date(answer);
  return Number.isNaN(at.getTime()) ? null : at;
};

/**
 * The image the workspace's latest launch booted: its digest, else its reference; null when the
 * platform cannot say.
 */
export const bootedImageOf = (details: PlatformWorkspaceDetails): string | null => {
  const image = details.publishedImage;
  if (image === undefined) return null;
  if (image.digest !== "") return image.digest;
  return image.reference !== "" ? image.reference : null;
};

/** sealant's launch phase (sealant#342) in the SDK's public shape; null when none is reported. */
export const workspacePhaseOf = (details: PlatformWorkspaceDetails): WorkspacePhase | null => {
  const phase = details.phase;
  if (phase === undefined) return null;
  const build = phase.imageBuild;
  return {
    name: phase.name,
    ...(phase.since === undefined ? {} : { since: phase.since }),
    ...(build === undefined
      ? {}
      : {
          imageBuild: {
            ...(build.step === undefined ? {} : { step: build.step }),
            ...(build.steps === undefined ? {} : { steps: build.steps }),
            ...(build.stepName === undefined ? {} : { stepName: build.stepName }),
            progressAt: build.progressAt,
            ...(build.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: build.stallTimeoutMs }),
          },
        }),
  };
};

/**
 * A run's changes as sealant read them. `available: false` means sealant never read them (the run has
 * not ended, the reading failed, or none was recorded): the empty `files` and `diff` then say
 * nothing about what changed, and `unavailableReason` says why, when sealant gave a reason.
 */
export interface RunChangesReading {
  readonly files: ReadonlyArray<RunFileChange>;
  readonly diff: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
}

/** sealant's answer for a run's changes (`Runs.changes`), in the contract's wire types. */
export type PlatformRunChanges = Effect.Success<ReturnType<RunsShape["changes"]>>;

/**
 * Reads a run's changes with `available` and `unavailableReason` kept. A missing `available` (a
 * control plane from before sealant#313) reads as `true`, as the SDK reads it.
 */
export const runChangesOf = (changes: PlatformRunChanges): RunChangesReading => ({
  files: changes.files.map((file) => ({
    path: file.path,
    change: file.change,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
  })),
  diff: changes.diff,
  available: changes.available ?? true,
  unavailableReason: changes.unavailableReason ?? null,
});

const STOP_STATES: ReadonlyArray<WorkspaceStopState> = ["stopped", "draining", "kept", "requested"];

/** The state a stop's answer carries, when it carries one Mend knows; `requested` otherwise. */
export const workspaceStopStateOf = (answer: unknown): WorkspaceStopState => {
  if (typeof answer !== "object" || answer === null || !("state" in answer)) return "requested";
  return STOP_STATES.find((state) => state === answer.state) ?? "requested";
};

const textIn = (value: object, key: string): string | null => {
  const found: unknown = Reflect.get(value, key);
  return typeof found === "string" && found !== "" ? found : null;
};

/** A stop's answer as Mend reads it (`WorkspaceStopAnswer`); anything unknown reads null. */
export const workspaceStopAnswerOf = (answer: unknown): WorkspaceStopAnswer => {
  const state = workspaceStopStateOf(answer);
  if (typeof answer !== "object" || answer === null) {
    return { state, retained: null, completion: null };
  }
  const drain: unknown = Reflect.get(answer, "drain");
  const retainedRaw: unknown =
    typeof drain === "object" && drain !== null ? Reflect.get(drain, "retained") : undefined;
  const retained =
    typeof retainedRaw === "object" && retainedRaw !== null
      ? {
          reason: textIn(retainedRaw, "reason"),
          recoverable:
            typeof Reflect.get(retainedRaw, "recoverable") === "boolean"
              ? Reflect.get(retainedRaw, "recoverable") === true
              : null,
        }
      : null;
  const completionRaw: unknown = Reflect.get(answer, "completion");
  const outcome =
    typeof completionRaw === "object" && completionRaw !== null
      ? Reflect.get(completionRaw, "outcome")
      : undefined;
  const completion =
    typeof completionRaw === "object" &&
    completionRaw !== null &&
    (outcome === "accepted" || outcome === "ignored")
      ? { outcome, detail: textIn(completionRaw, "detail") }
      : null;
  return { state, retained, completion };
};

/**
 * What sealant last observed of a capture executor's drain, read without stopping anything:
 * `none` when sealant recorded no drain, else its `state` (`draining` · `kept` · `saved` · `gone`
 * · `stop-failed` · `stopped` · `discarded`) and whether sealant retains the executor for
 * recovery. `unsupported` is kept for callers that handle a control plane that cannot say.
 */
export type WorkspaceCaptureDrainReading =
  | { readonly kind: "unsupported" }
  | { readonly kind: "none" }
  | { readonly kind: "drain"; readonly state: string; readonly retained: boolean };

/** The drain a read of the workspace carries (`captureDrain`), as Mend reads it. */
export const captureDrainOf = (details: PlatformWorkspaceDetails): WorkspaceCaptureDrainReading => {
  const drain = details.captureDrain;
  if (drain === undefined) return { kind: "none" };
  return {
    kind: "drain",
    state: drain.state,
    retained: drain.retained !== undefined,
  };
};

/**
 * A runtime record's `resourceId`, when it is the executor `launchId` names: a record that names
 * another launch (`runtime.launchId`) is another physical executor, and a record that names none
 * (a sealant from before launch identities) is taken as it is.
 */
export const runtimeResourceIdOf = (
  details: PlatformWorkspaceDetails,
  launchId?: string,
): string | null => {
  const runtime = details.runtime;
  if (runtime === undefined || runtime.resourceId === "") return null;
  if (launchId === undefined || runtime.launchId === undefined) return runtime.resourceId;
  return runtime.launchId === launchId ? runtime.resourceId : null;
};

/** An executor's control scope and the launch it serves (SLNT-1332). */
export interface ExecutorScope {
  readonly controlScope: string;
  readonly launchId: string;
  /** `retained`: kept for recovery, whose boot dials `capture.sock` alone. */
  readonly retained: boolean;
}

/**
 * The control scope the workspace's current executor mounts at `/run/sealant`, with the launch it
 * belongs to, as sealant reports it (`runtime.controlScope`, `runtime.launchId`); null on a runtime
 * with no scope.
 */
export const executorScopeOf = (details: PlatformWorkspaceDetails): ExecutorScope | null => {
  const runtime = details.runtime;
  if (runtime === undefined) return null;
  const { controlScope, launchId } = runtime;
  return controlScope !== undefined &&
    controlScope !== "" &&
    launchId !== undefined &&
    launchId !== ""
    ? { controlScope, launchId, retained: runtime.status === "retained" }
    : null;
};

/**
 * Whether an executor ever ran for the workspace's current launch: `launched` when sealant reports a
 * runtime, `never` when it reports none (sealant keeps a runtime's record after it ends, so none
 * means none was launched: an image build that failed launches none). `unknown` is kept for
 * callers that handle a platform that cannot say.
 */
export type LaunchedRuntime = "launched" | "never" | "unknown";

export const launchedRuntimeOf = (details: PlatformWorkspaceDetails): LaunchedRuntime =>
  details.runtime === undefined ? "never" : "launched";

/**
 * A create state read as `WorkspaceCreateFence`: `cancelled`, `found` with its workspace,
 * `pending` / `none` as `open` (a point in time: the create may still arrive), anything else
 * `unknown` — never `none`.
 */
const createStateOf = (answer: unknown): WorkspaceCreateFence => {
  if (typeof answer !== "object" || answer === null) {
    return { kind: "unknown", detail: `an answer Mend does not read: ${shapeOf(answer)}` };
  }
  const state = Reflect.get(answer, "state");
  const workspaceId = textIn(answer, "workspaceId") ?? textIn(answer, "id");
  if (state === "cancelled" || Reflect.get(answer, "cancelled") === true) {
    return { kind: "cancelled" };
  }
  if ((state === "found" || state === undefined) && workspaceId !== null) {
    return { kind: "found", workspaceId };
  }
  if (state === "pending" || state === "none") return { kind: "open", state };
  return {
    kind: "unknown",
    detail: `a create state Mend does not read: ${typeof state === "string" ? state : shapeOf(answer)}`,
  };
};

/**
 * What an idempotent create's key finds: the workspace it made (`found`), that none is on record
 * as of the lookup (`none` — a point in time, never proof: the create may still be on its way,
 * review 2026-09-28 (3) #21), a cancelled key, or an answer Mend does not recognise (`unknown`).
 * `unsupported` is kept for callers that handle a platform that cannot say.
 */
export type WorkspaceByKey =
  | { readonly kind: "found"; readonly workspaceId: string }
  | { readonly kind: "none" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "unknown"; readonly detail: string }
  | { readonly kind: "unsupported" };

/** An answer's shape, for a log line: never its contents. */
const shapeOf = (value: unknown): string =>
  typeof value === "object" && value !== null
    ? `object with ${Object.keys(value).toSorted().join(",") || "no fields"}`
    : typeof value;

/** What became of the create under a key (`GET /v1/workspaces/creates/:key`), as `WorkspaceByKey`. */
export const workspaceByKeyOf = (answer: unknown): WorkspaceByKey => {
  const read = createStateOf(answer);
  switch (read.kind) {
    case "found":
      return { kind: "found", workspaceId: read.workspaceId };
    case "cancelled":
      return { kind: "cancelled" };
    case "open":
      return { kind: "none" };
    case "unknown":
      return read;
    case "unsupported":
      return read;
  }
};

/**
 * What fencing a create's key established: nothing will be made under it (`cancelled`), the
 * workspace one already made (`found`), a create still open under it (`open`: not a fence), or an
 * answer Mend does not recognise (`unknown`). `unsupported` is kept for callers that handle a
 * platform that cannot fence.
 */
export type WorkspaceCreateFence =
  | { readonly kind: "cancelled" }
  | { readonly kind: "found"; readonly workspaceId: string }
  | { readonly kind: "open"; readonly state: "pending" | "none" }
  | { readonly kind: "unknown"; readonly detail: string }
  | { readonly kind: "unsupported" };

/** `POST /v1/workspaces/creates/:key/cancel`'s answer, read as `WorkspaceCreateFence`. */
export const workspaceCreateFenceOf = (answer: unknown): WorkspaceCreateFence =>
  createStateOf(answer);

/**
 * What makes a create idempotent: the key Mend persisted before it asked (`idempotencyKey`), and
 * the launch identity of the one executor it makes (`launchId`, cross-repo decision 5 — the same
 * key), which sealant records and reports as `runtime.launchId` (sealant's next SDK).
 */
export interface WorkspaceCreateLaunch {
  readonly idempotencyKey: string;
  readonly launchId?: string;
  /**
   * `credentialsHome` (docs/adr/0016, decision 5; sealant 0.39): the launcher's logins written into
   * their own home rather than `$HOME`, for a person-layout launch. The create runs before the
   * launcher's user exists, so it names the owner by number: sealant makes a missing home for
   * `uid:gid` (0700, from `/etc/skel`) and writes every file and directory as them, and holds the
   * home for the launcher while the executor lives.
   */
  readonly credentialsHome?: CredentialsHome;
  /**
   * `sshAsOwner` (docs/adr/0016, decision 10; sealant#348): sealant's SSH gateway runs the
   * workspace's SSH sessions, VS Code Remote-SSH included, as its owner's own Linux user, the uid
   * of `credentialsHome`, for a person-layout launch. The owner is its launcher, the person whose
   * launch this create is (after the workspace stops, whoever launches the next one). Mend names no
   * user: sealant takes the owner's. It does not exist at create; until prepare makes it, the gateway
   * refuses a session rather than run it as root. Sent only where sealant reports `workspaceSshUser`
   * (`PersonLayoutPlatform.sshUser`), and only with `credentialsHome`.
   */
  readonly sshAsOwner?: true;
}

/** A home and the numeric owner sealant writes it as (docs/adr/0016, decision 5). */
export interface CredentialsHome {
  readonly path: string;
  readonly uid: number;
  readonly gid: number;
}

/**
 * A workspace as Mend holds one between calls: its id, and nothing that acts on it. Every verb on
 * `SealantClient` takes the id and reads or acts as the principal of the call it is passed to.
 */
export interface WorkspaceRef {
  readonly id: string;
}

/** A workspace a create made: its id and name. Everything else about it is read by its id. */
export interface CreatedWorkspace extends WorkspaceRef {
  readonly name: string;
}

/** A session `openSession` opened: its id, its workspace, the run it records into and its mode. */
export interface OpenedSession {
  readonly id: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly mode: SessionMode;
}

/**
 * A run as sealant reports it: its status, and its exit code once it ended (null while it runs, or
 * when its exit was not seen). A failed run is an answer, not an error.
 */
export interface PlatformRun {
  readonly id: string;
  readonly status: RunStatus;
  readonly exitCode: number | null;
  readonly errorMessage: string | null;
}

/** How long `waitRun` waits for the run to end. */
export interface WaitRunOptions {
  /**
   * Fails `run_wait_timeout` once this passes with the run still going; 30 minutes when left out.
   * `Duration.infinity` waits for as long as the run goes: a session's agent runs for hours.
   */
  readonly timeout?: Duration.Duration;
}

/**
 * One command's answer (`exec`): its exit code (-1 when its exit was not seen), its whole stdout and
 * stderr, and the run it was recorded in. A nonzero exit is data, not a failure.
 */
export interface WorkspaceExecReading {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly runId: string;
}

/**
 * A person's dotfiles as `applyDotfiles` left them: every file applied, and the bootstrap
 * (`install.sh`), when one runs, as the process `processId` of the run `runId`, which ends when it
 * does.
 */
export interface DotfilesApplyReading {
  readonly runId: string;
  readonly bootstrap: { readonly processId: string } | null;
}

/**
 * A workspace a dial opens forwards into: read once, as the dial's principal, for the dial's scope.
 * Each `open` is one bounded TCP forward (`flow: "bounded"`), open in the caller's scope until it
 * closes: it resolves only once sealant and the workspace runtime opened it, and a session-bound
 * destination resolves only with that session's binding. `signal` gives up the open, and resets
 * the forward once it is open; `deadlineMs` bounds the open.
 */
export interface WorkspaceForwardTarget {
  readonly workspaceId: string;
  readonly open: (
    port: number,
    destination: ForwardDestination,
    options: { readonly signal: AbortSignal; readonly deadlineMs: number },
  ) => Effect.Effect<OpenedForward, SealantPlatformError, Scope.Scope>;
}

/**
 * Where a launch has got, in one read of its workspace: sealant's own phase (queued, building the
 * image, booting), null when it reports none, and whether a runtime is reported yet.
 */
export interface LaunchProgress {
  readonly phase: WorkspacePhase | null;
  readonly runtimeReported: boolean;
}

/**
 * The Sealant platform for the principal in context, every workspace, run and session named by its
 * id. Every call runs on the process's one SDK context (`SealantSdkLayer`) as the principal's
 * Sealant user (`ActingOwner`), at the fiber's `RequestPriority`: no client is built or kept per
 * user. The few verbs only the SDK's Promise facade composes (a create from `CreateOptions`, an
 * image inspection, a stop that observes what became of it, forwards and the decoded record) run
 * on a facade built for that one call as that owner, at that priority, and closed when it ends.
 */
export interface SealantClientShape {
  /**
   * `launch.idempotencyKey` makes the create idempotent for the owner: a repeated create returns
   * the workspace the first one made, and `findWorkspaceByKey` finds it when the answer was lost.
   */
  readonly createWorkspace: (
    options: CreateOptions,
    launch?: WorkspaceCreateLaunch,
    /**
     * Runs beside the wait for the workspace to be ready, given its id as soon as the control
     * plane accepted the create, and is interrupted once it is ready or the create fails: what
     * lets a launch say whether the platform is still building the image or booting the executor.
     */
    watch?: (workspaceId: string) => Effect.Effect<void>,
  ) => Effect.Effect<CreatedWorkspace, SealantPlatformError>;
  /** The workspace a keyed create made (`workspaceByKeyOf`). */
  readonly findWorkspaceByKey: (key: string) => Effect.Effect<WorkspaceByKey, SealantPlatformError>;
  /**
   * Fence a keyed create whose answer was lost (`workspaceCreateFenceOf`): after `cancelled`,
   * nothing is ever made under the key.
   */
  readonly fenceWorkspaceCreate: (
    key: string,
  ) => Effect.Effect<WorkspaceCreateFence, SealantPlatformError>;
  /**
   * The workspace's status as sealant reports it now. Fails with the platform's 404
   * (`WorkspaceNotFoundError`) for a workspace it does not know, or no longer knows.
   */
  readonly workspaceStatus: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceStatus, SealantPlatformError>;
  /**
   * Relaunch a workspace into a fresh runtime (`Workspaces.restart`) and wait until it is ready
   * again, woken by its events.
   */
  readonly restartWorkspace: (workspaceId: string) => Effect.Effect<void, SealantPlatformError>;
  /**
   * Whether the workspace's processes can start as a person (sealant#343): `supported` only when
   * the sealantd of the image it booted reports `exec.user`; `unknown` when sealant does not say.
   */
  readonly workspaceProcessUser: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceProcessUserCapability, SealantPlatformError>;
  /**
   * sealant's gateway runs the workspace's SSH sessions as root from the next session channel on
   * (`DELETE /v1/workspaces/:id/ssh-user`, sealant#348).
   */
  readonly sshAsRoot: (workspaceId: string) => Effect.Effect<void, SealantPlatformError>;
  /** A person's logins written into a home of the workspace (`POST …/credentials`, ADR 0016). */
  readonly putCredentials: (
    workspaceId: string,
    options: WorkspaceCredentialsPutOptions,
  ) => Effect.Effect<WorkspaceCredentialsPutResult, SealantPlatformError>;
  /** A home's logins and record removed (`DELETE …/credentials`); idempotent. */
  readonly releaseCredentials: (
    workspaceId: string,
    home: string,
  ) => Effect.Effect<{ readonly released: boolean }, SealantPlatformError>;
  /** The homes of the running executor (`GET …/credentials`). */
  readonly listCredentials: (
    workspaceId: string,
  ) => Effect.Effect<ReadonlyArray<WorkspaceCredentialHome>, SealantPlatformError>;
  /**
   * A person's dotfiles applied as their user into their home (`workspace.dotfiles.apply`,
   * ADR 0016 decision 11). Answers once every file is applied; the bootstrap, when one runs, ends
   * with the run `runId` (`waitRun`).
   */
  readonly applyDotfiles: (
    workspaceId: string,
    options: WorkspaceDotfilesApplyOptions,
  ) => Effect.Effect<DotfilesApplyReading, SealantPlatformError>;
  /** Where a launch has got (`LaunchProgress`), in one read. */
  readonly launchProgress: (
    workspaceId: string,
  ) => Effect.Effect<LaunchProgress, SealantPlatformError>;
  /** The run as sealant reports it now. Runs outlive workspaces. */
  readonly readRun: (runId: string) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** BLOCKING: registers the harness run and resolves once it is completed, failed or cancelled. */
  readonly runHarness: (
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /**
   * NON-BLOCKING: registers the harness run with the command `harness` builds and answers with it
   * at once; follow it with `recordStream`, settle it with `waitRun`.
   */
  readonly startHarness: (
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** Waits until the run is completed, failed or cancelled (`Runs.wait`), woken by its events. */
  readonly waitRun: (
    runId: string,
    options?: WaitRunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** Open an interactive PTY or pipe session in a workspace — a durable platform resource. */
  readonly openSession: (
    workspaceId: string,
    argv: ReadonlyArray<string>,
    options?: PersonSessionOptions,
  ) => Effect.Effect<OpenedSession, SealantPlatformError>;
  /**
   * A UDP datagram pipe into the workspace, where one WS frame is exactly one datagram: one held
   * WebSocket per pipe. The target is loopback or `docker`, the workspace-scoped Docker sidecar
   * where inner compose publishes its ports. TCP goes through `openForward`.
   */
  readonly forwardUdp: (
    workspaceId: string,
    port: number,
    host: "127.0.0.1" | "docker",
  ) => Effect.Effect<WorkspaceForward, SealantPlatformError>;
  /**
   * The workspace a dial forwards into (`WorkspaceForwardTarget`), read once for the caller's
   * scope: its loopback attempt and a sidecar attempt after it open on the one read. Fails with
   * the platform's 404 for a workspace sealant does not know. UDP stays on `forwardUdp`.
   */
  readonly forwardTarget: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceForwardTarget, SealantPlatformError, Scope.Scope>;
  /**
   * Ask the platform to stop the workspace, and say what it observed (`WorkspaceStopState`). Only
   * `stopped` is a termination; anything else is watched until the platform reports one.
   */
  readonly stopWorkspace: (
    workspaceId: string,
    options?: WorkspaceStopOptions,
  ) => Effect.Effect<WorkspaceStopAnswer, SealantPlatformError>;
  /**
   * The executor's runtime identity (`runtimeResourceIdOf`): what a completion attestation names.
   * Null while no runtime is launched.
   */
  readonly runtimeResourceId: (
    workspaceId: string,
    /** Only the runtime of this launch: another launch's reads null. */
    launchId?: string,
  ) => Effect.Effect<string | null, SealantPlatformError>;
  /** Whether an executor ever ran for the workspace's current launch (`launchedRuntimeOf`). */
  readonly launchedRuntime: (
    workspaceId: string,
  ) => Effect.Effect<LaunchedRuntime, SealantPlatformError>;
  /** The control scope the workspace's executor mounts (`executorScopeOf`). */
  readonly executorScope: (
    workspaceId: string,
  ) => Effect.Effect<ExecutorScope | null, SealantPlatformError>;
  /** What sealant last observed of the executor's drain (`captureDrainOf`), stopping nothing. */
  readonly captureDrain: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceCaptureDrainReading, SealantPlatformError>;
  /**
   * Capture-sourced workspaces (sealantd ADR-0015): ship and register what the executor holds.
   * `suspend` (a checkpoint, a mode switch) forces a small-class capture and ships the queue;
   * processes keep running. `final` is for an executor that is ending: sealantd stops admitting
   * processes, ends every managed one, snapshots the small and the bulk class, then ships until
   * nothing is pending, and says `complete: true` only when all of that happened.
   */
  readonly captureFlush: (
    workspaceId: string,
    kind: CaptureFlushKind,
  ) => Effect.Effect<WorkspaceCaptureStatus, SealantPlatformError>;
  /**
   * Capture-sourced workspaces: the daemon's capture queue as it stands, nothing flushed and
   * nothing snapped — `pending`, what registered, and (from a daemon that reports them) a snap
   * that is failing (`lastSnapError`, `snapFailingSinceUnixMs`, `snapsFailed`), unreadable paths,
   * a bulk build under way. Cheap: what Mend polls while a session runs. Null is kept for callers
   * that handle a platform that cannot say.
   */
  readonly captureStatus: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceCaptureStatus | null, SealantPlatformError>;
  /**
   * Capture-sourced workspaces (sealantd 0.15 `capture.replan`): the daemon asks the session
   * channel for its plan again with no worktree named, delta-materialises the answer over its disk
   * and captures under the answered worktree and epoch from then on. The claim hook for a standby
   * executor; idempotent (`unchanged: true`).
   */
  readonly captureReplan: (
    workspaceId: string,
    /**
     * The owner map the claim needs, or null for none (sealant#333): sealant refuses a standby
     * booted with another (`owner-map-mismatch`) before its daemon is reached. Absent: nothing is
     * compared.
     */
    options?: { readonly expectedOwnerMap: WorkspaceCaptureOwnerMap | null },
  ) => Effect.Effect<WorkspaceCaptureReplanned, SealantPlatformError>;
  /**
   * When the runtime itself ends this workspace's executor, whatever anyone asks: what a planned
   * drain ahead of the platform's cap counts back from. Null where the runtime imposes no lifetime
   * (Docker, Kubernetes) or no runtime is launched yet.
   */
  readonly runtimeDeadline: (
    workspaceId: string,
  ) => Effect.Effect<Date | null, SealantPlatformError>;
  /** The image the workspace's latest launch booted (`bootedImageOf`). */
  readonly bootedImage: (workspaceId: string) => Effect.Effect<string | null, SealantPlatformError>;
  /**
   * Replace a running workspace's network policy and brokered secrets ("Apply updated policy").
   * Revocations sealant holds still win over anything listed here.
   */
  readonly applyNetworkPolicy: (
    workspaceId: string,
    options: ApplyNetworkPolicyOptions,
  ) => Effect.Effect<NetworkPolicyApplied, SealantPlatformError>;
  /** Durably revoke brokered secrets, hosts or every grant of a workspace. */
  readonly revokeAccess: (
    workspaceId: string,
    options: RevokeAccessOptions,
  ) => Effect.Effect<AccessRevoked, SealantPlatformError>;
  /** Re-arm the workspace TTL and return the platform's exact resulting expiry. */
  readonly expireWorkspace: (
    workspaceId: string,
    ttlSeconds: number,
  ) => Effect.Effect<Date | null, SealantPlatformError>;
  /** Sequence-addressed, read-only PTY output. Cursors remain decimal strings. */
  readonly sessionOutput: (
    sessionId: string,
    options: { readonly from: string; readonly limit: string },
  ) => Effect.Effect<SessionOutputPage, SealantPlatformError>;
  /**
   * The session as the control plane reports it now (`Sessions.get`): one read by id, with no
   * workspace read first.
   */
  readonly sessionStatus: (
    workspaceId: string,
    sessionId: string,
  ) => Effect.Effect<PlatformSession, SealantPlatformError>;
  /**
   * A `pty` or `pipe` session attached over one WebSocket for the scope's lifetime
   * (`Sessions.attach`): stdin, stdout, signals and the session's end on one held socket, reopened
   * from the next sequence after a cut so output arrives once, in order.
   */
  readonly attachSession: (
    workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) => Effect.Effect<AttachedSession, SessionAttachError | SealantPlatformError, Scope.Scope>;
  /**
   * A session's output as it is written (`Sessions.output`, sealant's journal-tailed SSE stream),
   * read only: from `fromSequence` (inclusive, journal numbering, as `attachSession` counts), then
   * live, ending at the session's end. A settled session's output is replayed from its record,
   * then ends. A cut is reopened from the next sequence; a refusal (its status kept) fails it.
   */
  readonly sessionOutputStream: (
    workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) => Stream.Stream<SessionOutputChunk, SealantPlatformError>;
  /** Sends input to a session in one request (`Sessions.write`): keystrokes, or stdin for a pipe. */
  readonly writeSession: (
    workspaceId: string,
    sessionId: string,
    data: Uint8Array | string,
  ) => Effect.Effect<void, SealantPlatformError>;
  /** Hangs the session up (`Sessions.close`): its process ends; its record stays. */
  readonly closeSession: (
    workspaceId: string,
    sessionId: string,
  ) => Effect.Effect<void, SealantPlatformError>;
  /**
   * One short command in one request (`Workspaces.execSync`): a probe, `git status`, a small read.
   * Its output stops at 64 KiB a stream (`truncated` says so); a command whose output a caller
   * needs whole runs through `exec`. A run that did not complete fails with `exec_failed`.
   */
  readonly execSync: (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) => Effect.Effect<WorkspaceExecSyncReading, SealantPlatformError>;
  /**
   * A deterministic command run (`Workspaces.exec`), recorded into a run record like any process,
   * answered with its whole output once the run settled. The exit code is a check datum, not an
   * error — the effect fails only when execution machinery broke (`exec_failed`).
   */
  readonly exec: (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) => Effect.Effect<WorkspaceExecReading, SealantPlatformError>;
  /**
   * Point a standby workspace's working directory (or a bindable extra mount) at one
   * subdirectory of its root (Mend ADR-0001, sealantd ADR-0014). Waits for the workspace to be
   * ready first: the daemon applies the bind over its control connection.
   */
  readonly bindWorkspace: (
    workspaceId: string,
    options: WorkspaceBindOptions,
  ) => Effect.Effect<ReadonlyArray<WorkspaceBind>, SealantPlatformError>;
  /**
   * The committed diff between two shas, read from git in the workspace — the source of truth for
   * what a change contains.
   */
  readonly diffCommits: (
    workspaceId: string,
    base: string,
    head: string,
  ) => Effect.Effect<
    {
      readonly diff: string;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
    },
    SealantPlatformError
  >;
  /**
   * Inference on connected accounts: server-side via the official agent SDKs; the tool loop is
   * caller-executed via `sessionId`.
   */
  readonly inferenceRespond: (
    options: InferenceRespondOptions | InferenceContinueOptions,
  ) => Effect.Effect<InferenceResponse, SealantPlatformError>;
  /** The record's live event stream — typed entries, resumable for crash-resume. */
  readonly recordStream: (
    runId: string,
    options?: { readonly from?: bigint },
  ) => Stream.Stream<TimelineEntry, SealantPlatformError>;
  /** The full timeline as recorded so far — ends at the record's end, never waits for more. */
  readonly recordTimeline: (
    runId: string,
    options?: { readonly from?: bigint },
  ) => Stream.Stream<TimelineEntry, SealantPlatformError>;
  /** The terminal commands the run executed, reconstructed by the platform. */
  readonly recordCommands: (
    runId: string,
  ) => Effect.Effect<readonly RunCommand[], SealantPlatformError>;
  /**
   * A run's record read whole for an audit: the commands it ran, their transcript, and what the
   * record may have lost. One read of the record; any part that cannot be read fails it.
   */
  readonly recordAudit: (runId: string) => Effect.Effect<
    {
      readonly commands: ReadonlyArray<RunCommand>;
      readonly transcript: string;
      readonly loss: LossReport;
    },
    SealantPlatformError
  >;
  /** Byte-exact scrollback for one process's output stream (`GET /v1/runs/:id/scrollback`). */
  readonly recordScrollback: (
    runId: string,
    processId: string,
    stream: "pty" | "stdout" | "stderr",
  ) => Effect.Effect<Uint8Array, SealantPlatformError>;
  /** The before/after of what a run changed: file list, unified diff, and whether sealant read it. */
  readonly runChanges: (runId: string) => Effect.Effect<RunChangesReading, SealantPlatformError>;
  /** Cheap authenticated round-trip for the settings page. Never fails — the failure is the content. */
  readonly connectionCheck: () => Effect.Effect<SealantConnection>;
  /** Resolve one package against the selected workspace OS through Sealant's public API. */
  readonly resolveWorkspacePackage: (
    packageName: string,
    os: WorkspaceImageOs,
  ) => Effect.Effect<WorkspacePackageResolution, SealantPlatformError>;
}

/**
 * The platform for whichever principal is in context, as that principal and nothing more: the
 * `SealantPrincipal` reference (principal.ts), read at each call, so one layer serves every
 * request and every session fiber. It applies no rule about who may work in a workspace. Only
 * that rule's own layer (`SealantClientByWorkspaceCreator`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantClient extends Context.Service<
  PrincipalSealantClient,
  SealantClientShape
>()("@mend/sealant/PrincipalSealantClient") {}

/**
 * The platform as Mend's server reaches it: every call about a workspace is made as the person
 * who created it, for whoever may work in it (`SealantClientByWorkspaceCreator`, in
 * `@mend/sessions`). A consumer that yields this gets the rule; one that needs the bare
 * principal's client says so by yielding `PrincipalSealantClient`.
 */
export class SealantClient extends Context.Service<SealantClient, SealantClientShape>()(
  "@mend/sealant/SealantClient",
) {}

type SealantEnvShape = Context.Service.Shape<typeof SealantEnv>;

const publicConfigOf = (
  env: SealantEnvShape,
  ownerUserId?: string,
  requestPriority?: SealantRequestPriority | (() => SealantRequestPriority),
): SealantConfig => ({
  baseUrl: env.baseUrl,
  ...(requestPriority === undefined ? {} : { requestPriority }),
  // Asked, in the calling fiber, only when that fiber has no span to continue: a call outside
  // every Mend span, said once per caller so it can be named (SLNT-1404). It continues nothing.
  traceContext: strayCallContext,
  ...(ownerUserId === undefined ? {} : { ownerUserId }),
  ...Option.match(env.serviceKey, {
    onNone: () => ({}),
    onSome: (key) => ({ apiKey: Redacted.value(key) }),
  }),
});

/** The SDK's trace provider: says the stray call (`reportStrayCall`) and gives no trace. */
const strayCallContext = (): undefined => {
  reportStrayCall("sealant sdk call");
  return undefined;
};

/** The SDK's Effect services the adapter calls: one instance for the process, shared by every user. */
type SdkServices = SealantApiClient | Workspaces | Runs | Sessions;

type WireRun = Effect.Success<ReturnType<RunsShape["get"]>>;

const toPlatformRun = (wire: WireRun): PlatformRun => ({
  id: wire.runId,
  status: wire.status,
  exitCode: wire.exitCode ?? null,
  errorMessage: wire.errorMessage ?? null,
});

/** The decoded record's polling stays out of every trace: it lasts as long as the run. */
const recordOf = (
  facade: Effect.Effect<Sealant, SealantPlatformError, Scope.Scope>,
  runId: string,
  read: (
    record: Awaited<ReturnType<Sealant["runs"]["get"]>>["record"],
  ) => AsyncIterable<TimelineEntry>,
): Stream.Stream<TimelineEntry, SealantPlatformError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sealant = yield* facade;
      const run = yield* wrap(() => sealant.runs.get(runId));
      return Stream.fromAsyncIterable(read(run.record), toPlatformError);
    }),
  );

/** The `exec`'d command's process: of the processes its run started, the first that matches. */
const commandProcessIdOf = (
  entries: ReadonlyArray<{
    readonly processId?: string | undefined;
    readonly executionId?: string | undefined;
    readonly ref?: unknown;
  }>,
  runId: string,
  executable: string,
): string | undefined => {
  // A process stamped with another execution is never it (SLNT-956); untagged entries count only
  // when no entry carries this run's id.
  const own = entries.filter((entry) => entry.executionId === runId);
  const candidates =
    own.length > 0 ? own : entries.filter((entry) => entry.executionId === undefined);
  const match = candidates.find(
    (entry) =>
      typeof entry.ref === "object" &&
      entry.ref !== null &&
      Reflect.get(entry.ref, "executable") === executable,
  );
  return (match ?? candidates[0])?.processId;
};

const decodeBase64 = (base64: string): Uint8Array => {
  const bytes = Buffer.from(base64, "base64");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

/**
 * A facade acting as `ownerUserId`, at the fiber's priority (`facadeRequestPriority`), for one call:
 * closed with the scope it is made in. Only for what the SDK composes on its facade alone.
 */
const facadeFor = (
  env: SealantEnvShape,
  ownerUserId: string,
): Effect.Effect<Sealant, never, Scope.Scope> =>
  Effect.flatMap(facadeRequestPriority, (priority) =>
    Effect.acquireRelease(
      Effect.sync(() => new Sealant(publicConfigOf(env, ownerUserId, priority))),
      (client) => Effect.promise(() => client.close()),
    ),
  );

/**
 * The platform as the Sealant user `ownerOf` names when each call runs. Every call below runs on
 * the process's one SDK context (`sdk`) as that owner (`ActingOwner`); `facadeFor` serves the
 * verbs only the facade composes. Building one is a handful of closures: nothing is opened.
 */
const makeClient = (
  env: SealantEnvShape,
  sdk: Context.Context<SdkServices>,
  ownerOf: Effect.Effect<string, SealantPlatformError>,
  features: () => Effect.Effect<SealantFeatures, SealantPlatformError>,
): SealantClientShape => {
  /** An SDK effect run on the shared services as the owner, its failure in Mend's words. */
  const asOwner = <A, E, R>(
    run: (ownerUserId: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, SealantPlatformError, Exclude<R, SdkServices>> =>
    Effect.flatMap(ownerOf, (ownerUserId) =>
      run(ownerUserId).pipe(
        Effect.mapError(toPlatformError),
        Effect.provideService(ActingOwner, ownerUserId),
        Effect.provideContext(sdk),
      ),
    );

  /** A read of the workspace as the owner (`Workspaces.get`). */
  const details = (workspaceId: string) =>
    asOwner(() => Effect.flatMap(Workspaces, (workspaces) => workspaces.get(workspaceId)));

  /** A facade call as the owner: the facade is closed once `use` ends. */
  const onFacade = <A>(
    use: (sealant: Sealant) => Effect.Effect<A, SealantPlatformError, Scope.Scope>,
  ): Effect.Effect<A, SealantPlatformError> =>
    Effect.flatMap(ownerOf, (ownerUserId) =>
      Effect.scoped(Effect.flatMap(facadeFor(env, ownerUserId), use)),
    );

  /**
   * A process asked for as a Linux user is asked only of a control plane that reports the as-user
   * routes, as the SDK's facade asks (one answer kept five minutes), and nothing is sent otherwise.
   */
  const requireProcessUserRoutes = (user: string) =>
    features().pipe(
      Effect.map((answer) => answer.processUserRoutes),
      Effect.orElseSucceed(() => false),
      Effect.flatMap((supported) =>
        supported
          ? Effect.void
          : Effect.fail(
              platformFailure(
                "user-unsupported",
                `This control plane cannot start a process as the Linux user '${user}' (it does not report the feature, or could not be asked); nothing was sent.`,
              ),
            ),
      ),
    );

  const createWorkspace = Effect.fn("SealantClient.createWorkspace")((
    options: CreateOptions,
    launch?: WorkspaceCreateLaunch,
    watch?: (workspaceId: string) => Effect.Effect<void>,
  ) => {
    // `credentialsHome` (sealant 0.39): the launcher's logins written into their own home, owned
    // by the uid their user will have, instead of `$HOME` and the environment.
    const keyed: CreateOptions =
      launch === undefined
        ? options
        : {
            ...options,
            idempotencyKey: launch.idempotencyKey,
            ...(launch.launchId === undefined ? {} : { launchId: launch.launchId }),
            ...(launch.credentialsHome === undefined
              ? {}
              : { credentialsHome: launch.credentialsHome }),
            ...(launch.sshAsOwner === true ? { sshAsOwner: true } : {}),
          };
    // Only the facade turns `CreateOptions` into a create request, so the create and its wait run
    // on a facade made for them. `create({ wait: false })` then `ready()` on its handle, whose
    // readiness bound still stops an abandoned launch: split so `POST /v1/workspaces` carries the
    // launch trace into sealant's build and boot while both `ready()` and the `watch` progress
    // poller stay untraced (SLNT-1438).
    return onFacade((sealant) =>
      wrap(() => sealant.workspaces.create({ ...keyed, wait: false })).pipe(
        Effect.flatMap((workspace) => {
          const waitReady = wrap(() => workspace.ready()).pipe(untraced);
          const created: CreatedWorkspace = { id: workspace.id, name: workspace.name };
          if (watch === undefined) return Effect.as(waitReady, created);
          return Effect.gen(function* () {
            const watcher = yield* Effect.forkChild(
              watch(workspace.id).pipe(withSealantRequestPriority("normal"), untraced),
            );
            yield* waitReady.pipe(Effect.ensuring(Fiber.interrupt(watcher)));
            return created;
          });
        }),
      ),
    ).pipe(Effect.mapError(imageBuildFailure));
  });

  const findWorkspaceByKey = Effect.fn("SealantClient.findWorkspaceByKey")((key: string) =>
    asOwner((ownerUserId) => getWorkspaceCreateOp(key, ownerUserId)).pipe(
      Effect.map(workspaceByKeyOf),
    ),
  );

  const fenceWorkspaceCreate = (key: string) =>
    asOwner((ownerUserId) => cancelWorkspaceCreateOp(key, { ownerUserId })).pipe(
      Effect.map(workspaceCreateFenceOf),
    );

  const workspaceStatus = Effect.fn("SealantClient.workspaceStatus")((workspaceId: string) =>
    details(workspaceId).pipe(Effect.map((read): WorkspaceStatus => read.status)),
  );

  const restartWorkspace = Effect.fn("SealantClient.restartWorkspace")((workspaceId: string) =>
    asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        workspaces
          .restart(workspaceId)
          .pipe(Effect.andThen(workspaces.waitReady(workspaceId).pipe(untraced))),
      ),
    ).pipe(Effect.asVoid),
  );

  const workspaceProcessUser = (workspaceId: string) =>
    details(workspaceId).pipe(
      Effect.map((read): WorkspaceProcessUserCapability => read.processUser ?? "unknown"),
    );

  const sshAsRoot = (workspaceId: string) =>
    asOwner((ownerUserId) => clearWorkspaceSshUserOp(workspaceId, { ownerUserId })).pipe(
      Effect.asVoid,
    );

  // A person's credential homes and dotfiles are composed on the facade alone (the placement
  // receipts, the feature checks, the apply's wait for its files): one facade per call.
  const putCredentials = Effect.fn("SealantClient.putCredentials")(
    (workspaceId: string, options: WorkspaceCredentialsPutOptions) =>
      onFacade((sealant) =>
        wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.put(options)),
      ),
  );

  const releaseCredentials = (workspaceId: string, home: string) =>
    onFacade((sealant) =>
      wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.release(home)),
    );

  const listCredentials = (workspaceId: string) =>
    onFacade((sealant) =>
      wrap(async () => (await sealant.workspaces.get(workspaceId)).credentials.list()),
    );

  // The bootstrap ends with its run, which `waitRun` follows on the shared services: the facade
  // is closed once every file is applied.
  const applyDotfiles = Effect.fn("SealantClient.applyDotfiles")(
    (workspaceId: string, options: WorkspaceDotfilesApplyOptions) =>
      onFacade((sealant) =>
        wrap(async () => (await sealant.workspaces.get(workspaceId)).dotfiles.apply(options)),
      ).pipe(
        Effect.map(
          (applied): DotfilesApplyReading => ({
            runId: applied.runId,
            bootstrap:
              applied.bootstrap === null ? null : { processId: applied.bootstrap.processId },
          }),
        ),
      ),
  );

  const launchProgress = (workspaceId: string) =>
    details(workspaceId).pipe(
      Effect.map(
        (read): LaunchProgress => ({
          phase: workspacePhaseOf(read),
          runtimeReported: read.runtime !== undefined,
        }),
      ),
    );

  const readRun = Effect.fn("SealantClient.readRun")((runId: string) =>
    asOwner(() => Effect.flatMap(Runs, (runs) => runs.get(runId))).pipe(Effect.map(toPlatformRun)),
  );

  // 30 minutes unless the caller says, as the facade's `run.wait()`; an infinite timeout is none.
  const waitRun = Effect.fn("SealantClient.waitRun")((runId: string, options?: WaitRunOptions) => {
    const timeout = options?.timeout ?? Duration.minutes(30);
    return asOwner(() =>
      Effect.flatMap(Runs, (runs) =>
        runs.wait(runId, Duration.isFinite(timeout) ? { timeout } : {}),
      ),
    ).pipe(Effect.map(toPlatformRun));
  });

  // No idempotency on this path: the wire op carries no idempotency header — callers dedupe
  // upstream (Mend routes each comment exactly once).
  const startHarness = Effect.fn("SealantClient.startHarness")((
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => {
    const command = harness.buildRunCommand(prompt);
    return asOwner((ownerUserId) =>
      createRunOp({
        workspaceId,
        harnessId: harness.id,
        ownerUserId,
        mode: "one-shot",
        prompt,
        command: { executable: command.executable, args: [...command.args] },
        ...(options?.metadata === undefined ? {} : { metadata: { ...options.metadata } }),
      }),
    ).pipe(Effect.map(toPlatformRun));
  });

  const runHarness = Effect.fn("SealantClient.runHarness")(
    (workspaceId: string, harness: Harness, prompt: string, options?: RunOptions) =>
      startHarness(workspaceId, harness, prompt, options).pipe(
        Effect.flatMap((run) => waitRun(run.id)),
      ),
  );

  // A process asked for as a user starts as that user (sealant refuses where it cannot, before
  // anything starts), never as root in its place.
  const openSession = Effect.fn("SealantClient.openSession")(
    (workspaceId: string, argv: ReadonlyArray<string>, options?: PersonSessionOptions) =>
      withProcessUser(options, (sdkOptions) => {
        const request = {
          workspaceId,
          argv: [...argv],
          ...(sdkOptions?.cwd === undefined ? {} : { cwd: sdkOptions.cwd }),
          ...(sdkOptions?.env === undefined ? {} : { env: sdkOptions.env }),
          ...(sdkOptions?.cols === undefined ? {} : { cols: sdkOptions.cols }),
          ...(sdkOptions?.rows === undefined ? {} : { rows: sdkOptions.rows }),
          ...(sdkOptions?.term === undefined ? {} : { term: sdkOptions.term }),
          ...(sdkOptions?.mode === undefined ? {} : { mode: sdkOptions.mode }),
          ...(sdkOptions?.metadata === undefined ? {} : { metadata: { ...sdkOptions.metadata } }),
        };
        const user = sdkOptions?.user;
        const opened =
          user === undefined
            ? asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.open(request)))
            : requireProcessUserRoutes(user).pipe(
                Effect.andThen(
                  asOwner(() =>
                    Effect.flatMap(Sessions, (sessions) =>
                      sessions.openAsUser({ ...request, user }),
                    ),
                  ),
                ),
              );
        return opened.pipe(
          Effect.map(
            (wire): OpenedSession => ({
              id: wire.sessionId,
              workspaceId: wire.workspaceId,
              runId: wire.runId,
              mode: wire.mode ?? request.mode ?? "pty",
            }),
          ),
        );
      }).pipe(Effect.mapError(personProcessRefusal)),
  );

  // The forward's own socket outlives this call: its facade is closed once the forward ends.
  const forwardUdp = (workspaceId: string, port: number, host: "127.0.0.1" | "docker") =>
    Effect.gen(function* () {
      const ownerUserId = yield* ownerOf;
      const priority = yield* facadeRequestPriority;
      const sealant = new Sealant(publicConfigOf(env, ownerUserId, priority));
      const close = () => {
        sealant.close().catch(() => undefined);
      };
      return yield* wrap(async () => {
        const workspace = await sealant.workspaces.get(workspaceId);
        return workspace.forward(port, { host, protocol: "udp" });
      }).pipe(
        Effect.tap((forward) =>
          Effect.sync(() => {
            forward.closed.then(close, close);
          }),
        ),
        // Refused, died or abandoned by its caller: no forward holds the facade, so it closes.
        Effect.onError(() => Effect.sync(close)),
      );
    });

  // Forwards are composed on the facade alone: one facade and one read per dial, closed with the
  // caller's scope, after every forward opened on it.
  const forwardTarget = Effect.fn("SealantClient.forwardTarget")(function* (workspaceId: string) {
    const sealant = yield* facadeFor(env, yield* ownerOf);
    const workspace = yield* wrap(() => sealant.workspaces.get(workspaceId));
    return {
      workspaceId,
      open: (port, destination, options) =>
        openWorkspaceForward(workspace, port, destination, options, toPlatformError),
    } satisfies WorkspaceForwardTarget;
  });

  // The facade's stop waits for the runtime to go and reads what became of the drain.
  const stopWorkspace = Effect.fn("SealantClient.stopWorkspace")(
    (workspaceId: string, options?: WorkspaceStopOptions) =>
      onFacade((sealant) =>
        wrap(async () => stopWith(await sealant.workspaces.get(workspaceId), options)),
      ).pipe(Effect.map(workspaceStopAnswerOf)),
  );

  const captureFlush = (workspaceId: string, kind: CaptureFlushKind) =>
    asOwner((ownerUserId) => flushWorkspaceCaptureOp(workspaceId, { ownerUserId, kind })).pipe(
      Effect.flatMap(captureStatusOf),
    );

  const captureStatus = Effect.fn("SealantClient.captureStatus")((workspaceId: string) =>
    asOwner((ownerUserId) => getWorkspaceCaptureStatusOp(workspaceId, { ownerUserId })).pipe(
      Effect.flatMap(captureStatusOf),
    ),
  );

  const captureReplan = (
    workspaceId: string,
    options?: { readonly expectedOwnerMap: WorkspaceCaptureOwnerMap | null },
  ) => {
    const expected = options?.expectedOwnerMap;
    return asOwner((ownerUserId) =>
      replanWorkspaceCaptureOp(workspaceId, {
        ownerUserId,
        ...(expected === undefined
          ? {}
          : {
              expectedOwnerMap:
                expected === null
                  ? null
                  : {
                      gid: expected.gid,
                      worktreeUid: expected.worktreeUid,
                      people: expected.people.map(({ id, uid }) => ({ id, uid })),
                    },
            }),
      }),
    ).pipe(
      Effect.map(
        (result): WorkspaceCaptureReplanned => ({
          worktreeId: result.worktreeId,
          epoch: result.epoch,
          ...(result.headN === undefined ? {} : { headN: result.headN }),
          ...(result.headCaptureId === undefined ? {} : { headCaptureId: result.headCaptureId }),
          filesWritten: result.filesWritten,
          bytesWritten: result.bytesWritten,
          filesSkipped: result.filesSkipped,
          bytesSkipped: result.bytesSkipped,
          removed: result.removed,
          unchanged: result.unchanged,
          ...(result.controlScope === undefined ? {} : { controlScope: result.controlScope }),
        }),
      ),
    );
  };

  const applyNetworkPolicy = (workspaceId: string, options: ApplyNetworkPolicyOptions) =>
    asOwner((ownerUserId) =>
      applyWorkspaceNetworkPolicyOp(workspaceId, {
        ownerUserId,
        networkPolicy: options.networkPolicy,
        ...(options.brokeredSecrets === undefined
          ? {}
          : { brokeredSecrets: options.brokeredSecrets }),
        ...(options.brokeredSecretValues === undefined
          ? {}
          : { brokeredSecretValues: options.brokeredSecretValues }),
      }),
    ).pipe(
      Effect.map(
        (answered): NetworkPolicyApplied => ({
          policyHash: answered.policyHash,
          revocationWatermark: answered.revocationWatermark,
          enforcement: answered.enforcement,
          ...(answered.closed === undefined ? {} : { closed: answered.closed }),
        }),
      ),
    );

  const revokeAccess = (workspaceId: string, options: RevokeAccessOptions) => {
    const secretIds = options.secretIds ?? [];
    const hosts = options.hosts ?? [];
    if (secretIds.length === 0 && hosts.length === 0 && options.all !== true) {
      // The control plane's words for the same refusal, said before anything is sent.
      return Effect.fail(
        platformFailure(
          "invalid_revocation",
          "workspace.revokeAccess was rejected: revocation: name secretIds, hosts or all",
        ),
      );
    }
    return asOwner((ownerUserId) =>
      revokeWorkspaceAccessOp(workspaceId, {
        ownerUserId,
        ...(secretIds.length === 0 ? {} : { secretIds: [...secretIds] }),
        ...(hosts.length === 0 ? {} : { hosts: [...hosts] }),
        ...(options.all === true ? { all: true } : {}),
      }),
    ).pipe(
      Effect.map(
        (answered): AccessRevoked => ({
          revocationWatermark: answered.revocationWatermark,
          enforcement: answered.enforcement,
          ...(answered.closed === undefined ? {} : { closed: answered.closed }),
        }),
      ),
    );
  };

  const expireWorkspace = Effect.fn("SealantClient.expireWorkspace")(
    (workspaceId: string, ttlSeconds: number) =>
      asOwner((ownerUserId) => expireWorkspaceOp(workspaceId, { ownerUserId, ttlSeconds })).pipe(
        Effect.flatMap(({ expiresAt }) => {
          if (expiresAt === null) return Effect.succeed(null);
          return Effect.try({
            try: () => {
              const parsed = new Date(expiresAt);
              if (Number.isNaN(parsed.getTime())) {
                throw new Error(`Sealant returned an invalid workspace expiry: ${expiresAt}`);
              }
              return parsed;
            },
            catch: toPlatformError,
          });
        }),
      ),
  );

  const sessionOutput = Effect.fn("SealantClient.sessionOutput")(
    (sessionId: string, options: { readonly from: string; readonly limit: string }) =>
      asOwner((ownerUserId) => getSessionOutputOp(sessionId, { ownerUserId, ...options })),
  );

  // The workspace places the session for the caller rule (`byWorkspaceCreator`); sealant needs
  // only the session's id.
  const sessionStatus = Effect.fn("SealantClient.sessionStatus")(
    (_workspaceId: string, sessionId: string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.get(sessionId))),
  );

  const attachSession = (
    _workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) =>
    Effect.flatMap(ownerOf, (ownerUserId) =>
      Effect.flatMap(Sessions, (sessions) =>
        sessions.attach(sessionId, {
          ownerUserId,
          ...(options?.fromSequence === undefined ? {} : { fromSequence: options.fromSequence }),
        }),
      ).pipe(Effect.provideContext(sdk)),
    ).pipe(Effect.withSpan("SealantClient.attachSession"));

  const sessionOutputStream = (
    _workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ): Stream.Stream<SessionOutputChunk, SealantPlatformError> =>
    Stream.unwrap(
      Effect.map(ownerOf, (ownerUserId) =>
        Stream.unwrap(
          Effect.map(Sessions, (sessions) =>
            sessions.output(
              sessionId,
              options?.fromSequence === undefined ? {} : { fromSequence: options.fromSequence },
            ),
          ),
        ).pipe(
          Stream.mapError(
            (error) =>
              new SealantPlatformError({
                code: error._tag,
                status: error.status ?? null,
                message: error.message,
                cause: error,
              }),
          ),
          Stream.provideService(ActingOwner, ownerUserId),
          Stream.provideContext(sdk),
        ),
      ),
    );

  const writeSession = Effect.fn("SealantClient.writeSession")(
    (_workspaceId: string, sessionId: string, data: Uint8Array | string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.write(sessionId, data))),
  );

  const closeSession = Effect.fn("SealantClient.closeSession")(
    (_workspaceId: string, sessionId: string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.close(sessionId))).pipe(
        Effect.asVoid,
      ),
  );

  const execSync = Effect.fn("SealantClient.execSync")(function* (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) {
    const [executable, ...args] = argv;
    if (executable === undefined || executable === "") {
      return yield* platformFailure("invalid_argv", "execSync needs at least the executable.");
    }
    const commands = [
      { executable, args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) },
    ];
    const user = options?.user;
    const answered = yield* asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        user === undefined
          ? workspaces.execSync(workspaceId, { commands })
          : workspaces.execSyncAsUser(workspaceId, { commands, user: user.name }),
      ),
    ).pipe(Effect.mapError(personProcessRefusal));
    // As for `exec`: a run that did not complete means its exit code cannot be trusted.
    if (answered.run.status !== "completed") {
      return yield* platformFailure(
        "exec_failed",
        `Workspace exec run ${answered.run.runId} did not complete: ${answered.run.errorMessage ?? `it is ${answered.run.status}`}`,
      );
    }
    const [result] = answered.results;
    return {
      exitCode: result?.exitCode ?? null,
      stdout: result?.stdout ?? "",
      stderr: result?.stderr ?? "",
      truncated: result?.truncated ?? false,
      runId: answered.run.runId,
    } satisfies WorkspaceExecSyncReading;
  });

  /** One output stream of the exec'd process, whole, as text. */
  const scrollbackText = (runId: string, processId: string, stream: "stdout" | "stderr") =>
    asOwner((ownerUserId) => getRunScrollbackOp(runId, { ownerUserId, processId, stream })).pipe(
      Effect.map((response) => Buffer.from(response.contentBase64, "base64").toString("utf8")),
    );

  // One recorded run per command, settled by `Runs.wait` (woken by the run's events), then its
  // process's whole output read from the record. Untraced so setup commands never fill a launch
  // trace with their reads (SLNT-1438): every caller wraps its own work in a named Mend span.
  const exec = (workspaceId: string, argv: readonly string[], options?: PersonExecOptions) =>
    Effect.gen(function* () {
      const [executable, ...args] = argv;
      if (executable === undefined || executable === "") {
        return yield* platformFailure(
          "invalid_argv",
          "exec requires argv with at least the executable.",
        );
      }
      const commands = [
        { executable, args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) },
      ];
      const user = options?.user;
      if (user !== undefined) yield* requireProcessUserRoutes(user.name);
      const registered = yield* asOwner(() =>
        Effect.flatMap(Workspaces, (workspaces) =>
          user === undefined
            ? workspaces.exec(workspaceId, { commands })
            : workspaces.execAsUser(workspaceId, { commands, user: user.name }),
        ),
      );
      const runId = registered.runId;
      const settled = yield* waitRun(runId);
      // "completed" means every command executed and was recorded — anything else means the
      // machinery broke and the exit code cannot be trusted, which IS the error case.
      if (settled.status !== "completed") {
        return yield* platformFailure(
          "exec_failed",
          `Workspace exec run ${runId} did not complete: ${settled.errorMessage ?? `it is ${settled.status}`}`,
        );
      }
      const started = yield* asOwner((ownerUserId) =>
        getRunTimelineOp(runId, { ownerUserId, kinds: "processStarted" }),
      );
      const processId = commandProcessIdOf(started, runId, executable);
      // The two reads are independent: one round trip of waiting, not two.
      const [stdout, stderr] = yield* Effect.all(
        processId === undefined
          ? [Effect.succeed(""), Effect.succeed("")]
          : [
              scrollbackText(runId, processId, "stdout"),
              scrollbackText(runId, processId, "stderr"),
            ],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: settled.exitCode ?? -1,
        stdout,
        stderr,
        runId,
      } satisfies WorkspaceExecReading;
    }).pipe(untraced, Effect.mapError(personProcessRefusal));

  const bindWorkspace = (workspaceId: string, options: WorkspaceBindOptions) =>
    asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.waitReady(workspaceId).pipe(
          untraced,
          Effect.andThen(
            workspaces.bind(workspaceId, {
              ...(options.mountPath === undefined ? {} : { mountPath: options.mountPath }),
              subpath: options.subpath,
            }),
          ),
        ),
      ),
    ).pipe(
      Effect.map(
        (result): ReadonlyArray<WorkspaceBind> =>
          result.binds.map((bind) => ({ mountPath: bind.mountPath, subpath: bind.subpath })),
      ),
    );

  const diffCommits = Effect.fnUntraced(function* (
    workspaceId: string,
    base: string,
    head: string,
  ) {
    const range = `${base}..${head}`;
    const unified = yield* exec(workspaceId, ["git", "diff", range]);
    // `--numstat` gives exact per-file counts (tab-separated: adds, dels, path), in one request;
    // a change too wide for its bound is read whole through the run's record instead.
    const numstatArgv = ["git", "diff", "--numstat", range];
    const short = yield* execSync(workspaceId, numstatArgv);
    const numstat = short.truncated ? yield* exec(workspaceId, numstatArgv) : short;
    const files = numstat.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => {
        const [adds, dels, ...rest] = line.split("\t");
        return {
          path: rest.join("\t"),
          additions: Number(adds) || 0,
          deletions: Number(dels) || 0,
        };
      })
      .filter((file) => file.path !== "");
    return { diff: unified.stdout, files };
  });

  const inferenceRespond = (options: InferenceRespondOptions | InferenceContinueOptions) =>
    asOwner((ownerUserId) =>
      "sessionId" in options
        ? inferenceRespondOp({
            ownerUserId,
            sessionId: options.sessionId,
            toolResults: options.toolResults,
          })
        : inferenceRespondOp({
            ownerUserId,
            prompt: options.prompt,
            system: options.system,
            model: options.model,
            maxTurns: options.maxTurns,
            tools: options.tools?.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
            responseFormat: options.responseFormat,
            credentials: {
              profileId: options.credentials.profile,
              claude: accountReference(options.credentials.claude),
              codex: accountReference(options.credentials.codex),
            },
          }),
    ).pipe(Effect.map(toInferenceResponse));

  // The record as the SDK decodes it (typed entries) is composed on its facade alone: one facade
  // per stream, open as long as the stream is.
  const facadeOfOwner = Effect.flatMap(ownerOf, (ownerUserId) => facadeFor(env, ownerUserId));

  const recordStream = (runId: string, options?: { readonly from?: bigint }) =>
    recordOf(facadeOfOwner, runId, (record) =>
      record.stream(options?.from === undefined ? {} : { from: options.from }),
    );

  const recordTimeline = (runId: string, options?: { readonly from?: bigint }) =>
    recordOf(facadeOfOwner, runId, (record) =>
      record.timeline(options?.from === undefined ? {} : { from: options.from }),
    );

  const recordCommands = Effect.fn("SealantClient.recordCommands")((runId: string) =>
    onFacade((sealant) => wrap(async () => (await sealant.runs.get(runId)).record.commands())),
  );

  const recordAudit = Effect.fn("SealantClient.recordAudit")((runId: string) =>
    onFacade((sealant) =>
      wrap(async () => {
        const { record } = await sealant.runs.get(runId);
        const [commands, transcript, loss] = await Promise.all([
          record.commands(),
          record.transcript(),
          record.loss(),
        ]);
        return { commands, transcript, loss };
      }),
    ),
  );

  // The wire takes "pty" (verified: 150KB+ served for a live PTY run) beside stdout and stderr.
  const recordScrollback = Effect.fn("SealantClient.recordScrollback")(
    (runId: string, processId: string, stream: "pty" | "stdout" | "stderr") =>
      asOwner((ownerUserId) => getRunScrollbackOp(runId, { ownerUserId, processId, stream })).pipe(
        Effect.map((response) => decodeBase64(response.contentBase64)),
      ),
  );

  const runChanges = Effect.fn("SealantClient.runChanges")((runId: string) =>
    asOwner(() => Effect.flatMap(Runs, (runs) => runs.changes(runId))).pipe(
      Effect.map(runChangesOf),
    ),
  );

  // Never fails: a missing principal or identity is reported as the observation.
  const connectionCheck = Effect.fn("SealantClient.connectionCheck")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = new Date(now);
    return yield* ownerOf.pipe(
      Effect.flatMap((ownerUserId) =>
        listWorkspacesOp({ ownerUserId, limit: "1" }).pipe(
          Effect.provideContext(sdk),
          Effect.map(
            () =>
              new SealantConnection({
                status: "connected",
                baseUrl: env.baseUrl,
                detail: null,
                checkedAt,
              }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              new SealantConnection({
                status: connectionStatusOf(error),
                baseUrl: env.baseUrl,
                detail: toPlatformError(error).message,
                checkedAt,
              }),
            ),
          ),
        ),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          new SealantConnection({
            status: connectionStatusOf(error.cause ?? error),
            baseUrl: "",
            detail: error.message,
            checkedAt,
          }),
        ),
      ),
    );
  });

  const resolveWorkspacePackage = (packageName: string, os: WorkspaceImageOs) =>
    asOwner(() =>
      Effect.gen(function* () {
        const client = yield* SealantApiClient;
        const resolution = yield* client.packages.resolvePackage({
          query: { query: packageName, targetOs: os },
        });
        const osSupport = resolution.osSupport[os];
        return {
          requested: resolution.requested,
          normalized: resolution.normalized,
          status: resolution.status,
          canonicalId: resolution.canonicalId ?? null,
          supported: osSupport.supported,
          packageName: osSupport.packageName ?? null,
          alternatives: resolution.alternatives.map((alternative) => alternative.projectName),
        } satisfies WorkspacePackageResolution;
      }),
    );

  /** One read of the workspace, as one of Mend's readings of it. */
  const reading =
    <A>(read: (details: PlatformWorkspaceDetails) => A) =>
    (workspaceId: string) =>
      details(workspaceId).pipe(Effect.map(read));

  return {
    createWorkspace,
    findWorkspaceByKey,
    fenceWorkspaceCreate,
    workspaceStatus,
    restartWorkspace,
    workspaceProcessUser,
    sshAsRoot,
    putCredentials,
    releaseCredentials,
    listCredentials,
    applyDotfiles,
    launchProgress,
    readRun,
    runHarness,
    startHarness,
    waitRun,
    openSession,
    forwardUdp,
    forwardTarget,
    stopWorkspace,
    runtimeResourceId: (workspaceId, launchId) =>
      details(workspaceId).pipe(Effect.map((read) => runtimeResourceIdOf(read, launchId))),
    launchedRuntime: reading(launchedRuntimeOf),
    executorScope: reading(executorScopeOf),
    captureDrain: reading(captureDrainOf),
    captureFlush,
    captureStatus,
    captureReplan,
    runtimeDeadline: reading(runtimeDeadlineOf),
    bootedImage: reading(bootedImageOf),
    applyNetworkPolicy,
    revokeAccess,
    expireWorkspace,
    sessionOutput,
    sessionStatus,
    attachSession,
    sessionOutputStream,
    writeSession,
    closeSession,
    execSync,
    exec,
    bindWorkspace,
    diffCommits,
    inferenceRespond,
    recordStream,
    recordTimeline,
    recordCommands,
    recordAudit,
    recordScrollback,
    runChanges,
    connectionCheck,
    resolveWorkspacePackage,
  };
};

// ─── Per-user clients ────────────────────────────────────────────────────────

/** A Sealant user's credentials, as the settings page and `mend accounts` show them. */
export interface ConnectedAccountsApi {
  readonly list: () => Effect.Effect<ReadonlyArray<ConnectedAccount>, SealantPlatformError>;
  readonly connect: (
    input: ConnectAccountInput,
  ) => Effect.Effect<ConnectedAccount, SealantPlatformError>;
  readonly disconnect: (id: string) => Effect.Effect<ConnectedAccount, SealantPlatformError>;
}

/** One SSH public key the platform holds for a user; never carries the key material. */
export type PlatformSshKey = SshKey;

/** A user's SSH public keys on the platform — what the workspace SSH gateway resolves. */
export interface SshKeysApi {
  /** Idempotent per owner: re-offering the same key returns the existing row. */
  readonly ensure: (input: {
    readonly publicKey: string;
    readonly name?: string;
  }) => Effect.Effect<SshKey, SealantPlatformError>;
  readonly list: () => Effect.Effect<ReadonlyArray<SshKey>, SealantPlatformError>;
  /**
   * Archive one of the owner's keys; the gateway resolves keys per connection, so the next
   * connection offering it is refused. Null when the owner holds no active key with that id.
   */
  readonly remove: (sshKeyId: string) => Effect.Effect<SshKey | null, SealantPlatformError>;
}

/**
 * One client per Sealant user, built on first use and kept for the process
 * (docs/SEALANT-IDENTITY.md). Mend authenticates as a service principal; each
 * user's client is the same service key with that user's Sealant id as owner.
 * The Sealant user is provisioned on first use (`users.ensure`, idempotent on
 * the Mend account's email) and the mapping recorded in the identity store.
 */
export class SealantClients extends Context.Service<
  SealantClients,
  {
    /** The platform as a Mend user. Fails with code `UNKNOWN_USER` when the account is gone. */
    readonly forUser: (userId: string) => Effect.Effect<SealantClientShape, SealantPlatformError>;
    /** The platform for the principal in context. Fails with code `NO_PRINCIPAL` when unset. */
    readonly forPrincipal: () => Effect.Effect<SealantClientShape, SealantPlatformError>;
    /** The Sealant user id a Mend user acts as, provisioning it on first use. */
    readonly sealantUserId: (userId: string) => Effect.Effect<string, SealantPlatformError>;
    /** The user's Claude / Codex / GitHub accounts on the platform. */
    readonly connectedAccounts: (userId: string) => ConnectedAccountsApi;
    /** Workspace SSH gateway connect coordinates; null when the deployment exposes none. */
    readonly workspaceSshInfo: () => Effect.Effect<WorkspaceSshInfo | null, SealantPlatformError>;
    /** The user's SSH public keys — what the workspace SSH gateway resolves a connection to. */
    readonly sshKeys: (userId: string) => SshKeysApi;
    /**
     * The key sealant keeps an image's per-person capability under (`workspaces.imageKey`): computed
     * from the create's image-shaping parts alone, with no call. The SDK builds the whole create
     * request to compute it, so options it would refuse at create fail here too, with its words.
     */
    readonly imageKey: (options: CreateOptions) => Effect.Effect<string, SealantPlatformError>;
    /**
     * What `create(options)` would build for the Mend user, read before the create
     * (`workspaces.inspectImage`, docs/adr/0016 decision 1): one call, nothing created.
     */
    readonly inspectImage: (
      userId: string,
      options: CreateOptions,
    ) => Effect.Effect<WorkspaceImageInspection, SealantPlatformError>;
    /**
     * What the control plane can do that an older one cannot (`sealant.features()`, sealant
     * 0.39.0-next.706): its as-user routes, the dotfiles verb, partial puts, pi's and opencode's
     * logins and the capture owner map. Read once and kept five minutes by the SDK.
     */
    readonly controlPlaneFeatures: () => Effect.Effect<SealantFeatures, SealantPlatformError>;
    /**
     * The runtimes sealant launches workspaces on and what each supports (`workspaces.runtimes()`,
     * sealant 0.40.0-next.870), with the service key. Read it through `WorkspaceRuntimesReport`,
     * which keeps the answer for a minute.
     */
    readonly workspaceRuntimes: () => Effect.Effect<WorkspaceRuntimes, SealantPlatformError>;
    /**
     * Binds a Mend account's Sealant user to their person, once (`users.bindPerson`, sealant#348):
     * what sealant checks `sshAsOwner` against. `bound` when sealant holds exactly this binding,
     * `refused` when sealant holds another (409: a different binding, or this person id or uid is
     * another user's).
     */
    readonly bindPerson: (
      userId: string,
      person: PersonBindingInput,
    ) => Effect.Effect<"bound" | "refused", SealantPlatformError>;
    /**
     * The Boat accounts sealant keeps beside its default one (SLNT-790), with the service key: a key
     * goes in as `Redacted` and never comes out.
     */
    readonly createBoatAccount: BoatAccountsApi["create"];
    readonly listBoatAccounts: BoatAccountsApi["list"];
    readonly rotateBoatAccountKey: BoatAccountsApi["rotateKey"];
    readonly removeBoatAccount: BoatAccountsApi["remove"];
    readonly checkBoatAccount: BoatAccountsApi["check"];
    readonly proveBoatAccount: BoatAccountsApi["prove"];
    readonly boatInstallKey: BoatAccountsApi["installKey"];
    readonly checkBoatInstallKey: BoatAccountsApi["checkInstallKey"];
    readonly setBoatAccountOrganization: BoatAccountsApi["setOrganization"];
  }
>()("@mend/sealant/SealantClients") {}

/** A person as sealant binds a user to one: owner-map id (the account id), uid and home. */
export interface PersonBindingInput {
  readonly id: string;
  readonly uid: number;
  readonly home: string;
}

const toConnectedAccount = (wire: {
  readonly connectedAccountId: string;
  readonly provider: ConnectedAccount["provider"];
  readonly name: string;
  readonly kind: string;
  readonly status: ConnectedAccount["status"];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly connectedAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
  readonly isDefault?: boolean | undefined;
  readonly login?: LoginClass | undefined;
}) =>
  new ConnectedAccount({
    id: wire.connectedAccountId,
    provider: wire.provider,
    name: wire.name,
    kind: wire.kind,
    status: wire.status,
    metadata: wire.metadata,
    connectedAt: new Date(wire.connectedAt),
    updatedAt: new Date(wire.updatedAt),
    lastUsedAt: wire.lastUsedAt === null ? null : new Date(wire.lastUsedAt),
    isDefault: isChosenDefault(wire),
    ...(wire.login === undefined ? {} : { login: wire.login }),
  });

/** Whether sealant stores a Claude or Codex API key and places it in a person's home. */
export const takesApiKeyLogins = (features: SealantFeatures): boolean =>
  features.connectedAccountApiKeys && features.connectedAccountLoginClass;

const ENDPOINTS_UNSUPPORTED =
  "This Mend server's Sealant cannot send a key's requests to an endpoint yet, so nothing was sent. Connect the key without an endpoint, or ask the person who runs Mend to upgrade Sealant.";

const API_KEYS_UNSUPPORTED =
  "This Mend server's Sealant does not run sessions on an API key yet, so nothing was sent. Connect a subscription, or ask the person who runs Mend to upgrade Sealant.";

const platformFailure = (code: string, message: string) =>
  new SealantPlatformError({ code, status: null, message, cause: null });

const toSshKey = (wire: {
  readonly sshKeyId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}): SshKey => ({
  sshKeyId: wire.sshKeyId,
  ownerUserId: wire.ownerUserId,
  name: wire.name,
  algorithm: wire.algorithm,
  fingerprint: wire.fingerprint,
  createdAt: wire.createdAt,
});
export const SealantClientsLive: Layer.Layer<
  SealantClients,
  never,
  SealantEnv | SealantIdentityStore | SdkServices
> = Layer.effect(
  SealantClients,
  Effect.gen(function* () {
    const env = yield* SealantEnv;
    const identities = yield* SealantIdentityStore;
    // The SDK's Effect services, one instance for the process: every flat call below runs on it,
    // for whichever owner it names. Exactly these three: a context captured whole here would
    // carry the layer's own scope and span over the caller's, and a session attached in it
    // would live as long as the server instead of as long as its caller's scope.
    const sdk: Context.Context<SdkServices> = Context.make(
      SealantApiClient,
      yield* SealantApiClient,
    ).pipe(
      Context.add(Workspaces, yield* Workspaces),
      Context.add(Runs, yield* Runs),
      Context.add(Sessions, yield* Sessions),
    );

    // The one service-level facade: features, image keys, runtimes and Boat accounts, which the SDK
    // composes only on its facade. Bound to no owner on purpose, and asked at the operation's own
    // priority: nothing per person goes through it.
    const admin = yield* Effect.acquireRelease(
      Effect.sync(() => new Sealant(publicConfigOf(env))),
      (client) => Effect.promise(() => client.close()),
    );
    const adminContext = sdk;
    const readFeatures = () => wrap(() => admin.features());

    const sealantUserIdFor = Effect.fnUntraced(function* (userId: string) {
      const recorded = yield* identities.sealantUserId(userId);
      if (recorded !== null) return recorded;
      const user = yield* identities.user(userId);
      if (user === null) {
        return yield* platformFailure("UNKNOWN_USER", `Mend user ${userId} does not exist`);
      }
      const ensured = yield* ensureUserOp({ email: user.email, name: user.name }).pipe(
        Effect.provideContext(sdk),
        Effect.mapError(toPlatformError),
      );
      yield* identities.record(userId, ensured.userId);
      yield* Effect.logInfo("sealant identity: mapped user").pipe(
        Effect.annotateLogs({
          userId,
          sealantUserId: ensured.userId,
          created: ensured.created,
        }),
      );
      return ensured.userId;
    });

    /** The Sealant user the principal in context acts as, read when the call runs. */
    const principalOwner = Effect.gen(function* () {
      const principal = yield* SealantPrincipal;
      switch (principal.kind) {
        case "user":
          return yield* sealantUserIdFor(principal.userId);
        case "none":
          return yield* platformFailure(
            "NO_PRINCIPAL",
            "Sealant call made without a principal (docs/SEALANT-IDENTITY.md)",
          );
      }
    });

    // One client for every principal: each call reads whose it is when it runs.
    const current = makeClient(env, sdk, principalOwner, readFeatures);

    const forUser = Effect.fnUntraced(function* (userId: string) {
      const sealantUserId = yield* sealantUserIdFor(userId);
      return makeClient(env, sdk, Effect.succeed(sealantUserId), readFeatures);
    });

    const forPrincipal = Effect.fnUntraced(function* () {
      const principal = yield* SealantPrincipal;
      if (principal.kind === "none") {
        return yield* platformFailure(
          "NO_PRINCIPAL",
          "Sealant call made without a principal (docs/SEALANT-IDENTITY.md)",
        );
      }
      return current;
    });

    const connectedAccounts = (userId: string): ConnectedAccountsApi => {
      const listOf = (ownerUserId: string) =>
        listConnectedAccountsOp(ownerUserId).pipe(
          Effect.map((response) => response.items.map(toConnectedAccount)),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
      /**
       * sealant refuses a connect with no target once a person holds several, so one meant for the
       * chosen login names `default`, which sealant resolves to it. A sealant that knows login classes
       * picks the account of the secret's own class instead, so a key never replaces a
       * subscription: there the connect names no account.
       */
      const targetOf = Effect.fnUntraced(function* (
        ownerUserId: string,
        input: ConnectAccountInput,
        features: SealantFeatures,
      ) {
        if (input.name !== undefined && input.accountId !== undefined) {
          return yield* new SealantPlatformError({
            code: "connected-account-target-conflict",
            status: 400,
            message: "A connect names an account or gives its id, not both.",
            cause: null,
          });
        }
        if (input.name !== undefined) return { name: input.name };
        if (input.accountId !== undefined) {
          if (features.connectedAccountDefaults) return { accountId: input.accountId };
          const accounts = yield* listOf(ownerUserId);
          const account = accounts.find((candidate) => candidate.id === input.accountId);
          if (account === undefined) {
            return yield* new SealantPlatformError({
              code: "connected-account-not-found",
              status: 404,
              message: `No connected account ${input.accountId} of yours.`,
              cause: null,
            });
          }
          return { name: account.name };
        }
        if (!features.connectedAccountDefaults || features.connectedAccountLoginClass) return {};
        const choice = loginChoiceOf(yield* listOf(ownerUserId), input.provider);
        switch (choice._tag) {
          case "none":
            return {};
          case "chosen":
            return { name: "default" };
          case "unchosen": {
            const [only, ...others] = choice.accounts;
            if (others.length === 0) return { accountId: only.id, makeDefault: true };
            const summary = unchosenLoginSummary(input.provider, choice.accounts.length);
            return yield* new SealantPlatformError({
              code: "connected-account-ambiguous",
              status: 409,
              message: `${summary.wordsAndSessionUse} ${summary.remedy}`,
              cause: null,
            });
          }
        }
      });
      /** What a connect asks of sealant beyond its target, refused here when sealant cannot do it. */
      const classOf = Effect.fnUntraced(function* (
        input: ConnectAccountInput,
        features: SealantFeatures,
      ) {
        if (input.login === "api-key" && !takesApiKeyLogins(features)) {
          return yield* new SealantPlatformError({
            code: "connected-account-api-keys-unsupported",
            status: 400,
            message: API_KEYS_UNSUPPORTED,
            cause: null,
          });
        }
        if (input.endpoint !== undefined && !features.connectedAccountEndpoints) {
          return yield* new SealantPlatformError({
            code: "connected-account-endpoints-unsupported",
            status: 400,
            message: ENDPOINTS_UNSUPPORTED,
            cause: null,
          });
        }
        if (input.makeDefault === true && !features.connectedAccountDefaults) {
          return yield* new SealantPlatformError({
            code: "connected-account-defaults-unsupported",
            status: 400,
            message:
              "This Mend server's Sealant cannot choose a default login, so nothing was sent. Connect it without choosing it as your default.",
            cause: null,
          });
        }
        return {
          ...(input.login === undefined || !features.connectedAccountLoginClass
            ? {}
            : { login: input.login }),
          ...(input.makeDefault === undefined ? {} : { makeDefault: input.makeDefault }),
          ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
        };
      });
      const connect = Effect.fn("SealantClients.connect")(function* (input: ConnectAccountInput) {
        const ownerUserId = yield* sealantUserIdFor(userId);
        const features = yield* wrap(() => admin.features());
        const loginClass = yield* classOf(input, features);
        const target = yield* targetOf(ownerUserId, input, features);
        return yield* createConnectedAccountOp({
          ownerUserId,
          provider: input.provider,
          secret: input.secret,
          ...loginClass,
          ...target,
        }).pipe(
          Effect.map(toConnectedAccount),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
      });
      /**
       * Removing a person's chosen login leaves the provider with no default, and their sessions
       * refuse to start. When exactly one usable login of that provider is left, it becomes the
       * default, since no other choice is possible.
       */
      const chooseTheOneLeft = Effect.fnUntraced(function* (
        ownerUserId: string,
        removed: ConnectedAccount,
        before: ReadonlyArray<ConnectedAccount>,
      ) {
        if (!removed.isDefault) return;
        const [left, ...more] = before.filter(
          (account) =>
            account.provider === removed.provider &&
            account.id !== removed.id &&
            account.status === "active",
        );
        if (left === undefined || more.length > 0) return;
        const features = yield* wrap(() => admin.features());
        if (!features.connectedAccountDefaults) return;
        yield* setConnectedAccountDefaultOp(removed.provider, {
          ownerUserId,
          connectedAccountId: left.id,
        }).pipe(Effect.provideContext(adminContext), Effect.mapError(toPlatformError));
      });
      const disconnect = Effect.fnUntraced(function* (id: string) {
        const ownerUserId = yield* sealantUserIdFor(userId);
        const before = yield* listOf(ownerUserId);
        const archived = yield* archiveConnectedAccountOp(id, ownerUserId).pipe(
          Effect.map(toConnectedAccount),
          Effect.provideContext(adminContext),
          Effect.mapError(toPlatformError),
        );
        const removed = before.find((account) => account.id === id);
        if (removed !== undefined) {
          yield* chooseTheOneLeft(ownerUserId, removed, before).pipe(
            Effect.catchTag("SealantPlatformError", (error) =>
              Effect.logWarning("sealant: the login left was not chosen as the default").pipe(
                Effect.annotateLogs({ provider: removed.provider, code: error.code }),
              ),
            ),
          );
        }
        return archived;
      });
      return {
        list: () => sealantUserIdFor(userId).pipe(Effect.flatMap(listOf)),
        connect,
        disconnect,
      };
    };

    const workspaceSshInfo = Effect.fnUntraced(function* () {
      const state = yield* getSetupStateOp().pipe(
        Effect.provideContext(adminContext),
        Effect.mapError(toPlatformError),
      );
      return state.sshGateway === null
        ? null
        : {
            host: state.sshGateway.host,
            port: state.sshGateway.port,
            usernamePrefix: state.sshGateway.usernamePrefix,
          };
    });

    const sshKeys = (userId: string): SshKeysApi => {
      const withOwner = <A>(
        run: (ownerUserId: string) => Effect.Effect<A, unknown, SealantApiClient>,
      ): Effect.Effect<A, SealantPlatformError> =>
        sealantUserIdFor(userId).pipe(
          Effect.flatMap((ownerUserId) =>
            run(ownerUserId).pipe(
              Effect.provideContext(adminContext),
              Effect.mapError(toPlatformError),
            ),
          ),
        );
      return {
        ensure: (input) =>
          withOwner((ownerUserId) =>
            createSshKeyOp({
              ownerUserId,
              publicKey: input.publicKey,
              ...(input.name === undefined ? {} : { name: input.name }),
            }).pipe(Effect.map(toSshKey)),
          ),
        list: () =>
          withOwner((ownerUserId) =>
            listSshKeysOp(ownerUserId).pipe(Effect.map((response) => response.items.map(toSshKey))),
          ),
        // sealant archives only a row that is the owner's and still active; any other id is its 404.
        remove: (sshKeyId) =>
          withOwner((ownerUserId) =>
            archiveSshKeyOp(sshKeyId, ownerUserId).pipe(
              Effect.map(toSshKey),
              Effect.catchTag("SshKeyNotFoundError", () => Effect.succeed(null)),
            ),
          ),
      };
    };

    const imageKey = (options: CreateOptions) =>
      Effect.try({ try: () => admin.workspaces.imageKey(options), catch: toPlatformError });

    const inspectImage = Effect.fn("SealantClients.inspectImage")(function* (
      userId: string,
      options: CreateOptions,
    ) {
      // A facade as the user, for this one read: `inspectImage` plans the create exactly as that
      // user's create would, and only the facade turns `CreateOptions` into that plan.
      const ownerUserId = yield* sealantUserIdFor(userId);
      return yield* Effect.scoped(
        Effect.flatMap(facadeFor(env, ownerUserId), (facade) =>
          wrap(() => facade.workspaces.inspectImage(options)),
        ),
      );
    });

    const boatAccounts = makeBoatAccountsApi(admin, toPlatformError);

    const controlPlaneFeatures = readFeatures;

    const workspaceRuntimes = Effect.fnUntraced(function* () {
      return toWorkspaceRuntimes(yield* wrap(() => admin.workspaces.runtimes()));
    });

    const bindPerson = Effect.fnUntraced(function* (userId: string, person: PersonBindingInput) {
      const sealantUserId = yield* sealantUserIdFor(userId);
      return yield* bindUserPersonOp(sealantUserId, {
        id: person.id,
        uid: person.uid,
        home: person.home,
      }).pipe(
        Effect.provideContext(sdk),
        Effect.as("bound" as const),
        // sealant holds another binding: a different one for this user, or this person's for another.
        Effect.catchTag("UserPersonConflictError", () => Effect.succeed("refused" as const)),
        Effect.mapError(toPlatformError),
      );
    });

    return {
      forUser,
      forPrincipal,
      sealantUserId: sealantUserIdFor,
      connectedAccounts,
      workspaceSshInfo,
      sshKeys,
      imageKey,
      inspectImage,
      controlPlaneFeatures,
      workspaceRuntimes,
      bindPerson,
      createBoatAccount: boatAccounts.create,
      listBoatAccounts: boatAccounts.list,
      rotateBoatAccountKey: boatAccounts.rotateKey,
      removeBoatAccount: boatAccounts.remove,
      checkBoatAccount: boatAccounts.check,
      proveBoatAccount: boatAccounts.prove,
      boatInstallKey: boatAccounts.installKey,
      checkBoatInstallKey: boatAccounts.checkInstallKey,
      setBoatAccountOrganization: boatAccounts.setOrganization,
    };
  }),
);

// ─── The dispatching client ──────────────────────────────────────────────────

/**
 * `PrincipalSealantClient` for whichever principal is in context: `SealantClients.forPrincipal`'s
 * one client, which reads the principal at each call, so one layer serves every request and every
 * session fiber. A call made for nobody fails with `NO_PRINCIPAL` before anything is sent.
 */
export const SealantClientLive: Layer.Layer<PrincipalSealantClient, never, SealantClients> =
  Layer.effect(
    PrincipalSealantClient,
    Effect.gen(function* () {
      const clients = yield* SealantClients;
      const current = clients.forPrincipal();
      const via = <A, E = SealantPlatformError, R = never>(
        call: (client: SealantClientShape) => Effect.Effect<A, E | SealantPlatformError, R>,
      ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
      const viaStream = <A>(
        call: (client: SealantClientShape) => Stream.Stream<A, SealantPlatformError>,
      ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));

      return {
        createWorkspace: (options, launch, watch) =>
          via((c) => c.createWorkspace(options, launch, watch)),
        findWorkspaceByKey: (key) => via((c) => c.findWorkspaceByKey(key)),
        fenceWorkspaceCreate: (key) => via((c) => c.fenceWorkspaceCreate(key)),
        workspaceStatus: (workspaceId) => via((c) => c.workspaceStatus(workspaceId)),
        restartWorkspace: (workspaceId) => via((c) => c.restartWorkspace(workspaceId)),
        workspaceProcessUser: (workspaceId) => via((c) => c.workspaceProcessUser(workspaceId)),
        sshAsRoot: (workspaceId) => via((c) => c.sshAsRoot(workspaceId)),
        putCredentials: (workspaceId, options) =>
          via((c) => c.putCredentials(workspaceId, options)),
        releaseCredentials: (workspaceId, home) =>
          via((c) => c.releaseCredentials(workspaceId, home)),
        listCredentials: (workspaceId) => via((c) => c.listCredentials(workspaceId)),
        applyDotfiles: (workspaceId, options) => via((c) => c.applyDotfiles(workspaceId, options)),
        launchProgress: (workspaceId) => via((c) => c.launchProgress(workspaceId)),
        readRun: (runId) => via((c) => c.readRun(runId)),
        runHarness: (workspaceId, harness, prompt, options) =>
          via((c) => c.runHarness(workspaceId, harness, prompt, options)),
        startHarness: (workspaceId, harness, prompt, options) =>
          via((c) => c.startHarness(workspaceId, harness, prompt, options)),
        waitRun: (runId, options) => via((c) => c.waitRun(runId, options)),
        openSession: (workspaceId, argv, options) =>
          via((c) => c.openSession(workspaceId, argv, options)),
        forwardUdp: (workspaceId, port, host) => via((c) => c.forwardUdp(workspaceId, port, host)),
        forwardTarget: (workspaceId) => via((c) => c.forwardTarget(workspaceId)),
        stopWorkspace: (workspaceId, options) => via((c) => c.stopWorkspace(workspaceId, options)),
        runtimeResourceId: (workspaceId, launchId) =>
          via((c) => c.runtimeResourceId(workspaceId, launchId)),
        launchedRuntime: (workspaceId) => via((c) => c.launchedRuntime(workspaceId)),
        executorScope: (workspaceId) => via((c) => c.executorScope(workspaceId)),
        captureDrain: (workspaceId) => via((c) => c.captureDrain(workspaceId)),
        captureFlush: (workspaceId, kind) => via((c) => c.captureFlush(workspaceId, kind)),
        captureStatus: (workspaceId) => via((c) => c.captureStatus(workspaceId)),
        captureReplan: (workspaceId, options) => via((c) => c.captureReplan(workspaceId, options)),
        runtimeDeadline: (workspaceId) => via((c) => c.runtimeDeadline(workspaceId)),
        bootedImage: (workspaceId) => via((c) => c.bootedImage(workspaceId)),
        applyNetworkPolicy: (workspaceId, options) =>
          via((c) => c.applyNetworkPolicy(workspaceId, options)),
        revokeAccess: (workspaceId, options) => via((c) => c.revokeAccess(workspaceId, options)),
        expireWorkspace: (workspaceId, ttlSeconds) =>
          via((c) => c.expireWorkspace(workspaceId, ttlSeconds)),
        sessionOutput: (sessionId, options) => via((c) => c.sessionOutput(sessionId, options)),
        sessionStatus: (workspaceId, sessionId) =>
          via((c) => c.sessionStatus(workspaceId, sessionId)),
        attachSession: (workspaceId, sessionId, options) =>
          via((c) => c.attachSession(workspaceId, sessionId, options)),
        sessionOutputStream: (workspaceId, sessionId, options) =>
          viaStream((c) => c.sessionOutputStream(workspaceId, sessionId, options)),
        writeSession: (workspaceId, sessionId, data) =>
          via((c) => c.writeSession(workspaceId, sessionId, data)),
        closeSession: (workspaceId, sessionId) =>
          via((c) => c.closeSession(workspaceId, sessionId)),
        execSync: (workspaceId, argv, options) =>
          via((c) => c.execSync(workspaceId, argv, options)),
        exec: (workspaceId, argv, options) => via((c) => c.exec(workspaceId, argv, options)),
        bindWorkspace: (workspaceId, options) => via((c) => c.bindWorkspace(workspaceId, options)),
        diffCommits: (workspaceId, base, head) =>
          via((c) => c.diffCommits(workspaceId, base, head)),
        inferenceRespond: (options) => via((c) => c.inferenceRespond(options)),
        recordStream: (runId, options) => viaStream((c) => c.recordStream(runId, options)),
        recordTimeline: (runId, options) => viaStream((c) => c.recordTimeline(runId, options)),
        recordCommands: (runId) => via((c) => c.recordCommands(runId)),
        recordAudit: (runId) => via((c) => c.recordAudit(runId)),
        recordScrollback: (runId, processId, stream) =>
          via((c) => c.recordScrollback(runId, processId, stream)),
        runChanges: (runId) => via((c) => c.runChanges(runId)),
        // Never fails: a missing principal is reported as the observation.
        connectionCheck: () =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return yield* current.pipe(
              Effect.flatMap((c) => c.connectionCheck()),
              Effect.catch((error) =>
                Effect.succeed(
                  new SealantConnection({
                    status: connectionStatusOf(error.cause ?? error),
                    baseUrl: "",
                    detail: error.message,
                    checkedAt: new Date(now),
                  }),
                ),
              ),
            );
          }),
        resolveWorkspacePackage: (packageName, os) =>
          via((c) => c.resolveWorkspacePackage(packageName, os)),
      } satisfies SealantClientShape;
    }),
  );

/** sealant's report, as Mend's own type: the one place the SDK's shape is read. */
export const toWorkspaceRuntimes = (report: SdkWorkspaceRuntimes): WorkspaceRuntimes =>
  new WorkspaceRuntimes({
    default: report.default,
    runtimes: report.runtimes.map((support) => new RuntimeSupport(support)),
  });

/**
 * Both live layers over the process environment, for the application composition root: callers
 * yield either. The principal's client is given the same `SealantClientsLive` const, so both are
 * one instance.
 */
export const SealantLiveFromEnv: Layer.Layer<
  PrincipalSealantClient | SealantClients,
  Config.ConfigError,
  SealantIdentityStore
> = Layer.mergeAll(
  SealantClientsLive,
  SealantClientLive.pipe(Layer.provide(SealantClientsLive)),
).pipe(Layer.provide(SealantSdkLayer), Layer.provide(SealantEnv.layer));

/**
 * The facade's `true` means the chosen default, which sealant resolves the name `default` to; the
 * wire wants a name or nothing.
 */
const accountReference = (value: boolean | string | undefined) =>
  typeof value === "string" ? value : value === true ? "default" : undefined;

/** The wire's optional `usage` needs re-narrowing under exactOptionalPropertyTypes. */
const toInferenceResponse = (wire: {
  readonly sessionId: string;
  readonly turn: InferenceResponse["turn"];
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number } | undefined;
}): InferenceResponse => ({
  sessionId: wire.sessionId,
  turn: wire.turn,
  ...(wire.usage === undefined ? {} : { usage: wire.usage }),
});

/** The tag of a typed contract error, when the value carries one. */
const tagOf = (value: unknown): string | null => {
  if (typeof value === "object" && value !== null && "_tag" in value) {
    const tag: unknown = value["_tag"];
    return typeof tag === "string" ? tag : null;
  }
  return null;
};

/**
 * The stable code a typed contract error carries in its body (`runtime-env-references-unsupported`,
 * `workspace-docker-unsupported`), when there is one. The SDK's `SealantApiError.code` is the
 * error's TAG (`WorkspaceDockerServiceUnsupportedError`) and keeps the decoded contract error as its
 * `cause`; the body code is the capability probe the engine branches on, so it wins over the tag.
 */
const stableCodeOf = (value: unknown): string | null => {
  const record = value instanceof SealantError ? value.cause : value;
  if (typeof record === "object" && record !== null && "code" in record) {
    const code: unknown = record["code"];
    return typeof code === "string" && code !== "" ? code : null;
  }
  return null;
};

/**
 * The code `SealantPlatformError` carries: the body's stable code (`SealantApiError.reason`, or the
 * decoded contract error's own), else the SDK/tag code.
 */
export const platformErrorCode = (cause: unknown): string =>
  (cause instanceof SealantApiError && cause.reason !== undefined && cause.reason !== ""
    ? cause.reason
    : null) ??
  stableCodeOf(cause) ??
  (cause instanceof SealantError ? cause.code : (tagOf(cause) ?? "UNKNOWN"));

/**
 * A launch whose image build sealant gave up on (sealant#342), in words a person can act on, with the
 * SDK's own (which name the step it stopped on) after them. Any other failure as it is.
 */
export const imageBuildFailure = (error: SealantPlatformError): SealantPlatformError => {
  const lead =
    error.code === "workspace_image_build_stalled"
      ? "the workspace image build stopped making progress, so nothing was started"
      : error.code === "workspace_image_build_timeout"
        ? "the workspace image build ran past its time limit, so nothing was started"
        : null;
  return lead === null
    ? error
    : new SealantPlatformError({
        code: error.code,
        status: error.status,
        message: `${lead}: ${error.message}`,
        cause: error,
      });
};

const resolveHttpApiStatus = SchemaAST.resolveAt<unknown>("httpApiStatus");

/**
 * The HTTP status sealant answered a contract error with. The Effect SDK fails with the contract's
 * own errors, which carry their status on their class (`httpApiStatus`), not on the instance, so
 * without this a run sealant no longer knows read as no answer at all (`runIsGone`).
 */
const contractStatusOf = (cause: unknown): number | null => {
  const errorClass = Predicate.isObject(cause) ? cause.constructor : undefined;
  if (!Schema.isSchema(errorClass)) return null;
  const status = resolveHttpApiStatus(errorClass.ast);
  return typeof status === "number" ? status : null;
};

export const toPlatformError = (cause: unknown) => {
  const provider = cause instanceof SealantApiError ? cause.provider : undefined;
  return new SealantPlatformError({
    code: platformErrorCode(cause),
    status: cause instanceof SealantApiError ? (cause.status ?? null) : contractStatusOf(cause),
    message: cause instanceof Error ? cause.message : String(cause),
    ...(provider === undefined ? {} : { provider }),
    ...(cause instanceof SealantBoatError ? { boat: boatFailureOf(cause.boat) } : {}),
    cause,
  });
};

/**
 * Maps a typed contract failure onto what the settings page reports. A typed
 * error means the control plane answered; only a transport-level failure is
 * "unreachable".
 */
const connectionStatusOf = (error: unknown) => {
  switch (tagOf(error)) {
    case "WorkspaceUnauthorizedError":
    case "WorkspaceForbiddenError":
      return "unauthorized" as const;
    case "HttpClientError":
      return "unreachable" as const;
    default:
      return "mismatched" as const;
  }
};

const wrap = <A>(run: () => Promise<A>): Effect.Effect<A, SealantPlatformError> =>
  Effect.tryPromise({ try: run, catch: toPlatformError });
