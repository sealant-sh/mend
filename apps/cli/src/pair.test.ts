import { describe, expect, it } from "vitest";

import { runCli, startFakeMend } from "./pair-test-fixtures.ts";
import {
  chooseUrl,
  groupCode,
  gatewayReachable,
  minutesUntil,
  pairingLink,
  renderQr,
  t3GatewayLines,
  t3PairingLink,
} from "./pair.ts";

describe("pairing facts", () => {
  it("groups the code the way it is read aloud", () => {
    expect(groupCode("ABCDEFGH")).toBe("ABCD-EFGH");
    expect(groupCode("abcd-efgh")).toBe("ABCD-EFGH");
  });

  it("encodes the base URL into the deep link", () => {
    expect(pairingLink("http://100.64.1.2:3105", "ABCDEFGH")).toBe(
      "mend://pair?u=http%3A%2F%2F100.64.1.2%3A3105&c=ABCDEFGH",
    );
  });

  it("preserves configured order and accepts only exact configured overrides", () => {
    const urls = ["https://mend.example", "http://100.64.1.2:3105"];
    expect(chooseUrl(urls, null)).toBe("https://mend.example");
    expect(chooseUrl(urls.toReversed(), null)).toBe("http://100.64.1.2:3105");
    for (const url of urls) {
      expect(chooseUrl(urls, url)).toBe(url);
    }
    expect(chooseUrl(urls, "http://mend.local:3105")).toBeNull();
    expect(chooseUrl([], null)).toBeNull();
    expect(chooseUrl([], "https://mend.example")).toBeNull();
  });

  it("says where T3 Code pairs with the gateway, beside the code, and nothing while it is off", () => {
    expect(t3GatewayLines(null, "ABCDEFGH")).toEqual([]);
    expect(
      t3GatewayLines(
        { url: "http://mend-box.tailc79e49.ts.net:3120", published: "100.94.101.28:3120" },
        "ABCDEFGH",
      ),
    ).toEqual([
      "  t3 code http://mend-box.tailc79e49.ts.net:3120",
      "          in T3 Code, add a Remote link with this address and the code, or paste http://mend-box.tailc79e49.ts.net:3120/pair#token=ABCDEFGH",
    ]);
    expect(
      t3GatewayLines({ url: "http://127.0.0.1:3120", published: "127.0.0.1:3120" }, "ABCDEFGH")[0],
    ).toBe("  t3 code http://127.0.0.1:3120 · on the server's machine only");
    expect(t3GatewayLines({ url: null, published: "100.94.101.28:3120" }, "ABCDEFGH")).toEqual([
      "  t3 code the gateway is on at 100.94.101.28:3120; the server does not say its address (MEND_T3_GATEWAY_URL)",
    ]);
    expect(t3PairingLink("https://t3.mend.example/", "ABCDEFGH")).toBe(
      "https://t3.mend.example/pair#token=ABCDEFGH",
    );
  });

  it("reports whole minutes left, and nothing at all for an unreadable date", () => {
    const now = Date.parse("2026-08-22T10:00:00.000Z");
    expect(minutesUntil("2026-08-22T10:10:00.000Z", now)).toBe(10);
    expect(minutesUntil("2026-08-22T09:00:00.000Z", now)).toBe(0);
    expect(minutesUntil("not a date", now)).toBeNull();
  });
});

// Each test here spawns the CLI from source; on a loaded CI runner one start has taken 3 s, so
// vitest's 5 s default left little headroom.
describe("mend pair", { timeout: 30_000 }, () => {
  it.each([false, true])(
    "prints the configured URL and QR with override %s, without Origin",
    async (override) => {
      const requests: Array<{
        method: string | undefined;
        url: string | undefined;
        origin: string | undefined;
        authorization: string | undefined;
      }> = [];
      const fake = await startFakeMend((request, response) => {
        requests.push({
          method: request.method,
          url: request.url,
          origin: request.headers.origin,
          authorization: request.headers.authorization,
        });
        if (request.url === "/api/me/devices/pairings") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              code: "ABCDEFGH",
              expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
              urls: ["https://mend.example", fake.url],
            }),
          );
          return;
        }
        response.writeHead(404).end();
      });

      try {
        const args = override ? ["pair", "--url", fake.url] : ["pair"];
        const result = await runCli(fake.url, args, { token: "test-token" });
        expect(result.stderr).toBe("");
        expect(result.code).toBe(0);
        // The pairing, then the machine's report, which an older server answers 404 to.
        expect(requests).toEqual([
          {
            method: "POST",
            url: "/api/me/devices/pairings",
            origin: undefined,
            authorization: "Bearer test-token",
          },
          {
            method: "GET",
            url: "/api/machine",
            origin: undefined,
            authorization: "Bearer test-token",
          },
        ]);
        expect(result.stdout).not.toContain("t3 code");
        // The QR renders as block characters, on a pipe as well as in a terminal.
        expect(result.stdout).toContain("▄");
        expect(result.stdout).toContain("ABCD-EFGH");
        const selectedUrl = fake.url;
        expect(result.stdout).toContain(`url     ${selectedUrl}\n`);
        expect(result.stdout).toContain(await renderQr(pairingLink(selectedUrl, "ABCDEFGH")));
        expect(result.stdout).toContain("in 10 min");
        expect(result.stdout).toContain("enter the url and the code");
      } finally {
        await fake.close();
      }
    },
  );

  it("checks an alternate web origin against this install without passing credentials", async () => {
    const other = await startFakeMend((req, res) => {
      expect(req.headers.authorization).toBeUndefined();
      res.end(JSON.stringify({ instance: "different" }));
    });
    const fake = await startFakeMend((req, res) => {
      res.end(
        JSON.stringify(
          req.url === "/api/health"
            ? { instance: "here" }
            : { urls: [other.url], code: "ABCDEFGH" },
        ),
      );
    });
    try {
      const result = await runCli(fake.url, ["pair"], { token: "test-token" });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("same Mend server");
    } finally {
      await other.close();
      await fake.close();
    }
  });

  it("never tries the CLI's loopback for a remote server or follows a redirect", async () => {
    const paths: string[] = [];
    const fake = await startFakeMend((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(307, { location: "/api/redirect" }).end();
    });
    try {
      expect(await gatewayReachable("https://remote.example", fake.url)).toBe(false);
      expect(await gatewayReachable(fake.url, fake.url + "/path")).toBe(false);
      expect(paths).toEqual([]);
      expect(await gatewayReachable(fake.url, fake.url)).toBe(false);
      expect(paths).toEqual(["/.well-known/t3/environment"]);
    } finally {
      await fake.close();
    }
  });

  it("prints the address T3 Code's Remote link takes when the server's gateway is on", async () => {
    const fake = await startFakeMend((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      if (request.url === "/.well-known/t3/environment") {
        expect(request.headers.authorization).toBeUndefined();
        response.end(JSON.stringify({ environmentId: "gateway", orchestrationProtocolVersion: 2 }));
        return;
      }
      if (request.url === "/api/machine") {
        response.end(
          JSON.stringify({
            hostname: "mend-box",
            platform: "linux",
            tailnet: { status: "reachable", address: "100.94.101.28" },
            t3Gateway: {
              url: fake.url,
              published: "100.94.101.28:3120",
            },
          }),
        );
        return;
      }
      response.end(
        JSON.stringify({
          code: "ABCDEFGH",
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          urls: [fake.url],
        }),
      );
    });
    try {
      const result = await runCli(fake.url, ["pair"], { token: "test-token" });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`  t3 code ${fake.url} · on the server's machine only\n`);
      expect(result.stdout).toContain(`or paste ${fake.url}/pair#token=ABCDEFGH\n`);
    } finally {
      await fake.close();
    }
  });

  it("keeps the phone code and omits the T3 link when the descriptor is missing", async () => {
    const fake = await startFakeMend((request, response) => {
      response.end(
        JSON.stringify(
          request.url === "/api/machine"
            ? { t3Gateway: { url: fake.url } }
            : { code: "ABCDEFGH", urls: [fake.url] },
        ),
      );
    });
    try {
      const result = await runCli(fake.url, ["pair"], { token: "test-token" });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("ABCD-EFGH");
      expect(result.stdout).toContain("--t3-gateway-url");
      expect(result.stdout).not.toContain("/pair#token=");
    } finally {
      await fake.close();
    }
  });

  it.each([[], ["--url"]])("rejects missing server URLs or flag values: %j", async (...args) => {
    const fake = await startFakeMend((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          code: "ABCDEFGH",
          expiresAt: new Date().toISOString(),
          urls: [],
        }),
      );
    });
    try {
      const result = await runCli(fake.url, ["pair", ...args], { token: "test-token" });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        args.length === 0
          ? "no configured pairing URLs"
          : "--url needs a value · usage: mend pair [--url <base url>]",
      );
      expect(result.stdout).toBe("");
    } finally {
      await fake.close();
    }
  });

  it("fails the way every other authenticated command fails when nobody is signed in", async () => {
    const fake = await startFakeMend((_request, response) => {
      response.writeHead(401).end();
    });

    try {
      const result = await runCli(fake.url, ["pair"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`mend: not signed in to ${fake.url} — run: mend login\n`);
      expect(result.stdout).toBe("");
    } finally {
      await fake.close();
    }
  });
});
