import { describe, expect, it } from "vitest";

import {
  LAUNCH_LOG_MAX_DETAIL,
  launchLogBuildStep,
  launchLogFailed,
  launchLogInstalled,
  launchLogInstalling,
  launchLogOfPhase,
} from "./launch-log.ts";
import {
  LAUNCH_BOOTING,
  LAUNCH_BOOTING_MICROVM,
  LAUNCH_INSTALLING,
  LAUNCH_PREPARING_DISK,
  LAUNCH_QUEUED,
  LAUNCH_WAITING_SAVING,
  launchBuildingWords,
  launchPhaseOf,
  type LaunchPhase,
} from "./launch-phase.ts";

const phase = (words: string): LaunchPhase => {
  const read = launchPhaseOf(words);
  if (read === null) throw new Error(`not a phase: ${words}`);
  return read;
};

describe("the launch log's words", () => {
  it("names a build step with its instruction beside it", () => {
    expect(
      launchLogBuildStep({ step: 12, steps: 24, stepName: "RUN apt-get install -y curl" }),
    ).toEqual({
      kind: "build-step",
      words: "Step 12 of 24",
      detail: "RUN apt-get install -y curl",
    });
    expect(launchLogBuildStep({ step: 3 })).toEqual({
      kind: "build-step",
      words: "Step 3",
      detail: null,
    });
  });

  it("says each phase in sentence case and plain words", () => {
    expect(launchLogOfPhase(phase(LAUNCH_QUEUED)).words).toBe("Waiting for a free machine");
    expect(launchLogOfPhase(phase(launchBuildingWords({ step: 5, steps: 9 }))).words).toBe(
      "Step 5 of 9",
    );
    expect(launchLogOfPhase(phase(launchBuildingWords(null))).words).toBe(
      "Building the workspace image",
    );
    expect(launchLogOfPhase(phase(LAUNCH_PREPARING_DISK)).words).toBe("Preparing the microVM disk");
    expect(launchLogOfPhase(phase(LAUNCH_BOOTING_MICROVM)).words).toBe("Booting the microVM");
    expect(launchLogOfPhase(phase(LAUNCH_BOOTING)).words).toBe("Booting the workspace");
    expect(launchLogOfPhase(phase(LAUNCH_INSTALLING)).words).toBe("Installing dependencies");
    expect(launchLogOfPhase(phase(LAUNCH_WAITING_SAVING)).words).toBe(
      "The previous session in this worktree is saving",
    );
  });

  it("says how the install ended, and keeps a failure's own words beside Failed", () => {
    expect(launchLogInstalling("pnpm install").detail).toBe("pnpm install");
    expect(launchLogInstalled(0).words).toBe("Dependencies installed");
    expect(launchLogInstalled(1)).toEqual({
      kind: "install-failed",
      words: "Dependency install exited with code 1",
      detail: null,
    });
    expect(launchLogFailed("launch failed: Workspace reached failed")).toEqual({
      kind: "failed",
      words: "Failed",
      detail: "launch failed: Workspace reached failed",
    });
  });

  it("cuts a long detail rather than keeping all of it", () => {
    const detail = launchLogFailed("x".repeat(LAUNCH_LOG_MAX_DETAIL * 2)).detail ?? "";
    expect(detail).toHaveLength(LAUNCH_LOG_MAX_DETAIL);
    expect(detail.endsWith("…")).toBe(true);
  });
});
