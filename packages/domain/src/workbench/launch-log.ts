import { Schema } from "effect";

import { Timestamp } from "../timestamp.ts";
import type { LaunchPhase } from "./launch-phase.ts";

/**
 * A session's launch log: what Mend saw of this session's latest launch, one entry per change,
 * from its own reads of the session's own workspace through the SDK. Never a server log line and
 * never another workspace's. The session line says where the launch is now (`launchPhaseOf`);
 * the log keeps every step it passed, with its time, so a long quiet stretch reads as a step
 * with a start time rather than a hung line.
 */
export const LaunchLogKind = Schema.Literals([
  "started",
  "waiting",
  "queued",
  "creating",
  "building",
  "build-step",
  "finishing-image",
  "preparing-disk",
  "preparing",
  "booting",
  "booting-microvm",
  "repository-joined",
  "installing",
  "installed",
  "install-failed",
  "starting-agent",
  "failed",
]);
export type LaunchLogKind = typeof LaunchLogKind.Type;

/** One step of a launch, as a person reads it: sentence-case words, and the machine text beside them. */
export class LaunchLogEntry extends Schema.Class<LaunchLogEntry>("LaunchLogEntry")({
  /** Order within the launch, from 1. */
  seq: Schema.Int,
  at: Timestamp,
  kind: LaunchLogKind,
  words: Schema.String,
  /**
   * The machine text the step names, when it names one: a build step's instruction
   * (`RUN apt-get install -y …`), the install command, or a failure's own words.
   */
  detail: Schema.NullOr(Schema.String),
}) {}

/** An entry to append; its order and time are the log's to give. */
export interface NewLaunchLogEntry {
  readonly kind: LaunchLogKind;
  readonly words: string;
  readonly detail: string | null;
}

/** The most entries one launch keeps; later ones are dropped (a build of hundreds of steps). */
export const LAUNCH_LOG_MAX_ENTRIES = 300;
/** The longest detail kept; a longer one is cut with `…`. */
export const LAUNCH_LOG_MAX_DETAIL = 2000;

const entry = (kind: LaunchLogKind, words: string, detail: string | null = null) => {
  const trimmed = detail?.trim() ?? "";
  return {
    kind,
    words,
    detail:
      trimmed === ""
        ? null
        : trimmed.length > LAUNCH_LOG_MAX_DETAIL
          ? `${trimmed.slice(0, LAUNCH_LOG_MAX_DETAIL - 1)}…`
          : trimmed,
  } satisfies NewLaunchLogEntry;
};

const capitalized = (words: string): string =>
  words.length === 0 ? words : `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;

export const launchLogStarted = (): NewLaunchLogEntry => entry("started", "Launch started");
export const launchLogCreating = (): NewLaunchLogEntry =>
  entry("creating", "Creating the workspace");

/** A build step as the builder names it: `Step 12 of 24`, with its instruction beside it. */
export const launchLogBuildStep = (progress: {
  readonly step: number;
  readonly steps?: number | undefined;
  readonly stepName?: string | undefined;
}): NewLaunchLogEntry =>
  entry(
    "build-step",
    progress.steps === undefined
      ? `Step ${progress.step}`
      : `Step ${progress.step} of ${progress.steps}`,
    progress.stepName ?? null,
  );

/** A repository added to the project since the worktree was made, which has it from this launch on. */
export const launchLogRepositoryJoined = (name: string, from: string): NewLaunchLogEntry =>
  entry("repository-joined", `${name} joined this worktree`, `from ${from}`);

/**
 * The install Mend runs in the new workspace, with its command. `repository` names whose it is in a
 * worktree of several.
 */
export const launchLogInstalling = (
  command: string,
  repository: string | null = null,
): NewLaunchLogEntry =>
  entry("installing", `Installing dependencies${inRepository(repository)}`, command);

const inRepository = (repository: string | null) =>
  repository === null ? "" : ` in ${repository}`;

/** How the install ended: its exit code when it was not 0. */
export const launchLogInstalled = (
  exitCode: number | null,
  repository: string | null = null,
): NewLaunchLogEntry =>
  exitCode === 0 || exitCode === null
    ? entry("installed", `Dependencies installed${inRepository(repository)}`)
    : entry(
        "install-failed",
        `Dependency install${inRepository(repository)} exited with code ${exitCode}`,
      );

/** The install did not run to its end: the workspace did not answer the command. */
export const launchLogInstallUnfinished = (repository: string | null = null): NewLaunchLogEntry =>
  entry("install-failed", `Dependency install${inRepository(repository)} did not finish`);

/** The launch did not start; `words` are the ones the session line ended with. */
export const launchLogFailed = (words: string): NewLaunchLogEntry =>
  entry("failed", "Failed", words);

/**
 * The entry a launch phase on the session line makes in the log (`launchPhaseOf`). A build step
 * goes in through `launchLogBuildStep` instead, which carries the step's instruction.
 */
export const launchLogOfPhase = (phase: LaunchPhase): NewLaunchLogEntry => {
  switch (phase.kind) {
    case "waiting-previous":
      return entry("waiting", capitalized(phase.words.replace(/^waiting · /u, "")));
    case "queued":
      return entry("queued", "Waiting for a free machine");
    case "building": {
      if (phase.stage === "finishing-image") {
        return entry("finishing-image", "Finishing the workspace image");
      }
      if (phase.stage === "preparing-disk") {
        return entry("preparing-disk", "Preparing the microVM disk");
      }
      const step = /· step (\d+)(?:\/(\d+))?$/u.exec(phase.words);
      if (step === null) return entry("building", "Building the workspace image");
      return entry(
        "build-step",
        step[2] === undefined ? `Step ${step[1]}` : `Step ${step[1]} of ${step[2]}`,
      );
    }
    case "preparing":
      return entry("preparing", "Preparing the workspace");
    case "booting":
      switch (phase.stage) {
        case "workspace":
          return entry("booting", "Booting the workspace");
        case "microvm":
          return entry("booting-microvm", "Booting the microVM");
        case "installing":
          return entry("installing", "Installing dependencies");
        case "starting-agent":
          return entry("starting-agent", "Starting the agent");
      }
  }
};
