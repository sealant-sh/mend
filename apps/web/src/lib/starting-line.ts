import type { LaunchPhase } from "@mend/domain/workbench";

/** What a starting session says while it gets ready: the same words however it was started. */
export const STARTING_LINE = "Getting the session ready";

/**
 * The starting line for where the launch has got to (SLNT-1196). The usual short steps (the
 * workspace booting or being prepared, the agent being started) say nothing more; a wait a person
 * may notice says what it waits for, in plain words, so a quiet stretch after the image's last
 * build step reads as the disk being prepared rather than a build stuck on its last step.
 */
export const startingLine = (phase: LaunchPhase | null): string => {
  if (phase === null) return STARTING_LINE;
  switch (phase.kind) {
    case "preparing":
      return STARTING_LINE;
    case "booting":
      return phase.stage === "workspace" || phase.stage === "starting-agent"
        ? STARTING_LINE
        : `${STARTING_LINE} · ${phase.words}`;
    case "queued":
      return `${STARTING_LINE} · waiting for a free machine`;
    case "building":
      return phase.stage === "steps"
        ? `${STARTING_LINE} · ${phase.words.replace(/ · step (\d+)\/(\d+)$/, ", step $1 of $2").replace(/ · step (\d+)$/, ", step $1")}`
        : `${STARTING_LINE} · ${phase.words}`;
    case "waiting-previous":
      return `${STARTING_LINE} · ${phase.words.replace(/^waiting · /, "")}`;
  }
};
