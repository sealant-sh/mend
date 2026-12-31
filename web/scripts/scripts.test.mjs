// @vitest-environment node
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { compare } from "./kit.mjs";
import { sinksIn } from "./sinks.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");

describe("the kit's check", () => {
  const upstream = (changed = {}) => ({ commit: "bb38dddb241c699b206493fb94ca2d33d8f893d8", files: { "a.tsx": sha("a"), "b.tsx": sha("b") }, changed });
  const read = (files) => (path) => (path in files ? Buffer.from(files[path]) : null);

  it("passes a copy that is as it was", () => {
    expect(compare(upstream(), read({ "a.tsx": "a", "b.tsx": "b" }))).toEqual({ differs: [], problems: [] });
  });

  it("lists a change with its reason, and fails one with none", () => {
    expect(compare(upstream({ "a.tsx": "because" }), read({ "a.tsx": "A", "b.tsx": "b" }))).toEqual({ differs: ["a.tsx"], problems: [] });
    const r = compare(upstream(), read({ "a.tsx": "A", "b.tsx": "b" }));
    expect(r.differs).toEqual(["a.tsx"]);
    expect(r.problems[0]).toContain("says no reason");
  });

  it("fails a reason for a file that is the same, a missing file, and a reason for no file", () => {
    expect(compare(upstream({ "a.tsx": "stale" }), read({ "a.tsx": "a", "b.tsx": "b" })).problems[0]).toContain("take the reason out");
    expect(compare(upstream(), read({ "a.tsx": "a" })).problems[0]).toContain("missing");
    expect(compare(upstream({ "c.tsx": "x" }), read({ "a.tsx": "a", "b.tsx": "b" })).problems[0]).toContain("not a copied file");
  });
});

describe("the sinks check", () => {
  it("finds each way of writing HTML or running a string", () => {
    for (const bad of ['<div dangerouslySetInnerHTML={{ __html: x }} />', "el.innerHTML = text", "el.outerHTML=text", 'el.insertAdjacentHTML("beforeend", t)', "new DOMParser()", "eval(code)", "new Function(code)", "frame.srcdoc = html", "document.write(x)"]) {
      expect(sinksIn(bad)).toHaveLength(1);
    }
  });

  it("passes text shown as text", () => {
    expect(sinksIn("<p>{message}</p>\nconst innerHTMLish = 1\nel.textContent = text")).toEqual([]);
  });
});

describe("the client written from the API's document", async () => {
  const { generate, tsType } = await import("./client.mjs");
  const doc = {
    openapi: "3.1.0",
    paths: {
      "/sessions/{id}": {
        get: {
          operationId: "GetSession",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Turn" } } } }, 404: { content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorBody" } } }, "x-mend-codes": ["not_found"] } },
        },
      },
    },
    components: {
      schemas: {
        Turn: { type: "object", properties: { id: { type: "string", description: "Its id." }, outcome: { type: ["string", "null"] }, n: { type: "integer", minimum: 0, default: 0 } }, required: ["id"] },
        ErrorBody: { type: "object", properties: { error: { type: "string" }, message: { type: "string" } }, required: ["error", "message"] },
      },
    },
    "x-mend-events": { "turn.queued": { $ref: "#/components/schemas/Turn" } },
  };

  it("types each field as required only when every server writes it", () => {
    expect(tsType(doc.components.schemas.Turn)).toBe("{\n  /** Its id. */\n  readonly id: string;\n  readonly outcome?: string | null;\n  readonly n?: number;\n}");
  });

  it("names the revision, each operation and each event, and leaves out what the check doesn't read", () => {
    const text = JSON.stringify(doc);
    const out = generate(text);
    expect(out).toContain(`export const API_REVISION = "${createHash("sha256").update(text).digest("hex")}";`);
    expect(out).toContain('"GetSession": {');
    expect(out).toContain('"turn.queued": "Turn"');
    expect(out).toContain("readonly GetSession: Turn;");
    expect(out).not.toContain('"minimum"');
    expect(out).not.toContain('"default"');
  });
});
