import { isIPv4 } from "node:net";

import type { QRCodeToStringOptions } from "qrcode";

import { redactCredentials, takeFlagValue } from "./shared.ts";

/**
 * `mend pair` and `mend qr`: hand a phone (or any second device) a token for this
 * server without typing one.
 *
 * `mend pair` asks the server for a short-lived pairing code and prints it three
 * ways — a QR of the `mend://pair` deep link, the grouped code, and the base URL
 * the device should reach — so the device can scan it or be told it by hand. The
 * code is single use and expires; the token is minted when the device claims it.
 *
 * `mend qr` is the bare renderer the installer uses: no config, no server, no
 * login. Both print on a pipe as well as in a terminal.
 *
 * With the server's t3code gateway on, `mend pair` also prints the address T3 Code's Remote link
 * takes: the same code pairs T3 Code with the gateway (ADR 0012, "Access").
 */

/** POST /me/devices/pairings — the code, when it dies, and the URLs a phone could reach. */
export interface PairingDto {
  readonly code: string;
  readonly expiresAt: string;
  readonly urls: ReadonlyArray<string>;
}

/** `GET /machine`'s `t3Gateway`: present while the server's t3code gateway is on. */
export interface T3GatewayDto {
  readonly url: string | null;
  readonly published: string | null;
}

/** main.ts's one-shot API call: any failure prints `mend: …` and exits 1. */
export type ApiCall = <T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
) => Promise<T>;

const paint = (code: string) => (text: string) =>
  process.stdout.isTTY ? `[${code}m${text}[0m` : text;
const dim = paint("2");
const green = paint("32");
const say = (line: string) => process.stdout.write(`${redactCredentials(line)}\n`);
const fail = (message: string): never => {
  process.stderr.write(`mend: ${redactCredentials(message)}\n`);
  process.exit(1);
};

/**
 * The code as a human reads it aloud: 8 Crockford characters in two groups. The
 * server compares case-insensitively with dashes stripped, so the dash is purely
 * for the eye and either form can be typed back.
 */
export const groupCode = (code: string): string => {
  const bare = code.replace(/[^0-9a-z]/gi, "").toUpperCase();
  return bare.length <= 4 ? bare : `${bare.slice(0, 4)}-${bare.slice(4)}`;
};

/** The scanned string. The device reads the base URL and the code out of it, nothing else. */
export const pairingLink = (url: string, code: string): string =>
  `mend://pair?u=${encodeURIComponent(url)}&c=${code}`;

/** Keep the server's configured order; an override must match a configured URL exactly. */
export const chooseUrl = (urls: ReadonlyArray<string>, override: string | null): string | null =>
  override === null ? (urls[0] ?? null) : urls.includes(override) ? override : null;

/** The link T3 Code takes in one paste: the gateway's address, the code in the fragment. */
export const t3PairingLink = (url: string, code: string): string =>
  `${url.replace(/\/+$/, "")}/pair#token=${code}`;

const isLoopbackUrl = (url: string): boolean => {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
  } catch {
    return false;
  }
};

const originOf = (value: string): string | null => {
  const url = URL.parse(value);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    (value !== url.origin && value !== url.origin + "/")
  )
    return null;
  return url.origin;
};

// A pairing code lets its holder sign in. Never send it or the CLI's credentials to a probe.
const probe = async (origin: string, path: string): Promise<unknown> => {
  try {
    const response = await fetch(origin + path, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200 || !response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (text.length <= 65536) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(text + decoder.decode());
        text += decoder.decode(value, { stream: true });
      }
      return null;
    } finally {
      await reader.cancel();
    }
  } catch {
    return null;
  }
};

const instanceAt = async (origin: string) => {
  const data = await probe(origin, "/api/health");
  return typeof data === "object" &&
    data !== null &&
    "instance" in data &&
    typeof data.instance === "string" &&
    data.instance !== ""
    ? data.instance
    : null;
};

export const gatewayReachable = async (server: string, address: string): Promise<boolean> => {
  const origin = originOf(address);
  // A listener on the CLI machine cannot identify a gateway bound to another machine's loopback.
  if (!origin || (isLoopbackUrl(origin) && !isLoopbackUrl(server))) return false;
  const data = await probe(origin, "/.well-known/t3/environment");
  return (
    typeof data === "object" &&
    data !== null &&
    "environmentId" in data &&
    typeof data.environmentId === "string" &&
    data.environmentId.trim() !== "" &&
    "orchestrationProtocolVersion" in data &&
    data.orchestrationProtocolVersion === 2
  );
};

/**
 * What `mend pair` says about the t3code gateway: the address to enter in T3 Code's Remote link,
 * beside the code, and the one link that carries both. Nothing when the gateway is off, or the
 * server predates the report.
 */
export const t3GatewayLines = (
  gateway: T3GatewayDto | null,
  code: string,
): ReadonlyArray<string> => {
  if (gateway === null) return [];
  if (gateway.url === null)
    return [
      `  t3 code the gateway is on${gateway.published === null ? "" : ` at ${gateway.published}`}; the server does not say its address (MEND_T3_GATEWAY_URL)`,
    ];
  return [
    `  t3 code ${gateway.url}${isLoopbackUrl(gateway.url) ? " · on the server's machine only" : ""}`,
    `          in T3 Code, add a Remote link with this address and the code, or paste ${t3PairingLink(gateway.url, code)}`,
  ];
};

/** Whole minutes left, floored at 0; null when the server sent a date this CLI cannot read. */
export const minutesUntil = (expiresAt: string, now: number = Date.now()): number | null => {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.round((at - now) / 60_000));
};

/** The QR as block characters. Deliberately not gated on isTTY — a piped QR still scans. */
export const renderQr = async (text: string): Promise<string> => {
  const { toString: toQrString } = await import("qrcode");
  const options: QRCodeToStringOptions = { type: "terminal", small: true };
  return (await toQrString(text, options)).trimEnd();
};

/**
 * `mend pair [--url <base url>]`: mint a pairing code and show it. The device names
 * itself when it claims the code, so this side sends nothing but the request.
 */
export const pairCommand = async (
  args: ReadonlyArray<string>,
  api: ApiCall,
  server: string,
  t3Gateway: () => Promise<T3GatewayDto | null> = async () => null,
): Promise<void> => {
  const pairing = await api<PairingDto>("POST", "/me/devices/pairings");
  const override = takeFlagValue(args, "--url");
  if (args.includes("--url") && override === null) {
    return fail("--url requires an exact URL configured on the server");
  }
  const current = new URL(server).origin;
  const preferred = pairing.urls.find((address) => originOf(address) === current);
  const url = chooseUrl(pairing.urls, override ?? preferred ?? null);
  if (url === null) {
    return fail(
      override === null
        ? "the server returned no configured pairing URLs; configure APP_URL on the server"
        : "--url must exactly match one of the server's configured pairing URLs",
    );
  }
  const origin = originOf(url);
  if (origin === null) return fail("the server returned an invalid pairing address");
  if (origin !== current) {
    const [expected, actual] = await Promise.all([instanceAt(current), instanceAt(origin)]);
    if (!expected || expected !== actual)
      return fail(
        "could not reach the same Mend server at the pairing address from here. Check the server's --url and --origin settings.",
      );
  }
  const minutes = minutesUntil(pairing.expiresAt);
  say(await renderQr(pairingLink(url, pairing.code)));
  say(`${green("✓")} pairing code ${groupCode(pairing.code)}`);
  say(`  ${dim("url")}     ${url}`);
  say(
    `  ${dim("expires")} ${minutes === null ? pairing.expiresAt : `in ${minutes} min`} ${dim("· one device, once")}`,
  );
  const gateway = await t3Gateway();
  if (gateway?.url != null && !(await gatewayReachable(current, gateway.url))) {
    say(
      "  t3 code  Cannot reach the T3 Code gateway from here. Check its address and network. For an existing HTTPS proxy, run mend server setup --t3-gateway-url <origin> on the server.",
    );
  } else {
    for (const line of t3GatewayLines(gateway, pairing.code)) say(line);
  }
  say("");
  say(dim("  scan it in the Mend app, or enter the url and the code there by hand"));
  say(dim("  the app is apps/mobile — build it yourself; it is not published yet"));
};

/** `mend qr <text>`: print a terminal QR of anything. Hidden from help; the installer uses it. */
export const qrCommand = async (args: ReadonlyArray<string>): Promise<void> => {
  const text = args.join(" ").trim();
  if (text === "") return fail("usage: mend qr <text>");
  say(await renderQr(text));
};
