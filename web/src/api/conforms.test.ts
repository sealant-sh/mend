import { describe, expect, it } from "vitest";

import { conforms, type Schema } from "./conforms.ts";

const TURN: Schema = {
  type: "object",
  properties: {
    id: { type: "string" },
    ordinal: { type: "integer" },
    outcome: { type: ["string", "null"] },
    first_seq: { type: "integer" },
    items: { type: "array", items: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] } },
  },
  required: ["id", "ordinal"],
};
const DETAIL: Schema = { type: "object", properties: { turns: { type: "array", items: { $ref: "#/components/schemas/Turn" } } }, required: ["turns"] };
const resolve = (ref: string) => (ref === "#/components/schemas/Turn" ? TURN : undefined);

describe("an answer's shape", () => {
  it("passes what every server writes, with what an older one leaves out and a newer one adds", () => {
    expect(conforms({ id: "t", ordinal: 1 }, TURN, resolve)).toBeNull();
    expect(conforms({ id: "t", ordinal: 1, outcome: null, first_seq: 3, added_later: { x: 1 } }, TURN, resolve)).toBeNull();
    expect(conforms({ turns: [{ id: "a", ordinal: 1 }, { id: "b", ordinal: 2, outcome: "completed" }] }, DETAIL, resolve)).toBeNull();
  });

  it("says where a field every server writes is missing or of the wrong type", () => {
    expect(conforms({ ordinal: 1 }, TURN, resolve)).toBe("id: missing");
    expect(conforms({ id: "t", ordinal: 1.5 }, TURN, resolve)).toBe("ordinal: not integer");
    expect(conforms({ id: "t", ordinal: 1, outcome: 3 }, TURN, resolve)).toBe("outcome: not string or null");
    expect(conforms({ turns: [{ id: "a", ordinal: 1 }, { id: 2, ordinal: 2 }] }, DETAIL, resolve)).toBe("turns[1].id: not string");
    expect(conforms({ id: "t", ordinal: 1, items: [{}] }, TURN, resolve)).toBe("items[0].kind: missing");
    expect(conforms(null, TURN, resolve)).toBe("the body: not object");
    expect(conforms([], TURN, resolve)).toBe("the body: not object");
  });
});
