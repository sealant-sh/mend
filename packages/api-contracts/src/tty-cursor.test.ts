import { describe, expect, it } from "vitest";

import { makeTtyCursor, nextSequence } from "./tty-cursor.ts";

const seq = (sequence: string) => JSON.stringify({ t: "seq", sequence });

describe("a terminal's place in the session's output", () => {
  it("replays from 0 until a record was drawn under a cursor frame", () => {
    const cursor = makeTtyCursor();
    expect(cursor.attachPoint()).toEqual({ from: "0", resumes: false });
    expect(cursor.text(seq("41"))).toBe("cursor");
    cursor.drawn();
    expect(cursor.text(seq("42"))).toBe("cursor");
    cursor.drawn();
    expect(cursor.attachPoint()).toEqual({ from: "43", resumes: true });
  });

  it("starts over when a record arrives that no cursor frame named (a server without them)", () => {
    const cursor = makeTtyCursor();
    cursor.text(seq("7"));
    cursor.drawn();
    cursor.drawn();
    expect(cursor.attachPoint()).toEqual({ from: "0", resumes: false });
  });

  it("forgets a cursor frame whose record never came before the socket closed", () => {
    const cursor = makeTtyCursor();
    cursor.text(seq("3"));
    cursor.drawn();
    cursor.text(seq("4"));
    expect(cursor.attachPoint()).toEqual({ from: "4", resumes: true });
    // The next connection's first record came unnamed: the place is lost, not taken as 4.
    cursor.drawn();
    expect(cursor.attachPoint()).toEqual({ from: "0", resumes: false });
  });

  it("tells the end apart from every other text frame", () => {
    const cursor = makeTtyCursor();
    expect(cursor.text('{"t":"end"}')).toBe("end");
    expect(cursor.text('{"t":"seq","sequence":"-1"}')).toBe("other");
    expect(cursor.text("not json")).toBe("other");
  });

  it("counts past any number's digits", () => {
    expect(nextSequence("0")).toBe("1");
    expect(nextSequence("199")).toBe("200");
    expect(nextSequence("9007199254740993")).toBe("9007199254740994");
    expect(nextSequence("99999999999999999999")).toBe("100000000000000000000");
  });
});
