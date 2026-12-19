import { describe, expect, it } from "vitest";

import { parseShowFeatureMap } from "./ui-prefs.ts";

describe("parseShowFeatureMap", () => {
  it("keeps Feature map off unless explicitly enabled", () => {
    expect(parseShowFeatureMap(undefined)).toBe(false);
    expect(parseShowFeatureMap(null)).toBe(false);
    expect(parseShowFeatureMap(false)).toBe(false);
    expect(parseShowFeatureMap("true")).toBe(false);
    expect(parseShowFeatureMap(1)).toBe(false);
    expect(parseShowFeatureMap(true)).toBe(true);
  });
});
