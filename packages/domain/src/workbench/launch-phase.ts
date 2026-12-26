/**
 * What a launch says on the session line while it is under way and before its agent runs: it waits
 * for the worktree's previous executor to end, or the platform readies the workspace. Always the
 * last words of the summary, replaced as the launch moves on and taken off once the agent runs; a
 * failure's own words replace them. Every surface reads the phase back from those words
 * (`launchPhaseOf`), so the server and the clients share them here.
 */
export const LAUNCH_WAITING_PREFIX = "waiting · the previous session in this worktree";
export const LAUNCH_WAITING_SAVING = `${LAUNCH_WAITING_PREFIX} is saving`;
/**
 * What a lookup of a live lease holder's workspace observed when it did not find a live one: the
 * platform's answer to the lookup (`failed`, with its status), or the state it reported
 * (`not-live`). Absent: Mend could not name the holder's workspace to look up.
 */
export type HolderLookupObserved =
  | { readonly kind: "failed"; readonly status: number | null; readonly code: string }
  | { readonly kind: "not-live"; readonly state: string };

/**
 * The session line while a launch waits on the worktree's previous executor, by how it stands. A
 * holder whose lease is live but whose workspace the platform did not find says exactly that, never
 * "not answering": the heartbeat says it answers (alpha 2026-10-06, 9e486cfc).
 */
export const leaseWaitWords = (holder: {
  readonly kind: "ending" | "unreachable" | "lapsed";
  readonly lookup?: HolderLookupObserved | null;
}): string => {
  if (holder.kind === "ending") return LAUNCH_WAITING_SAVING;
  if (holder.kind === "lapsed") return `${LAUNCH_WAITING_PREFIX} has not confirmed its end`;
  const lookup = holder.lookup ?? null;
  if (lookup?.kind === "failed" && lookup.status === 404) {
    return `${LAUNCH_WAITING_PREFIX} renews its lease, but the platform did not find its workspace (404)`;
  }
  if (lookup?.kind === "not-live") {
    return `${LAUNCH_WAITING_PREFIX} renews its lease, but the platform reports its workspace ${lookup.state}`;
  }
  return `${LAUNCH_WAITING_PREFIX} is not answering`;
};
export const LAUNCH_BOOTING = "booting";
/**
 * A launch on `host-vm` whose microVM has started and not answered yet: sealant has recorded its
 * runtime instance (`runtimeReported`) while the launch is still not ready.
 */
export const LAUNCH_BOOTING_MICROVM = "booting the microVM";
/** The platform has the launch queued for a worker (sealant's launch phase `queued`, sealant#342). */
export const LAUNCH_QUEUED = "queued · waiting for a worker";
/** The platform builds the workspace image (sealant's launch phase `image-build`, sealant#342). */
export const LAUNCH_BUILDING_PREFIX = "building the workspace image";
/**
 * The image build as the builder reports it: `building the workspace image · step 3/12`, the step
 * alone when the total is not known, the words alone when no step is.
 */
export const launchBuildingWords = (
  progress: { readonly step?: number | undefined; readonly steps?: number | undefined } | null,
): string => {
  const step = progress?.step;
  if (step === undefined) return LAUNCH_BUILDING_PREFIX;
  const steps = progress?.steps;
  return steps === undefined
    ? `${LAUNCH_BUILDING_PREFIX} · step ${step}`
    : `${LAUNCH_BUILDING_PREFIX} · step ${step}/${steps}`;
};
/**
 * After the last build step, before the runtime starts: on `host-vm` sealant turns the built image
 * into the microVM's disk inside the same build job, so the phase stays `image-build` at step N/N
 * and the build writes nothing for minutes (2026-12 incident: about 3 minutes after step 24/24).
 * Mend infers it from that quiet (`launchQuietAfterLastStep`); sealant reports no phase of its own
 * for it yet.
 */
export const LAUNCH_PREPARING_DISK = "preparing the microVM disk";
/** The same quiet after the last build step, on a runtime that is not `host-vm` (or not known). */
export const LAUNCH_FINISHING_IMAGE = "finishing the workspace image";
/** Mend's own dependency install in the new workspace, before the agent starts. */
export const LAUNCH_INSTALLING = "installing dependencies";
/** The workspace is ready and set up: the agent's process is being started. */
export const LAUNCH_STARTING_AGENT = "starting the agent";
/**
 * No executor yet, a while into the create, on a platform that reports no launch phase (before
 * sealant 0.39.0-next.706): what was observed and what it usually means, never that an image is
 * being built.
 */
export const LAUNCH_PREPARING =
  "preparing the workspace · no runtime yet · after an update, building the image takes about 8 minutes";
/** What `LAUNCH_PREPARING` said before 2026-10-02, still in stored summaries. */
const LAUNCH_BUILDING_IMAGE_LEGACY =
  "building the workspace image (first launch after an update, ~8 min)";
const LAUNCH_PHASE_PREFIXES = [
  LAUNCH_WAITING_PREFIX,
  LAUNCH_BOOTING,
  LAUNCH_PREPARING_DISK,
  LAUNCH_FINISHING_IMAGE,
  LAUNCH_INSTALLING,
  LAUNCH_STARTING_AGENT,
  LAUNCH_QUEUED,
  LAUNCH_PREPARING,
  LAUNCH_BUILDING_IMAGE_LEGACY,
  LAUNCH_BUILDING_PREFIX,
];

/** The phase words at the end of a summary, and where they begin; null when it has none. */
const phaseWordsOf = (summary: string): { readonly at: number; readonly words: string } | null => {
  for (const prefix of LAUNCH_PHASE_PREFIXES) {
    if (summary.startsWith(prefix)) return { at: 0, words: summary };
    const at = summary.indexOf(` · ${prefix}`);
    if (at >= 0) return { at, words: summary.slice(at + 3) };
  }
  return null;
};

/** A summary without the launch phase words at its end; null when they were all it said. */
export const withoutLaunchPhase = (summary: string | null): string | null => {
  if (summary === null) return null;
  const phase = phaseWordsOf(summary);
  if (phase === null) return summary;
  return phase.at === 0 ? null : summary.slice(0, phase.at);
};

/**
 * The finer step of a `booting` launch: the workspace (or its microVM on `host-vm`) is starting,
 * Mend installs the project's dependencies in it, or the agent's process is being started. One
 * kind for all of them, so a surface that names only the kind still reads them as booting, as it
 * did before they had words of their own.
 */
export type LaunchBootStage = "workspace" | "microvm" | "installing" | "starting-agent";
/**
 * The finer step of a `building` launch: its build steps, or the quiet after the last one while
 * the image is finished (on `host-vm`, turned into the microVM's disk).
 */
export type LaunchBuildStage = "steps" | "finishing-image" | "preparing-disk";

export type LaunchPhase =
  /** The worktree's previous executor has not ended (saving, not answering, not confirmed). */
  | { readonly kind: "waiting-previous"; readonly words: string }
  | { readonly kind: "booting"; readonly words: string; readonly stage: LaunchBootStage }
  /** The platform has the launch queued for a worker. */
  | { readonly kind: "queued"; readonly words: string }
  /** The platform builds the workspace image, with its step when the builder reports one. */
  | { readonly kind: "building"; readonly words: string; readonly stage: LaunchBuildStage }
  /** No runtime yet, on a platform that reports no phase: it may be building the image. */
  | { readonly kind: "preparing"; readonly words: string };

/** The launch phase a starting session's summary names; null when it names none. */
export const launchPhaseOf = (summary: string | null): LaunchPhase | null => {
  if (summary === null) return null;
  const phase = phaseWordsOf(summary);
  if (phase === null) return null;
  const { words } = phase;
  if (words.startsWith(LAUNCH_WAITING_PREFIX)) return { kind: "waiting-previous", words };
  if (words.startsWith(LAUNCH_BOOTING_MICROVM)) return { kind: "booting", words, stage: "microvm" };
  if (words.startsWith(LAUNCH_BOOTING)) return { kind: "booting", words, stage: "workspace" };
  if (words.startsWith(LAUNCH_INSTALLING)) return { kind: "booting", words, stage: "installing" };
  if (words.startsWith(LAUNCH_STARTING_AGENT)) {
    return { kind: "booting", words, stage: "starting-agent" };
  }
  if (words.startsWith(LAUNCH_PREPARING_DISK)) {
    return { kind: "building", words, stage: "preparing-disk" };
  }
  if (words.startsWith(LAUNCH_FINISHING_IMAGE)) {
    return { kind: "building", words, stage: "finishing-image" };
  }
  if (words.startsWith(LAUNCH_QUEUED)) return { kind: "queued", words };
  if (words === LAUNCH_BUILDING_IMAGE_LEGACY) return { kind: "preparing", words };
  if (words.startsWith(LAUNCH_BUILDING_PREFIX)) return { kind: "building", words, stage: "steps" };
  return { kind: "preparing", words };
};
