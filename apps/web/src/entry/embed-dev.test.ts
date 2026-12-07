import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { refuseEmbedInDev } from "./embed-dev.ts";

/** The development server opens no embedded view (docs/adr/0031, finding 8). */
let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

const serve = async () => {
  server = createServer((request, response) =>
    refuseEmbedInDev(request, response, () => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end('<script type="module" src="/assets/app.js"></script>');
    }),
  );
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
};

describe("the dev server and the embed page", () => {
  it("refuses every embed load, framed or not, with no bundle and no framing", async () => {
    const origin = await serve();
    for (const dest of ["iframe", "document"]) {
      const answer = await fetch(`${origin}/embed/0b6f6a0e-6c2c-4c79-9a39-8f2d1f6f0e11`, {
        headers: { "sec-fetch-dest": dest },
      });
      const body = await answer.text();
      expect(answer.status).toBe(403);
      expect(answer.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(body).toContain("does not open views for other tools");
      expect(body).not.toContain("/assets/");
    }
  });

  it("serves every other page as it was", async () => {
    const origin = await serve();
    const answer = await fetch(`${origin}/sessions/s`);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("/assets/app.js");
  });
});
