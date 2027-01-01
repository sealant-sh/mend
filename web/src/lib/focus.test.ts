import { describe, expect, it } from "vitest";

import { focusAfterGone, focusLost } from "./focus.ts";

const on = (tag: string): HTMLElement => {
  const e = document.createElement(tag);
  document.body.append(e);
  return e;
};

describe("focus after the control that opened a dialog is gone", () => {
  it("goes to the next item's button, which now has the gone one's place", () => {
    const heading = on("h2");
    const second = on("button");
    expect(focusAfterGone([second], 0, [heading])).toBe(second);
  });

  it("goes to the section's heading when the gone one was the last", () => {
    const heading = on("h2");
    const first = on("button");
    expect(focusAfterGone([first], 1, [heading])).toBe(heading);
  });

  it("goes to the tab's first sentence when the section left with its last item", () => {
    const heading = document.createElement("h2");
    const sentence = on("p");
    expect(focusAfterGone([], 0, [heading, sentence])).toBe(sentence);
    expect(focusAfterGone([], 0, [null, sentence])).toBe(sentence);
    expect(focusAfterGone([], 0, [null, null])).toBeNull();
  });

  it("says focus was lost only when it is on nothing, the body, or an element gone from the page", () => {
    const here = on("button");
    const gone = document.createElement("button");
    expect(focusLost(here, document.body)).toBe(false);
    expect(focusLost(gone, document.body)).toBe(true);
    expect(focusLost(document.body, document.body)).toBe(true);
    expect(focusLost(null, document.body)).toBe(true);
  });
});
