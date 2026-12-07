import { describe, expect, it } from "vitest";

import { CONVERSATION_HARNESSES } from "../src/declaration.ts";

/**
 * Mend's own list, read from its source: npm, which installs this plugin for bb, cannot take the
 * workspace package as a dependency, so the plugin writes the list out and this test holds it to
 * Mend's.
 */
const mendHarnesses = async (): Promise<ReadonlyArray<string>> => {
  const domain: { readonly CONVERSATION_HARNESSES: ReadonlySet<string> } = await import(
    new URL("../../../packages/domain/src/workbench/harness-launch.ts", import.meta.url).href
  );
  return [...domain.CONVERSATION_HARNESSES];
};

describe("the harnesses the plugin offers", () => {
  it("are exactly the ones Mend starts as a conversation", async () => {
    expect([...CONVERSATION_HARNESSES].toSorted()).toEqual((await mendHarnesses()).toSorted());
  });
});
