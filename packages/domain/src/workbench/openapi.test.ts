import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import {
  atReference,
  describeOperation,
  indexOperations,
  mergeDocuments,
  type OpenApiDocument,
  referencesIn,
} from "./openapi.ts";

const refunds: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "Checkout", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  security: [{ key: [] }],
  paths: {
    "/v1/refunds": {
      post: {
        operationId: "createRefund",
        tags: ["Refunds"],
        "x-mend-source": "src/refunds.ts:42",
        "x-mend-feature": "f1",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Refund" } } },
        },
        responses: { 201: { $ref: "#/components/responses/Made" } },
      },
    },
  },
  components: {
    securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } },
    responses: { Made: { description: "Refund created" } },
    schemas: {
      Base: {
        type: "object",
        required: ["order_id"],
        properties: { order_id: { type: "string" } },
      },
      Refund: {
        allOf: [
          { $ref: "#/components/schemas/Base" },
          {
            properties: {
              reason: { type: ["string", "null"], enum: ["duplicate", "fraudulent", null] },
              items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
            },
          },
        ],
      },
      Item: {
        type: "object",
        properties: { sku: { type: "string" }, parts: { $ref: "#/components/schemas/Items" } },
      },
      Items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
    },
  },
};

const at = { path: "/v1/refunds", method: "post" };

describe("one operation of a spec", () => {
  it("lists the fields of a composed schema once, and stops where it holds itself", () => {
    const fields = describeOperation(refunds, "openapi", at)?.request?.fields;
    expect(fields?.map((field) => [field.name, field.type, field.required, field.depth])).toEqual([
      ["order_id", "string", true, 0],
      ["reason", "enum or null", false, 0],
      ["items", "array of object", false, 0],
      ["sku", "string", false, 1],
      ["parts", "array of object", false, 1],
    ]);
    expect(fields?.[1]?.values).toEqual(["duplicate", "fraudulent"]);
  });

  it("ends on a schema made only of itself", () => {
    const looped: OpenApiDocument = {
      ...refunds,
      components: {
        schemas: {
          Refund: {
            allOf: Array.from({ length: 12 }, () => ({ $ref: "#/components/schemas/Refund" })),
          },
        },
        responses: { Made: { description: "" } },
      },
    };
    expect(describeOperation(looped, "openapi", at)?.request?.fields).toHaveLength(1);
  });

  it("copies a schema that holds every part it names", () => {
    const document: OpenApiDocument = JSON.parse(
      describeOperation(refunds, "openapi", at)?.schema ?? "",
    );
    for (const reference of referencesIn(document))
      expect(atReference(document, reference)).not.toBeNull();
    expect(atReference(document, "#/components/securitySchemes/key")).not.toBeNull();
  });

  it("keeps a spec's text out of the shell its curl is pasted into", () => {
    const hostile = "'; echo pwned; $(echo pwned) `echo pwned` #";
    const path = `/v1/${hostile}`;
    const document: OpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "x", version: "1" },
      servers: [{ url: `https://example.com/${hostile}` }],
      security: [{ key: [] }],
      paths: {
        [path]: {
          post: {
            parameters: [
              { name: hostile, in: "header", required: true, schema: { type: "string" } },
              { name: hostile, in: "query", required: true, example: hostile },
            ],
            requestBody: { content: { "application/json": { example: { note: hostile } } } },
            responses: { 200: { description: "" } },
          },
        },
      },
      components: { securitySchemes: { key: { type: "apiKey", in: "header", name: hostile } } },
    };
    const curl = describeOperation(document, "openapi", { path, method: "post" })?.curl ?? "";
    // The shell that runs it hands the text to curl as it stands: `curl` here only prints.
    const seen = execFileSync("sh", ["-c", `curl() { printf '%s\\n' "$@"; }\n${curl}`], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"], API_KEY: "k-1" },
    });
    expect(seen).toContain(`${hostile}: k-1`);
    expect(seen).toContain(`"note": ${JSON.stringify(hostile)}`);
    expect(seen.split("\n")).not.toContain("pwned");
  });
});

const ids = (document: OpenApiDocument) =>
  indexOperations({ id: "shop", kind: "openapi" }, document, () => null).map(({ id }) => id);

describe("a surface's operations", () => {
  it("gives each an id of its own, the same whatever else the spec holds", () => {
    const paths = {
      "/a": { get: { operationId: "list all" }, post: {} },
      "/b": { get: { operationId: "list-all" } },
    };
    expect(ids({ paths })).toEqual(["shop.list-all", "shop.post-a", "shop.list-all-2"]);
    expect(ids({ paths: { "/a": { post: {} } } })).toEqual(["shop.post-a"]);
  });

  it("names a procedure by its name and an HTTP operation by its path", () => {
    const document = {
      paths: { "/trpc/refunds.approve": { post: { operationId: "refunds.approve" } } },
    };
    const name = (kind: "trpc" | "routes") =>
      indexOperations({ id: "s", kind }, document, () => null)[0]?.name;
    expect(name("trpc")).toBe("refunds.approve");
    expect(name("routes")).toBe("/trpc/refunds.approve");
  });
});

describe("several surfaces as one document", () => {
  const admin: OpenApiDocument = {
    openapi: "3.1.0",
    info: { title: "Admin", version: "1" },
    servers: [{ url: "https://admin.example.com" }],
    security: [{ key: [] }],
    paths: {
      "/v1/refunds": {
        post: {
          operationId: "createRefund",
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/Refund" } } },
          },
          responses: { 200: { description: "Done" } },
        },
      },
    },
    components: {
      securitySchemes: { key: { type: "http", scheme: "bearer" } },
      schemas: {
        Refund: { type: "object", properties: { item: { $ref: "#/components/schemas/Item" } } },
        Item: { type: "object", properties: { id: { type: "integer" } } },
      },
    },
  };

  it("keeps two things with one name apart, and each pointing at its own parts", () => {
    const merged = mergeDocuments("Shop", "abc", [
      { id: "checkout", document: refunds },
      { id: "admin", document: admin },
    ]);
    for (const reference of referencesIn(merged))
      expect(atReference(merged, reference)).not.toBeNull();
    expect(merged["paths"]).toMatchObject({
      "/v1/refunds": {
        post: { operationId: "createRefund", security: [{ key: [] }] },
      },
      "/v1/refunds#admin": {
        post: {
          operationId: "admin.createRefund",
          servers: [{ url: "https://admin.example.com" }],
          security: [{ admin_key: [] }],
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/admin_Refund" } },
            },
          },
        },
      },
    });
    expect(atReference(merged, "#/components/schemas/admin_Refund/properties/item/$ref")).toBe(
      "#/components/schemas/admin_Item",
    );
    expect(atReference(merged, "#/components/schemas/Refund")).toEqual(
      atReference(refunds, "#/components/schemas/Refund"),
    );
  });
});
