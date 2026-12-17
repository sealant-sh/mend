/**
 * Recorded proof artifacts (docs/adr/0021-setup-session-and-proof-artifacts.md): a selected
 * screenshot or short video of the user's web app on a session's screen, attached to its change
 * with the source that ran and when Mend observed it. A label says what was observed, never that
 * the change works.
 */

import { Schema } from "effect";

import {
  AgentTurnId,
  ChangeId,
  CheckpointId,
  ProjectId,
  ProofArtifactId,
  ScreenId,
  SessionId,
  Sha,
  WorktreeId,
} from "../ids.ts";
import { Timestamp } from "../timestamp.ts";
import { ScreenMoment, ScreenSpan } from "./screen.ts";

export const PROOF_SCREENSHOT_TOOL = "proof_screenshot";
export const PROOF_VIDEO_START_TOOL = "proof_video_start";
export const PROOF_VIDEO_STOP_TOOL = "proof_video_stop";
export const PROOF_RUN_LOG_TOOL = "proof_run_log";
export const PROOF_MISSING_TOOL = "proof_missing";

export const PROOF_LIMITS = {
  titleChars: 120,
  captionChars: 1_000,
  noteChars: 1_000,
  commandChars: 500,
  stepLabelChars: 240,
  stepOutputChars: 1_000,
  maxChapters: 20,
  maxRunLogSteps: 40,
  /** ADR 0021 D7: a video runs under about a minute; Mend ends it here. */
  videoMs: 60_000,
} as const;

export const ProofKind = Schema.Literals(["screenshot", "video", "run-log"]);
export type ProofKind = typeof ProofKind.Type;

export const ProofVideoChapter = Schema.Struct({
  atMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  label: Schema.String.check(Schema.isBetweenLength(1, PROOF_LIMITS.titleChars)),
  stepId: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, PROOF_LIMITS.titleChars)),
  ),
});
export type ProofVideoChapter = typeof ProofVideoChapter.Type;

export const ProofRunLogStep = Schema.Struct({
  label: Schema.String.check(Schema.isBetweenLength(1, PROOF_LIMITS.stepLabelChars)),
  status: Schema.Literals(["ok", "fail", "skip"]),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  output: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(PROOF_LIMITS.stepOutputChars))),
});
export type ProofRunLogStep = typeof ProofRunLogStep.Type;

export const ProofRunLog = Schema.Struct({
  command: Schema.String.check(Schema.isBetweenLength(1, PROOF_LIMITS.commandChars)),
  environment: Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROOF_LIMITS.titleChars))),
  exitCode: Schema.Int,
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  steps: Schema.Array(ProofRunLogStep).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PROOF_LIMITS.maxRunLogSteps),
  ),
});
export type ProofRunLog = typeof ProofRunLog.Type;

/**
 * The checkpoint Mend took when capture began. `Unknown` says why it is unavailable. A screen
 * entry's `ObservedAfter` link never stands in for a source.
 */
export const ProofSource = Schema.Union([
  Schema.TaggedStruct("Checkpoint", {
    checkpointId: CheckpointId,
    ordinal: Schema.Int,
    commit: Sha,
  }),
  Schema.TaggedStruct("Unknown", { reason: Schema.String }),
]);
export type ProofSource = typeof ProofSource.Type;

export const ProofMimeType = Schema.Literals(["image/png", "video/mp4"]);
export type ProofMimeType = typeof ProofMimeType.Type;

/** Media Mend holds in its blob store under `proofBlobKey`, for as long as the change exists. */
export const ProofMedia = Schema.Struct({
  blobKey: Schema.String,
  mimeType: ProofMimeType,
  bytes: Schema.Int,
  sha256: Schema.String,
});
export type ProofMedia = typeof ProofMedia.Type;

/** How a video ended. Anything but `Stopped` is said beside the video. */
export const ProofVideoEnding = Schema.Literals(["stopped", "time-limit", "interrupted"]);
export type ProofVideoEnding = typeof ProofVideoEnding.Type;

/**
 * What the artifact holds. `Recording` is a video still being captured; `NotCaptured` is an
 * artifact the agent could not capture, with the reason, such as a missing test account.
 */
export const ProofCapture = Schema.Union([
  Schema.TaggedStruct("Screenshot", { moment: ScreenMoment, media: ProofMedia }),
  Schema.TaggedStruct("Recording", { screenId: ScreenId, fromSeq: Schema.Int }),
  Schema.TaggedStruct("Video", {
    span: ScreenSpan,
    media: ProofMedia,
    durationMs: Schema.Int,
    ending: ProofVideoEnding,
    chapters: Schema.optionalKey(
      Schema.Array(ProofVideoChapter).check(Schema.isMaxLength(PROOF_LIMITS.maxChapters)),
    ),
  }),
  Schema.TaggedStruct("RunLog", ProofRunLog.fields),
  Schema.TaggedStruct("NotCaptured", { kind: ProofKind, reason: Schema.String }),
]);
export type ProofCapture = typeof ProofCapture.Type;

export class ProofArtifact extends Schema.Class<ProofArtifact>("ProofArtifact")({
  id: ProofArtifactId,
  changeId: ChangeId,
  worktreeId: WorktreeId,
  projectId: ProjectId,
  /** Null once the contributing session is removed; the artifact stays with the change. */
  sessionId: Schema.NullOr(SessionId),
  turnId: Schema.NullOr(AgentTurnId),
  /** The flow shown, such as "Completed task on board". */
  title: Schema.String,
  /** The agent's description of what is visible. */
  caption: Schema.String,
  source: ProofSource,
  capture: ProofCapture,
  /** The recipe or launch command and port the app ran with, as the agent reported it. */
  launch: Schema.NullOr(Schema.String),
  /** Known differences from the documented data, account or route. */
  differences: Schema.NullOr(Schema.String),
  observedFrom: Timestamp,
  observedTo: Schema.NullOr(Timestamp),
  createdAt: Timestamp,
}) {}

/** The `proof` agent item's data: enough for a client to label and fetch the media. */
export class ProofRef extends Schema.Class<ProofRef>("ProofRef")({
  artifactId: ProofArtifactId,
  sessionId: SessionId,
  kind: ProofKind,
  title: Schema.String,
  caption: Schema.String,
  label: Schema.String,
  /** `stored` media can be fetched; `recording` and `not-captured` have none yet or ever. */
  state: Schema.Literals(["stored", "recording", "not-captured"]),
  mimeType: Schema.NullOr(ProofMimeType),
}) {}

export const proofItemProviderId = (id: ProofArtifactId): string => `mend-proof:${id}`;

/** Every artifact of a change lives under one prefix, so deleting the change can list them. */
export const proofBlobPrefix = (changeId: ChangeId): string => `proof-artifacts/${changeId}/`;

export const proofBlobKey = (
  changeId: ChangeId,
  id: ProofArtifactId,
  mimeType: ProofMimeType,
): string => `${proofBlobPrefix(changeId)}${id}.${mimeType === "image/png" ? "png" : "mp4"}`;

export const proofKindOf = (capture: ProofCapture): ProofKind => {
  switch (capture._tag) {
    case "Screenshot":
      return "screenshot";
    case "Recording":
    case "Video":
      return "video";
    case "RunLog":
      return "run-log";
    case "NotCaptured":
      return capture.kind;
  }
};

const sourceLabel = (source: ProofSource): string => {
  switch (source._tag) {
    case "Checkpoint":
      return `checkpoint #${source.ordinal}`;
    case "Unknown":
      return "source unknown";
  }
};

const stateLabel = (capture: ProofCapture): string | null => {
  switch (capture._tag) {
    case "Screenshot":
      return null;
    case "Recording":
      return "recording";
    case "Video":
      return capture.ending === "stopped"
        ? null
        : capture.ending === "time-limit"
          ? "ended at the time limit"
          : "interrupted";
    case "RunLog": {
      const ok = capture.steps.filter((s) => s.status === "ok").length;
      return capture.exitCode === 0
        ? `${ok}/${capture.steps.length} passed`
        : `exit ${capture.exitCode}`;
    }
    case "NotCaptured":
      return `not captured · ${capture.reason}`;
  }
};

/**
 * The one line every client shows: `Completed task on board · checkpoint #2 · observed
 * 14:02 UTC`. `observedAt` formats the observation time for the reader's surface.
 */
export const proofLabel = (
  artifact: Pick<ProofArtifact, "title" | "source" | "capture" | "observedFrom">,
  observedAt: (at: Date) => string,
): string =>
  [
    artifact.title,
    sourceLabel(artifact.source),
    stateLabel(artifact.capture),
    `observed ${observedAt(artifact.observedFrom)}`,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
