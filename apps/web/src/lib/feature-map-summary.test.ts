import { ProjectId } from "@mend/domain";
import { describe, expect, it } from "vitest";

import { featureMapWords, summariesByProject } from "./feature-map-summary.ts";

const summary = (
  over: Partial<Parameters<typeof featureMapWords>[0] & object> = {},
): Parameters<typeof featureMapWords>[0] & object => ({
  projectId: ProjectId.make("p1"),
  projectName: "checkout-api",
  featureCount: 24,
  openBugs: 0,
  generating: false,
  changes: [],
  ...over,
});

describe("featureMapWords", () => {
  it("says what a project's map holds", () => {
    expect(featureMapWords(summary())).toBe("24 features");
    expect(featureMapWords(summary({ featureCount: 1 }))).toBe("1 feature");
    expect(featureMapWords(summary({ openBugs: 1 }))).toBe("24 features · 1 open bug");
    expect(featureMapWords(summary({ openBugs: 3 }))).toBe("24 features · 3 open bugs");
  });

  it("says Generating while a map is being made, with what it found so far", () => {
    expect(featureMapWords(summary({ generating: true, featureCount: 0 }))).toBe("Generating");
    expect(featureMapWords(summary({ generating: true, featureCount: 9 }))).toBe(
      "Generating · 9 features so far",
    );
  });

  it("says a project has no map yet when it has no summary", () => {
    expect(featureMapWords(undefined)).toBe("No feature map yet");
  });
});

describe("summariesByProject", () => {
  it("finds each project's summary, and none before the maps are read", () => {
    expect(summariesByProject([summary()]).get("p1")?.featureCount).toBe(24);
    expect(summariesByProject(undefined).size).toBe(0);
  });
});
