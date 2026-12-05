import type {
  RunFileChange,
  RunStatus,
  WorkspaceCaptureStatus,
  WorkspacePhase,
  SessionMode,
} from "@sealant/sdk";
import { Sealant } from "@sealant/sdk";
import {
  Runs,
  type RunsShape,
  Sessions,
  type SessionsShape,
  Workspaces,
  type WorkspacesShape,
} from "@sealant/sdk/effect";
import { Duration, Effect, Scope } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import { type ForwardDestination, type OpenedForward } from "./forward.ts";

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

