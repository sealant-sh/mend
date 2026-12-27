import { execFileSync } from "node:child_process";

import { describeOperation, type OpenApiDocument } from "@mend/domain/openapi";
import { describe, expect, it } from "vitest";

// `@mend/domain` builds the command. The test is here because it runs a real shell, and that
// package's test results are cached.
describe("an operation's curl", () => {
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
