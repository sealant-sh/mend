import { describe, expect, it } from "vitest";

import type { ServerLeftovers } from "./server-docker-volumes.ts";
import {
  changeLines,
  chooseDockerEngine,
  dnsGuideLines,
  type DockerEngine,
  flagsFor,
  type GuideObservations,
  type GuideOutcome,
  offerLeftoverRemoval,
  runGuide,
  sameSettings,
  setupCommandOf,
  type SetupSettings,
  tailscaleFactsOf,
} from "./server-setup-guide.ts";
import { resolveSetupSettings, type ServerConfig } from "./server-setup.ts";

/** The owner's box: public behind the edge, SSH beside it, a Serve origin, many organizations. */
const BOX: ServerConfig = {
  schemaVersion: 1,
  assetContract: "mend-docker-v2",
  serverVersion: "0.36.0",
  dockerContext: "default",
  dockerEndpoint: "unix:///var/run/docker.sock",
  dockerSocket: "/var/run/docker.sock",
  dockerSocketSource: "detected",
  bind: "127.0.0.1",
  sshBind: "0.0.0.0",
  appUrl: "https://alpha.mend.run",
  allowedOrigins: ["https://mend-box.tailc79e49.ts.net:8443"],
  appPort: 3105,
  sshPort: 2222,
  bucket: "garage",
  edgeHost: "alpha.mend.run",
  exposure: "public",
  tenancy: "multi",
  declared: ["workspace-ssh", "core-private"],
  mirrors: { npm: { maxSize: "10g" }, docker: { maxSize: "20g" } },
};

const PREVIEWED: ServerConfig = {
  ...BOX,
  declared: ["workspace-ssh", "core-private", "preview-gateway"],
  preview: {
    mode: "domain",
    domain: "previews.example.net",
    certificate: "/etc/mend/previews.crt",
    key: "/etc/mend/previews.key",
  },
};

/** A private install on a tailnet: Mend served by Tailscale over https, previews on the tailnet. */
const { edgeHost: _boxEdge, ...BOX_WITHOUT_EDGE } = BOX;
const ON_TAILNET: ServerConfig = {
  ...BOX_WITHOUT_EDGE,
  appUrl: "https://mend-box.tailc79e49.ts.net",
  allowedOrigins: [],
  exposure: "private",
  tenancy: "single",
  declared: [],
  preview: {
    mode: "tailnet",
    hostname: "mend-preview.tailc79e49.ts.net",
    ports: [20001, 20002, 20003],
  },
};

const TAILSCALE_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: {
    DNSName: "mend-box.tailc79e49.ts.net.",
    TailscaleIPs: ["100.94.101.28", "fd7a:115c:a1e0::1"],
  },
});

const SERVE_STATUS = JSON.stringify({
  TCP: { "8443": { HTTPS: true } },
  Web: {
    "mend-box.tailc79e49.ts.net:8443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:3105" } },
    },
  },
  AllowFunnel: {},
});

const observe = (overrides: Partial<GuideObservations> = {}): GuideObservations => ({
  tailscale: async () => tailscaleFactsOf(TAILSCALE_STATUS, SERVE_STATUS),
  lookupHost: async () => ["203.0.113.7"],
  localAddresses: () => ["203.0.113.7", "192.168.1.20", "100.94.101.28"],
  portTaken: async () => false,
  portHolder: async () => null,
  ...overrides,
});

/** A conversation with scripted answers; every prompt and line is kept, answers echoed. */
const converse = async (
  answers: ReadonlyArray<string>,
  saved: ServerConfig | null,
  observations: GuideObservations = observe(),
  extraContext: { readonly remoteSession?: boolean } = {},
): Promise<{ readonly outcome: GuideOutcome; readonly transcript: string }> => {
  const queue = [...answers];
  const lines: Array<string> = [];
  const outcome = await runGuide(
    {
      write: (line) => lines.push(line),
      ask: async (prompt) => {
        const given = queue.shift();
        lines.push(`${prompt}${given ?? "^D"}`);
        return given ?? null;
      },
    },
    {
      saved: saved === null ? null : resolveSetupSettings(saved, []),
      defaults: resolveSetupSettings(null, []),
      observe: observations,
      resolve: (flags) => resolveSetupSettings(saved, flags),
      ...extraContext,
    },
  );
  expect(queue).toEqual([]);
  return { outcome, transcript: lines.join("\n") };
};

const flagsOf = (outcome: GuideOutcome): ReadonlyArray<string> => {
  if (outcome._tag !== "apply") throw new Error(`expected apply, got ${outcome._tag}`);
  return outcome.flags;
};

const { sshBind: _localSshBind, edgeHost: _localEdgeHost, ...LOCAL_BASE } = BOX;
const LOCAL_SAVED: ServerConfig = {
  ...LOCAL_BASE,
  bind: "127.0.0.1",
  appUrl: "http://localhost:3105",
  allowedOrigins: [],
  exposure: "loopback",
  tenancy: "single",
  declared: [],
};

describe("the guided server setup", () => {
  it("requests private HTTPS for both apps without host Tailscale, or for Mend alone", async () => {
    const observations = observe({ tailscale: async () => null });
    // access: 2 (Private over Tailscale) · name: studio · extras: Enter (T3 checked) · install: Enter
    const both = await converse(["2", "studio", "", ""], null, observations);
    expect(resolveSetupSettings(null, flagsOf(both.outcome))).toMatchObject({
      tailscaleName: "studio",
      t3GatewayPort: 3120,
      exposure: "private",
      bind: "127.0.0.1",
    });
    expect(both.transcript).toContain("studio-t3");
    // access: 2 · name: Enter (mend) · extras: none · install: Enter
    const web = await converse(["2", "", "none", ""], null, observations);
    expect(flagsOf(web.outcome)).toContain("--no-t3-gateway");
    expect(resolveSetupSettings(null, flagsOf(web.outcome)).t3GatewayPort).toBeUndefined();
  });

  it.each([
    ["--edge", "mend.test"],
    ["--url", "https://mend.test"],
    ["--bind", "0.0.0.0"],
    ["--exposure", "public"],
    ["--no-tailscale"],
    ["--tailscale-name", "bad.name"],
    ["--t3-gateway-url", "https://other.example"],
  ])("refuses conflicting managed settings %s", (...flags) => {
    expect(() => resolveSetupSettings(null, ["--tailscale", ...flags])).toThrow();
  });

  it("asks a fresh install its questions and derives the flags: this machine only", async () => {
    // access: Enter (This computer only) · extras: Enter (T3 checked) · install: Enter
    const { outcome, transcript } = await converse(
      ["", "", ""],
      null,
      observe({ tailscale: async () => null }),
    );
    expect(flagsOf(outcome)).toEqual(["--exposure", "loopback", "--t3-gateway"]);
    expect(transcript).toContain("How will you reach Mend?");
    expect(transcript).toContain("Same as: mend server setup --exposure loopback --t3-gateway");
    expect(transcript).toContain("Ready to install:");
    expect(transcript).not.toMatch(/bind/i);
  });

  it("offers the tailnet on re-run: the MagicDNS name becomes the URL, the tailnet address the listener", async () => {
    // full setup · reach: network (2) · which network: 1 (Tailscale) · URL: enter · SSH: enter ·
    // Serve origin: yes · T3: yes · mirrors: keep · tenancy: several · runtime: docker · apply
    const { outcome, transcript } = await converse(
      ["3", "2", "1", "", "", "y", "y", "", "2", "", "y"],
      LOCAL_SAVED,
    );
    const flags = flagsOf(outcome);
    expect(flags).toEqual([
      "--bind",
      "100.94.101.28",
      "--url",
      "http://mend-box.tailc79e49.ts.net:3105",
      "--origin",
      "https://mend-box.tailc79e49.ts.net:8443",
      "--exposure",
      "private",
      "--tenancy",
      "multi",
      "--t3-gateway",
    ]);
    expect(transcript).toContain(
      "Observed: Tailscale is up; this machine is mend-box.tailc79e49.ts.net at 100.94.101.28 and fd7a:115c:a1e0::1 on your tailnet.",
    );
    expect(transcript).toContain(
      "Observed: Tailscale Serve forwards https://mend-box.tailc79e49.ts.net:8443 to Mend's port here.",
    );
    expect(resolveSetupSettings(LOCAL_SAVED, flags)).toMatchObject({
      bind: "100.94.101.28",
      appUrl: "http://mend-box.tailc79e49.ts.net:3105",
      exposure: "private",
      t3GatewayPort: 3120,
    });
    expect(transcript).toContain(
      "It is published where Mend's web port is, on 100.94.101.28:3120: T3 Code reaches it at http://mend-box.tailc79e49.ts.net:3120, with no tunnel.",
    );
    expect(transcript).not.toMatch(/ssh -L|tunnel you run/);
  });

  it("says when tailscale did not answer on re-run, and still offers this machine's addresses", async () => {
    // change a setting · reach (1) · network (2) · address (1) · URL · SSH · nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "1", "2", "1", "", "", "", ""],
      LOCAL_SAVED,
      observe({ tailscale: async () => null, localAddresses: () => ["192.168.1.20"] }),
    );
    expect(transcript).toContain("Observed: tailscale did not answer on this machine.");
    expect(flagsOf(outcome)).toEqual([
      "--bind",
      "192.168.1.20",
      "--url",
      "http://192.168.1.20:3105",
      "--exposure",
      "private",
    ]);
  });

  it("guides a fresh public HTTPS install in 6 steps with pre-checked extras, live DNS check, and admin password", async () => {
    // access: 3 (Your own domain) · domain (pasted URL auto-stripped) · extras: Enter (all 3 checked) ·
    // name · email · password · confirm · install: Enter
    const { outcome, transcript } = await converse(
      [
        "3",
        "https://alpha.mend.run/",
        "",
        "Ada Lovelace",
        "ada@example.com",
        "correct-horse-battery",
        "correct-horse-battery",
        "",
      ],
      null,
      observe({
        tailscale: async () => null,
        localAddresses: () => ["10.0.0.45"],
        publicIp: async () => "49.12.133.97",
        lookupHost: async () => ["49.12.133.97"],
      }),
    );
    expect(transcript).toContain(
      "Point these DNS records at 49.12.133.97 (DNS only, not proxied):",
    );
    expect(transcript).toContain("A  alpha.mend.run");
    expect(transcript).toContain("A  t3.alpha.mend.run");
    expect(transcript).toContain("A  *.previews.mend.run");
    expect(transcript).toContain("Firewall: open TCP ports 80, 443, and 2222.");
    expect(transcript).toContain("DNS points to this server (49.12.133.97).");
    expect(transcript).toContain("Create your admin account first.");
    expect(transcript).toContain("Ready to install:");
    expect(transcript).toContain("Admin           Ada Lovelace <ada@example.com>");
    // Password must never appear in the summary or Same as: command
    const summarySection = transcript.slice(transcript.indexOf("Ready to install:"));
    expect(summarySection).not.toContain("correct-horse-battery");
    expect(outcome).toMatchObject({
      _tag: "apply",
      flags: [
        "--edge",
        "alpha.mend.run",
        "--ssh-bind",
        "0.0.0.0",
        "--exposure",
        "public",
        "--declare",
        "workspace-ssh",
        "--declare",
        "preview-gateway",
        "--t3-gateway-origin",
        "t3.alpha.mend.run",
        "--preview-domain",
        "previews.mend.run",
      ],
      bootstrapFlags: ["--exposure", "loopback", "--t3-gateway"],
      firstAccount: {
        name: "Ada Lovelace",
        email: "ada@example.com",
        password: "correct-horse-battery",
      },
      publicIp: "49.12.133.97",
    });
  });

  it("handles the live DNS check loop: re-check, change domain, and continue anyway", async () => {
    let lookups = 0;
    // First lookup fails (Cloudflare proxy IP), user picks 1 (Check DNS again), second lookup succeeds!
    const rechecked = await converse(
      [
        "3",
        "alpha.mend.run",
        "1",
        "1",
        "Ada",
        "ada@example.com",
        "strong-password-1",
        "strong-password-1",
        "",
      ],
      null,
      observe({
        tailscale: async () => null,
        localAddresses: () => ["10.0.0.45"],
        publicIp: async () => "49.12.133.97",
        lookupHost: async () => {
          lookups += 1;
          return lookups <= 2 ? ["172.67.164.123"] : ["49.12.133.97"];
        },
      }),
    );
    expect(rechecked.transcript).toContain(
      "alpha.mend.run currently points to 172.67.164.123 instead of 49.12.133.97.",
    );
    expect(rechecked.transcript).toContain("DNS points to this server (49.12.133.97).");
    expect(rechecked.outcome).toMatchObject({ _tag: "apply" });
    if (rechecked.outcome._tag === "apply") {
      expect(rechecked.outcome.dnsPending).toBeUndefined();
    }

    // User picks 3 (Change domain), then 2 (Continue anyway)
    const continued = await converse(
      [
        "3",
        "wrong.mend.run",
        "1,2",
        "3",
        "beta.mend.run",
        "2",
        "Ada",
        "ada@example.com",
        "strong-password-1",
        "strong-password-1",
        "",
      ],
      null,
      observe({
        tailscale: async () => null,
        localAddresses: () => ["10.0.0.45"],
        publicIp: async () => "49.12.133.97",
        lookupHost: async () => null,
      }),
    );
    expect(continued.transcript).toContain("wrong.mend.run has no DNS record yet.");
    expect(continued.outcome).toMatchObject({
      _tag: "apply",
      dnsPending: true,
      publicIp: "49.12.133.97",
    });
    expect(flagsOf(continued.outcome)).toContain("beta.mend.run");
    expect(flagsOf(continued.outcome)).toContain("t3.beta.mend.run");
  });

  it("defaults fresh SSH sessions to custom domain instead of localhost", async () => {
    // SSH session -> defaults to choice 3 (Your own domain)
    const vps = await converse(
      [
        "",
        "mend.example.com",
        "none",
        "Ada",
        "ada@example.com",
        "strong-password-1",
        "strong-password-1",
        "",
      ],
      null,
      observe({
        tailscale: async () => null,
        localAddresses: () => ["203.0.113.7"],
        lookupHost: async () => ["203.0.113.7"],
      }),
      { remoteSession: true },
    );
    expect(vps.transcript).toContain("1-3 [3]: ");
    expect(flagsOf(vps.outcome)).toContain("--edge");

    // DNS helper handles NAT (no public IP), apex domains, and exposed SSH
    const natDns = dnsGuideLines(
      {
        ...resolveSetupSettings(null, []),
        edgeHost: "example.com",
        sshBind: "0.0.0.0",
        exposure: "public",
      },
      [],
    );
    expect(natDns).toEqual([
      "  A  example.com       ->  <your server public IP>  (Mend web app and API)",
      "  Firewall: open TCP ports 80, 443, and 2222.",
    ]);
  });

  it("never offers a public address as a private network on re-run", async () => {
    const vps = observe({
      tailscale: async () => null,
      localAddresses: () => ["203.0.113.5", "2a01:4f8::1"],
    });
    // change · reach · network (2) · (no private address) · nothing else · apply
    const { outcome, transcript } = await converse(["2", "1", "2", "", ""], LOCAL_SAVED, vps);
    expect(transcript).toContain(
      "Observed: 203.0.113.5 is a public address. Published there, Mend answers the internet, not a network you control who joins, so setup does not offer it here.",
    );
    expect(transcript).toContain("This machine has no address on a private network");
    expect(transcript).not.toContain("Which network do people reach it on?");
    expect(flagsOf(outcome)).toEqual([]);
  });

  it("pre-selects the private address beside a public one on re-run, and does not offer every address", async () => {
    const mixed = observe({
      tailscale: async () => null,
      localAddresses: () => ["203.0.113.5", "10.0.0.4"],
    });
    // change · reach · network · enter · enter · enter · nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "1", "2", "", "", "", "", ""],
      LOCAL_SAVED,
      mixed,
    );
    expect(transcript).toContain("  1. on this network address, 10.0.0.4");
    expect(transcript).toContain("  1 [1]: ");
    expect(transcript).not.toContain("on this network address, 203.0.113.5");
    expect(transcript).not.toContain("on every address of this machine");
    expect(transcript).toContain(
      "SSH on 0.0.0.0:2222, every address, and that includes 203.0.113.5, which the internet reaches",
    );
    expect(flagsOf(outcome)).toEqual([
      "--bind",
      "10.0.0.4",
      "--url",
      "http://10.0.0.4:3105",
      "--exposure",
      "private",
    ]);
  });

  it("offers carrier-grade NAT space and the tailnet on re-run, and pre-selects the tailnet over a public address", async () => {
    const cgnat = observe({
      tailscale: async () => null,
      localAddresses: () => ["203.0.113.5", "100.70.1.2"],
    });
    const carrier = await converse(["2", "1", "2", "", "", "", "", ""], LOCAL_SAVED, cgnat);
    expect(flagsOf(carrier.outcome)).toEqual([
      "--bind",
      "100.70.1.2",
      "--url",
      "http://100.70.1.2:3105",
      "--exposure",
      "private",
    ]);
    // The default observations hold a public address, a LAN address and the tailnet.
    const tailnet = await converse(["2", "1", "2", "", "", "", "n", "", ""], LOCAL_SAVED);
    expect(tailnet.transcript).toContain("  1. over Tailscale, as mend-box.tailc79e49.ts.net");
    expect(tailnet.transcript).toContain("  2. on this network address, 192.168.1.20");
    expect(tailnet.transcript).not.toContain("on this network address, 203.0.113.7");
    expect(flagsOf(tailnet.outcome)).toEqual([
      "--bind",
      "100.94.101.28",
      "--url",
      "http://mend-box.tailc79e49.ts.net:3105",
      "--exposure",
      "private",
    ]);
  });

  it("re-run on a public address: no private network to move to, so how it is reached stays as it is", async () => {
    const { tenancy: _t, declared: _d, edgeHost: _e, sshBind: _s, ...rest } = BOX;
    const exposed: ServerConfig = {
      ...rest,
      bind: "203.0.113.5",
      appUrl: "http://203.0.113.5:3105",
      allowedOrigins: [],
      exposure: "private",
    };
    // change · reach · network · nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "1", "2", "", ""],
      exposed,
      observe({ tailscale: async () => null, localAddresses: () => ["203.0.113.5"] }),
    );
    expect(transcript).not.toContain("where it listens now, 203.0.113.5");
    expect(transcript).toContain("How Mend is reached stays as it is.");
    expect(flagsOf(outcome)).toEqual([]);
  });

  it("a Funnel route is public: No by default under this machine, and never added on a fresh install", async () => {
    const funnel = observe({
      tailscale: async () =>
        tailscaleFactsOf(
          TAILSCALE_STATUS,
          JSON.stringify({
            Web: {
              "mend-box.tailc79e49.ts.net:443": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3105" } },
              },
            },
            AllowFunnel: { "mend-box.tailc79e49.ts.net:443": true },
          }),
        ),
    });
    // every question · reach: enter (this machine) · Funnel origin: enter · T3 · mirrors ·
    // tenancy · runtime · apply
    const rerun = await converse(["3", "", "", "", "", "", "", ""], LOCAL_SAVED, funnel);
    expect(rerun.transcript).toContain(
      "and Tailscale's settings have Funnel on for it: it is public, reached from the internet as well as your tailnet.",
    );
    expect(rerun.transcript).toContain("while the exposure is declared loopback");
    expect(rerun.transcript).toContain(
      "Allow https://mend-box.tailc79e49.ts.net, a public origin, as a browser origin? [y/N] ",
    );
    expect(flagsOf(rerun.outcome)).toEqual([]);

    // Fresh: access: enter · extras: none · install: enter. Never offers Funnel origin.
    const fresh = await converse(["", "none", ""], null, funnel);
    expect(fresh.transcript).not.toContain("as a browser origin?");
    expect(flagsOf(fresh.outcome)).toEqual(["--exposure", "loopback"]);
  });

  it("moving the web on a rerun keeps SSH where it was published by default (review B-N1)", async () => {
    const { tenancy: _t, declared: _d, edgeHost: _e, sshBind: _s, ...rest } = BOX;
    const tailnet: ServerConfig = {
      ...rest,
      bind: "100.94.101.28",
      appUrl: "http://mend-box.tailc79e49.ts.net:3105",
      allowedOrigins: [],
      exposure: "private",
    };
    // change · reach · network · every address (3) · a URL · SSH: enter · Serve origin: no ·
    // nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "1", "2", "3", "http://mend.lan:3105", "", "n", "", ""],
      tailnet,
      observe({ localAddresses: () => ["192.168.1.20", "100.94.101.28"] }),
    );
    expect(transcript).toContain("  1-3 [2]: ");
    expect(flagsOf(outcome)).toEqual([
      "--bind",
      "0.0.0.0",
      "--url",
      "http://mend.lan:3105",
      "--ssh-bind",
      "100.94.101.28",
    ]);
  });

  it("re-running shows the current setup and changes one thing, keeping every declaration", async () => {
    // change something · the T3 Code gateway (3rd: reach, ssh, t3) · yes · no host of its own ·
    // nothing else · apply
    const { outcome, transcript } = await converse(["2", "3", "y", "", "", ""], BOX);
    expect(transcript).toContain(
      "Currently: public HTTPS at alpha.mend.run, VS Code SSH from other machines on, T3 gateway off.",
    );
    expect(transcript).toContain(
      "Behind the edge, its port stays on 127.0.0.1:3120, as Mend's own does; the edge can serve it on a host of its own.",
    );
    expect(transcript).toContain(
      "  T3 Code gateway: off → on, at http://127.0.0.1:3120, this machine only",
    );
    // The box: public, and Tailscale Serve forwards Mend's port, so the gateway is reached the same
    // way from the tailnet; and the edge's "no" is not "this machine only".
    expect(transcript).toContain(
      "Observed: Tailscale Serve forwards to Mend's port here. The gateway is reached the same way once Serve forwards to it too: tailscale serve --bg --https=3120 http://127.0.0.1:3120, and T3 Code's Remote link takes https://mend-box.tailc79e49.ts.net:3120.",
    );
    expect(transcript).toContain(
      "  2. no, not through the edge · it stays on 127.0.0.1:3120: this machine, or a tailnet through Tailscale Serve",
    );
    expect(transcript).not.toMatch(/ssh -L|tunnel you run/);
    const flags = flagsOf(outcome);
    expect(flags).toEqual(["--t3-gateway"]);
    expect(setupCommandOf(flags)).toBe("mend server setup --t3-gateway");
    // Engine flags the person typed ride along; with no answer flags, --yes still leads.
    expect(setupCommandOf(flags, ["--context", "orbstack"])).toBe(
      "mend server setup --t3-gateway --context orbstack",
    );
    expect(setupCommandOf([], ["--context", "orbstack"])).toBe(
      "mend server setup --yes --context orbstack",
    );
    // The flags alone, against the saved config, keep the rest: the edge, SSH, the declarations.
    const after = resolveSetupSettings(BOX, flags);
    expect(after).toMatchObject({
      edgeHost: "alpha.mend.run",
      sshBind: "0.0.0.0",
      exposure: "public",
      tenancy: "multi",
      allowedOrigins: ["https://mend-box.tailc79e49.ts.net:8443"],
      t3GatewayPort: 3120,
    });
    expect(after.declared.toSorted()).toEqual(["core-private", "workspace-ssh"]);
  });

  it("serves the gateway through the edge on a host of its own, and says where that host resolves", async () => {
    // change · T3 (3rd) · yes · a host of its own (1) · enter (t3.alpha.mend.run) · nothing else ·
    // apply
    const { outcome, transcript } = await converse(["2", "3", "y", "1", "", "", ""], BOX);
    expect(transcript).toContain(
      "T3 Code always uses a server's root path, so the edge cannot serve the gateway under alpha.mend.run. Serve it on a host of its own?",
    );
    expect(transcript).toContain("The gateway's host [t3.alpha.mend.run]: ");
    expect(transcript).toContain(
      "Observed: t3.alpha.mend.run resolves to 203.0.113.7, as alpha.mend.run does.",
    );
    expect(transcript).toContain(
      "  T3 Code gateway: off → on, at https://t3.alpha.mend.run through the edge (its port on 127.0.0.1:3120)",
    );
    const flags = flagsOf(outcome);
    // The origin turns the gateway on by itself: one flag.
    expect(flags).toEqual(["--t3-gateway-origin", "t3.alpha.mend.run"]);
    expect(transcript).toContain(
      "Same as: mend server setup --t3-gateway-origin t3.alpha.mend.run",
    );
    expect(resolveSetupSettings(BOX, flags)).toMatchObject({
      t3GatewayPort: 3120,
      t3GatewayOrigin: "t3.alpha.mend.run",
      edgeHost: "alpha.mend.run",
    });
    expect(transcript).not.toMatch(/ssh -L|tunnel you run/);
  });

  it("says when Tailscale Serve already forwards the gateway's port on a public install", async () => {
    const served = JSON.stringify({
      Web: {
        "mend-box.tailc79e49.ts.net:8443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3105" } },
        },
        "mend-box.tailc79e49.ts.net:3120": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3120" } },
        },
      },
      AllowFunnel: {},
    });
    // change · T3 (3rd) · yes · not through the edge · nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "3", "y", "", "", ""],
      BOX,
      observe({ tailscale: async () => tailscaleFactsOf(TAILSCALE_STATUS, served) }),
    );
    expect(transcript).toContain(
      "Observed: Tailscale Serve forwards https://mend-box.tailc79e49.ts.net:3120 to port 3120 here. T3 Code on your tailnet uses it as its Remote link.",
    );
    expect(transcript).not.toContain("tailscale serve --bg");
    expect(flagsOf(outcome)).toEqual(["--t3-gateway"]);
  });

  it("says a host of its own that does not resolve, and refuses Mend's own", async () => {
    const { outcome, transcript } = await converse(
      ["2", "3", "y", "1", "alpha.mend.run", "t3.example.test", "", ""],
      BOX,
      observe({ lookupHost: async (host) => (host === "alpha.mend.run" ? ["203.0.113.7"] : null) }),
    );
    expect(transcript).toContain(
      "alpha.mend.run is Mend's own origin; the gateway needs another host.",
    );
    expect(transcript).toContain(
      "Observed: t3.example.test does not resolve from this machine. Caddy cannot get its certificate until its DNS points where alpha.mend.run's does.",
    );
    expect(flagsOf(outcome)).toEqual(["--t3-gateway-origin", "t3.example.test"]);
  });

  it("from public back to this machine: the gateway's origin goes with the edge", async () => {
    const served: ServerConfig = {
      ...BOX,
      t3GatewayPort: 3120,
      t3GatewayOrigin: "t3.alpha.mend.run",
    };
    // change · reach (1) · just this machine (1) · nothing else · apply
    const { outcome } = await converse(["2", "1", "1", "", ""], served);
    const flags = flagsOf(outcome);
    expect(flags).toEqual(expect.arrayContaining(["--no-edge", "--no-t3-gateway-origin"]));
    expect(resolveSetupSettings(served, flags)).toMatchObject({
      edgeHost: undefined,
      t3GatewayPort: 3120,
      t3GatewayOrigin: undefined,
    });
  });

  it("shows live previews, and turning them off takes their statement with them", async () => {
    const [change, livePreviews, keepThem, nothingElse, apply] = ["2", "4", "n", "", ""];
    const { outcome, transcript } = await converse(
      [change, livePreviews, keepThem, nothingElse, apply],
      PREVIEWED,
    );
    expect(transcript).toContain(
      "  live previews    on, at https://*.previews.example.net with /etc/mend/previews.crt",
    );
    const flags = flagsOf(outcome);
    expect(flags).toEqual(["--undeclare", "preview-gateway", "--no-preview-domain"]);
    expect(resolveSetupSettings(PREVIEWED, flags).preview).toBeUndefined();
  });

  it("from public back to this machine: previews go with the edge", async () => {
    const [change, reach, justThisMachine, nothingElse, apply] = ["2", "1", "1", "", ""];
    const { outcome, transcript } = await converse(
      [change, reach, justThisMachine, nothingElse, apply],
      PREVIEWED,
    );
    const flags = flagsOf(outcome);
    expect(flags).toEqual(expect.arrayContaining(["--no-edge", "--no-preview-domain"]));
    expect(resolveSetupSettings(PREVIEWED, flags)).toMatchObject({
      edgeHost: undefined,
      preview: undefined,
    });
    expect(transcript).toContain(
      "  live previews: on, at https://*.previews.example.net with /etc/mend/previews.crt → off",
    );
  });

  it("says what turning previews off changes", () => {
    expect(
      changeLines(settings(PREVIEWED), resolveSetupSettings(PREVIEWED, ["--no-preview-domain"])),
    ).toEqual([
      "  live previews: on, at https://*.previews.example.net with /etc/mend/previews.crt → off",
    ]);
  });

  it("keeping it as it is changes nothing and says the command a script runs", async () => {
    const { outcome, transcript } = await converse(["", ""], BOX);
    expect(flagsOf(outcome)).toEqual([]);
    expect(transcript).toContain(
      "Nothing changes: setup checks this install and starts it as it is.",
    );
    expect(transcript).toContain("Same as: mend server setup --yes");
  });

  it("moves workspace SSH to the tailnet and asks for the statement a public start needs", async () => {
    // change · VS Code Remote-SSH (2) · over Tailscale (2) · I checked (1) · nothing else · apply
    const { outcome, transcript } = await converse(["2", "2", "2", "1", "", ""], BOX);
    expect(transcript).toContain("Mend cannot see who reaches 100.94.101.28:2222 from outside");
    expect(flagsOf(outcome)).toEqual(["--ssh-bind", "100.94.101.28"]);
  });

  it("'not yet' keeps SSH on this machine and takes back a statement it no longer needs", async () => {
    // change · VS Code Remote-SSH · from any network · not yet · nothing else · apply
    const { outcome } = await converse(["2", "2", "3", "2", "", ""], BOX);
    expect(flagsOf(outcome)).toEqual(["--ssh-bind", "127.0.0.1", "--undeclare", "workspace-ssh"]);
  });

  it("from public back to this machine: the edge goes, and the SSH statement with it", async () => {
    // change · reach (1) · just this machine (1) · nothing else · apply
    const { outcome, transcript } = await converse(["2", "1", "1", "", ""], BOX);
    const flags = flagsOf(outcome);
    expect(flags).toEqual([
      "--no-edge",
      "--url",
      "http://localhost:3105",
      "--ssh-bind",
      "127.0.0.1",
      "--exposure",
      "loopback",
      "--undeclare",
      "workspace-ssh",
    ]);
    expect(transcript).toContain("  you declared: workspace-ssh, core-private → core-private");
    expect(resolveSetupSettings(BOX, flags).declared).toEqual(["core-private"]);
  });

  // The RC on a Mac: SSH over Tailscale was the default, and the next question's default took
  // it back to loopback. Unstated, the default is where the answers leave it: this machine.
  it("on the public walk, SSH defaults to this machine until workspace-ssh is stated", async () => {
    const { sshBind: _ssh, edgeHost: _edge, tenancy: _tenancy, declared: _declared, ...rest } = BOX;
    const tailnet: ServerConfig = {
      ...rest,
      appUrl: "http://mend-box.tailc79e49.ts.net:3105",
      bind: "100.94.101.28",
      allowedOrigins: [],
      exposure: "private",
    };
    // every question · public · domain · SSH: enter · T3: enter · state now: enter · mirrors:
    // keep · one organization · apply
    const { outcome, transcript } = await converse(
      ["3", "3", "mend.example.com", "", "", "", "", "", "", ""],
      tailnet,
      observe({ tailscale: async () => tailscaleFactsOf(TAILSCALE_STATUS, "") }),
    );
    expect(transcript).toContain("  2. yes, over Tailscale only · SSH on 100.94.101.28:2222");
    expect(transcript).toContain("  1-3 [1]: ");
    expect(transcript).not.toContain("Mend cannot see who reaches");
    expect(transcript).toContain(
      "The public exposure gate has items Mend cannot observe from inside; each stays open until you state you checked it from outside. You can state them now, or later with mend server setup --declare.\nState what you have checked from outside the network now? [y/N] ",
    );
    expect(flagsOf(outcome)).toEqual([
      "--edge",
      "mend.example.com",
      "--bind",
      "127.0.0.1",
      "--exposure",
      "public",
    ]);
  });

  // The RC on a Mac: Docker Desktop's old Mend held 127.0.0.1:3105 and OrbStack's could not
  // publish there. The guide says what holds the port and offers the next free one.
  it("offers a free port when another server holds Mend's", async () => {
    const holders: Record<number, string> = {
      3105: "another Mend, 0.27.4, answers there",
      3106: "something else listens there",
    };
    const { outcome, transcript } = await converse(
      // access: this computer · extras: none · port: 3106, then enter (3107) · install: enter
      ["", "none", "3106", "", ""],
      null,
      observe({
        tailscale: async () => null,
        portTaken: async (port) => port in holders,
        portHolder: async (_address, port) => holders[port] ?? null,
      }),
    );
    expect(transcript).toContain(
      "Observed: 127.0.0.1:3105 is taken: another Mend, 0.27.4, answers there.",
    );
    expect(transcript).toContain("Mend's web port [3107]: 3106");
    expect(transcript).toContain("  127.0.0.1:3106 is taken too: something else listens there.");
    expect(flagsOf(outcome)).toEqual([
      "--url",
      "http://localhost:3107",
      "--port",
      "3107",
      "--exposure",
      "loopback",
    ]);
  });

  it("leaves the ports the saved install publishes alone: they are its own", async () => {
    const asked: Array<number> = [];
    const { outcome } = await converse(
      ["1", ""],
      BOX,
      observe({
        portHolder: async (_address, port) => {
          asked.push(port);
          return "another Mend, 0.36.0, answers there";
        },
      }),
    );
    expect(outcome._tag).toBe("apply");
    expect(asked).toEqual([]);
  });

  it("checks the domain's DNS and the edge's ports when public HTTPS is chosen", async () => {
    const { sshBind: _ssh, edgeHost: _edge, tenancy: _tenancy, declared: _declared, ...rest } = BOX;
    const lan: ServerConfig = {
      ...rest,
      appUrl: "http://192.168.1.20:3105",
      bind: "192.168.1.20",
      allowedOrigins: [],
      exposure: "private",
    };
    // change · reach · public · domain · SSH: from any network (3) · I checked · nothing else · apply
    const { outcome, transcript } = await converse(
      ["2", "1", "3", "mend.example.com", "3", "1", "", ""],
      lan,
      observe({
        tailscale: async () => tailscaleFactsOf(TAILSCALE_STATUS, ""),
        lookupHost: async () => ["198.51.100.9"],
        portTaken: async (port) => port === 80,
      }),
    );
    expect(transcript).toContain(
      "Observed: mend.example.com resolves to 198.51.100.9; this machine's own addresses are 203.0.113.7, 192.168.1.20, 100.94.101.28.",
    );
    expect(transcript).toContain(
      "Observed: something on this machine already listens on 80; the edge needs it.",
    );
    expect(flagsOf(outcome)).toEqual([
      "--edge",
      "mend.example.com",
      "--bind",
      "127.0.0.1",
      "--ssh-bind",
      "0.0.0.0",
      "--exposure",
      "public",
      "--declare",
      "workspace-ssh",
    ]);
  });

  it("a domain that does not resolve here: Apply defaults to no, and says why", async () => {
    const { sshBind: _ssh, edgeHost: _edge, tenancy: _tenancy, declared: _declared, ...rest } = BOX;
    const lan: ServerConfig = {
      ...rest,
      appUrl: "http://192.168.1.20:3105",
      bind: "192.168.1.20",
      allowedOrigins: [],
      exposure: "private",
    };
    // change · reach · public · domain · SSH: from any network (3) · I checked · nothing else ·
    // Enter at Apply
    const unresolved = observe({
      tailscale: async () => tailscaleFactsOf(TAILSCALE_STATUS, ""),
      lookupHost: async () => null,
    });
    const entered = await converse(
      ["2", "1", "3", "mend.example.com", "3", "1", "", ""],
      lan,
      unresolved,
    );
    expect(entered.transcript).toContain(
      "Observed: mend.example.com does not resolve from this machine.",
    );
    expect(entered.transcript).toContain(
      "mend.example.com did not point to this server yet, so Caddy cannot get a certificate until DNS updates.\nApply changes? [y/N] ",
    );
    expect(entered.outcome).toEqual({ _tag: "stopped" });
    const forced = await converse(
      ["2", "1", "3", "mend.example.com", "3", "1", "", "y"],
      lan,
      unresolved,
    );
    expect(flagsOf(forced.outcome)).toContain("--edge");
  });

  it("changing a private install's URL keeps SSH where it was published (review 664-1)", async () => {
    const { tenancy: _t, declared: _d, edgeHost: _e, ...rest } = BOX;
    const lan: ServerConfig = {
      ...rest,
      bind: "192.168.1.20",
      sshBind: "127.0.0.1",
      appUrl: "http://192.168.1.20:3105",
      allowedOrigins: [],
      exposure: "private",
    };
    const quiet = observe({ tailscale: async () => null, localAddresses: () => ["192.168.1.20"] });
    // change · reach · network · the same address · a new URL · SSH: enter keeps loopback ·
    // nothing else · apply
    const renamed = await converse(
      ["2", "1", "2", "", "http://mend.lan:3105", "", "", ""],
      lan,
      quiet,
    );
    expect(flagsOf(renamed.outcome)).toEqual(["--url", "http://mend.lan:3105"]);
    // The old URL accepted as it is: nothing changes at all.
    const same = await converse(["2", "1", "2", "", "", "", "", ""], lan, quiet);
    expect(flagsOf(same.outcome)).toEqual([]);
  });

  it("an extra origin that becomes the URL is folded away, back to this machine (review 664-2)", async () => {
    const { tenancy: _t, declared: _d, edgeHost: _e, sshBind: _s, ...rest } = BOX;
    const lan: ServerConfig = {
      ...rest,
      bind: "0.0.0.0",
      appUrl: "http://mend-host:3105",
      allowedOrigins: ["http://localhost:3105"],
      exposure: "private",
    };
    const quiet = observe({ tailscale: async () => null });
    // change · reach · just this machine · nothing else · apply
    const fromLan = await converse(["2", "1", "1", "", ""], lan, quiet);
    expect(flagsOf(fromLan.outcome)).toEqual([
      "--bind",
      "127.0.0.1",
      "--url",
      "http://localhost:3105",
      "--origin",
      "none",
      "--exposure",
      "loopback",
    ]);
    // The same from a public edge install that kept the localhost origin.
    const fromEdge = await converse(["2", "1", "1", "", ""], {
      ...BOX,
      allowedOrigins: ["http://localhost:3105", "https://mend-box.tailc79e49.ts.net:8443"],
    });
    const flags = flagsOf(fromEdge.outcome);
    expect(flags).toContain("--no-edge");
    expect(resolveSetupSettings(BOX, flags).allowedOrigins).toEqual([
      "https://mend-box.tailc79e49.ts.net:8443",
    ]);
  });

  it("offers an IPv6-only tailnet for the web and for SSH on re-run, bracketed in URLs (review 664-3)", async () => {
    const v6 = observe({
      tailscale: async () =>
        tailscaleFactsOf(
          JSON.stringify({
            BackendState: "Running",
            Self: { TailscaleIPs: ["fd7a:115c:a1e0::1"] },
          }),
          "",
        ),
      localAddresses: () => ["fd7a:115c:a1e0::1"],
    });
    // change · reach · network (2) · Tailscale (1) · URL: enter · SSH: over Tailscale · nothing else · apply
    const moved = await converse(["2", "1", "2", "1", "", "", "", ""], LOCAL_SAVED, v6);
    expect(moved.transcript).toContain("1. over Tailscale, as fd7a:115c:a1e0::1");
    expect(flagsOf(moved.outcome)).toEqual([
      "--bind",
      "fd7a:115c:a1e0::1",
      "--url",
      "http://[fd7a:115c:a1e0::1]:3105",
      "--exposure",
      "private",
    ]);
    // A saved install on that address keeps it: enter all the way changes nothing.
    const { tenancy: _t, declared: _d, edgeHost: _e, sshBind: _s, ...rest } = BOX;
    const saved: ServerConfig = {
      ...rest,
      bind: "fd7a:115c:a1e0::1",
      appUrl: "http://box.tail1234.ts.net:3105",
      allowedOrigins: [],
      exposure: "private",
    };
    const again = await converse(["2", "1", "2", "", "", "", "", ""], saved, v6);
    expect(flagsOf(again.outcome)).toEqual([]);
  });

  it("re-asks an answer it cannot use, and stops with nothing changed on Ctrl+D", async () => {
    const { outcome, transcript } = await converse(["7", "x"], null);
    expect(transcript).toContain('"7" is not one of the choices.');
    expect(outcome).toEqual({ _tag: "stopped" });
  });

  it("answering no to apply changes nothing", async () => {
    const { outcome } = await converse(["", "n"], BOX);
    expect(outcome).toEqual({ _tag: "stopped" });
  });

  it("changes the mirrors with their caps", async () => {
    // change · mirrors (5th: reach, ssh, t3, declared, mirrors) · npm off · docker on · 40g · done · apply
    const { outcome } = await converse(["2", "5", "n", "y", "40g", "", ""], BOX);
    expect(flagsOf(outcome)).toEqual(["--no-npm-mirror", "--docker-mirror-max-size", "40g"]);
  });

  it("removes an extra origin with --origin none", async () => {
    // change · origins (7th) · remove one · the first · keep these · nothing else · apply
    const { outcome } = await converse(["2", "7", "3", "1", "1", "", ""], BOX);
    expect(flagsOf(outcome)).toEqual(["--origin", "none"]);
  });
});

const settings = (config: ServerConfig): SetupSettings => resolveSetupSettings(config, []);

describe("the guide's flags round-trip", () => {
  const variants: ReadonlyArray<readonly [string, ServerConfig, SetupSettings]> = [
    ["the gateway on a port of its own", BOX, { ...settings(BOX), t3GatewayPort: 4120 }],
    [
      "the gateway served by the edge on a host of its own",
      BOX,
      { ...settings(BOX), t3GatewayPort: 3120, t3GatewayOrigin: "t3.alpha.mend.run" },
    ],
    [
      "the gateway's origin taken away, the gateway kept",
      { ...BOX, t3GatewayPort: 3120, t3GatewayOrigin: "t3.alpha.mend.run" },
      { ...settings(BOX), t3GatewayPort: 3120 },
    ],
    [
      "the gateway off, its origin with it",
      { ...BOX, t3GatewayPort: 3120, t3GatewayOrigin: "t3.alpha.mend.run" },
      settings(BOX),
    ],
    [
      "one declaration taken back, one added",
      BOX,
      { ...settings(BOX), declared: ["workspace-ssh", "edge-tls"] },
    ],
    [
      "every declaration taken back, SSH on loopback",
      BOX,
      {
        ...settings(BOX),
        sshBind: undefined,
        declared: [],
      },
    ],
    ["previews off", PREVIEWED, { ...settings(PREVIEWED), preview: undefined }],
    [
      "previews under another domain, with its certificate",
      PREVIEWED,
      {
        ...settings(PREVIEWED),
        preview: {
          mode: "domain",
          domain: "live.example.org",
          certificate: "/etc/mend/live.crt",
          key: "/etc/mend/live.key",
        },
      },
    ],
    [
      "mirrors back on after both were off",
      { ...BOX, mirrors: { npm: null, docker: null } },
      { ...settings(BOX), mirrors: { npm: { maxSize: "10g" }, docker: { maxSize: "30g" } } },
    ],
    [
      "a Docker Hub login dropped with its mirror",
      {
        ...BOX,
        mirrors: {
          npm: { maxSize: "10g" },
          docker: { maxSize: "20g", upstreamUser: "mendbot", upstreamPublicOnly: true },
        },
      },
      { ...settings(BOX), mirrors: { npm: { maxSize: "10g" }, docker: null } },
    ],
    [
      "tailnet previews on other ports",
      ON_TAILNET,
      {
        ...settings(ON_TAILNET),
        preview: {
          mode: "tailnet",
          hostname: "mend-preview.tailc79e49.ts.net",
          ports: [20001, 20005, 20006],
        },
      },
    ],
    ["tailnet previews off", ON_TAILNET, { ...settings(ON_TAILNET), preview: undefined }],
  ];
  for (const [name, saved, target] of variants) {
    it(name, () => {
      const flags = flagsFor(settings(saved), target);
      expect(sameSettings(resolveSetupSettings(saved, flags), target)).toBe(true);
    });
  }

  it("the summary's command, parsed back, is the same settings", async () => {
    const { outcome, transcript } = await converse(
      [
        "3",
        "alpha.mend.run",
        "",
        "Ada",
        "ada@example.com",
        "strong-password-1",
        "strong-password-1",
        "",
      ],
      null,
      observe({
        tailscale: async () => null,
        localAddresses: () => ["203.0.113.7"],
        lookupHost: async () => ["203.0.113.7"],
      }),
    );
    const command = /Same as: (.*)/.exec(transcript)?.[1] ?? "";
    const flags = command.split(" ").slice(3);
    expect(flags).toEqual(flagsOf(outcome));
    expect(
      sameSettings(resolveSetupSettings(null, flags), resolveSetupSettings(null, flagsOf(outcome))),
    ).toBe(true);
  });
});

describe("tailscale's own words", () => {
  it("reads the MagicDNS name, the tailnet address and what Serve and Funnel forward", () => {
    const facts = tailscaleFactsOf(
      TAILSCALE_STATUS,
      JSON.stringify({
        Web: {
          "mend-box.tailc79e49.ts.net:443": {
            Handlers: { "/": { Proxy: "http://localhost:3105" } },
          },
          "mend-box.tailc79e49.ts.net:8443": { Handlers: { "/": { Proxy: "http://10.0.0.5:80" } } },
        },
        AllowFunnel: { "mend-box.tailc79e49.ts.net:443": true },
      }),
    );
    expect(facts).toEqual({
      running: true,
      dnsName: "mend-box.tailc79e49.ts.net",
      magicDnsSuffix: null,
      magicDns: false,
      ipv4: "100.94.101.28",
      ipv6: "fd7a:115c:a1e0::1",
      serve: [
        {
          origin: "https://mend-box.tailc79e49.ts.net",
          port: 443,
          loopbackPort: 3105,
          upstream: "http://localhost:3105/",
          listener: null,
          funnel: true,
        },
        {
          origin: "https://mend-box.tailc79e49.ts.net:8443",
          port: 8443,
          loopbackPort: null,
          upstream: "http://10.0.0.5/",
          listener: null,
          funnel: false,
        },
      ],
      services: new Map(),
    });
  });

  it("reads the tailnet's MagicDNS suffix and what each Tailscale Service serves here, Funnel included", () => {
    const facts = tailscaleFactsOf(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "mend-box.tailc79e49.ts.net." },
        CurrentTailnet: {
          Name: "example.com",
          MagicDNSSuffix: "tailc79e49.ts.net",
          MagicDNSEnabled: true,
        },
      }),
      JSON.stringify({
        Services: {
          "svc:mend-preview": {
            TCP: { "20001": { HTTPS: true }, "20002": { HTTP: true } },
            Web: {
              "mend-preview.tailc79e49.ts.net:20001": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3130" } },
              },
              "mend-preview.tailc79e49.ts.net:20002": {
                Handlers: { "/": { Proxy: "https://localhost:3130/base" } },
              },
              "mend-preview.tailc79e49.ts.net:20003": {
                Handlers: {
                  "/": { Proxy: "3130" },
                  "/other": { Proxy: "http://127.0.0.1:9000" },
                },
              },
            },
            AllowFunnel: { "mend-preview.tailc79e49.ts.net:20002": true },
          },
        },
      }),
    );
    expect(facts?.magicDnsSuffix).toBe("tailc79e49.ts.net");
    expect(facts?.magicDns).toBe(true);
    expect(facts?.services?.get("svc:mend-preview")).toEqual([
      {
        origin: "https://mend-preview.tailc79e49.ts.net:20001",
        port: 20001,
        loopbackPort: 3130,
        upstream: "http://127.0.0.1:3130/",
        listener: "https",
        funnel: false,
      },
      {
        origin: "https://mend-preview.tailc79e49.ts.net:20002",
        port: 20002,
        loopbackPort: 3130,
        upstream: "https://localhost:3130/base",
        listener: "http",
        funnel: true,
      },
      {
        origin: "https://mend-preview.tailc79e49.ts.net:20003",
        port: 20003,
        loopbackPort: 3130,
        upstream: null,
        listener: null,
        funnel: false,
      },
    ]);
  });

  it("knows no Service when tailscale serve status was not read", () => {
    expect(tailscaleFactsOf(TAILSCALE_STATUS, "")?.services).toBeNull();
  });

  it("is nothing when the output is not Tailscale's", () => {
    expect(tailscaleFactsOf("", "")).toBeNull();
    expect(tailscaleFactsOf("not json", "")).toBeNull();
  });
});

describe("which Docker Mend runs in", () => {
  const ENGINES: ReadonlyArray<DockerEngine> = [
    {
      context: "desktop-linux",
      what: "Docker Desktop",
      socket: "/Users/a/.docker/run/docker.sock",
      current: true,
      mend: "none",
    },
    {
      context: "orbstack",
      what: "OrbStack",
      socket: "/Users/a/.orbstack/run/docker.sock",
      current: false,
      mend: "running",
    },
    {
      context: "colima",
      what: "colima",
      socket: "/Users/a/.colima/default/docker.sock",
      current: false,
      mend: "volumes",
    },
  ];

  const ask = async (answers: ReadonlyArray<string>, preferred: string | undefined) => {
    const queue = [...answers];
    const lines: Array<string> = [];
    const picked = await chooseDockerEngine(
      {
        write: (line) => lines.push(line),
        ask: async (prompt) => {
          const given = queue.shift();
          lines.push(`${prompt}${given ?? "^D"}`);
          return given ?? null;
        },
      },
      ENGINES,
      preferred,
    );
    return { picked, lines };
  };

  it("notes what each is, its socket and what of Mend's is there; Enter takes the current one", async () => {
    const { picked, lines } = await ask([""], "desktop-linux");
    expect(picked).toBe("desktop-linux");
    expect(lines).toContain("Which Docker should Mend run in?");
    expect(lines).toContain(
      "  1. desktop-linux (the current context) · Docker Desktop · socket /Users/a/.docker/run/docker.sock · nothing of Mend's here yet",
    );
    expect(lines).toContain(
      "  2. orbstack · OrbStack · socket /Users/a/.orbstack/run/docker.sock · a Mend server runs here",
    );
    expect(lines).toContain(
      "  3. colima · colima · socket /Users/a/.colima/default/docker.sock · Mend volumes from an earlier install are here",
    );
    expect(lines.at(-1)).toBe("  1-3 [1]: ");
  });

  it("takes another by number, and stops on Ctrl+D", async () => {
    expect((await ask(["2"], "desktop-linux")).picked).toBe("orbstack");
    expect((await ask([""], "colima")).lines.at(-1)).toBe("  1-3 [3]: ");
    expect((await ask([], "desktop-linux")).picked).toBeNull();
  });
});

/** The leftovers question with scripted answers; every prompt and line is kept, answers echoed. */
const askLeftovers = async (answers: ReadonlyArray<string>, leftovers: ServerLeftovers) => {
  const queue = [...answers];
  const lines: Array<string> = [];
  const remove = await offerLeftoverRemoval(
    {
      write: (line) => lines.push(line),
      ask: async (prompt) => {
        const given = queue.shift();
        lines.push(`${prompt}${given ?? "^D"}`);
        return given ?? null;
      },
    },
    leftovers,
  );
  return { remove, lines };
};

describe("an earlier install's leftovers", () => {
  const ask = askLeftovers;
  const NETWORK: ServerLeftovers = {
    dockerContext: "orbstack",
    containers: [],
    networks: ["mend_default"],
    volumes: [],
  };

  it("names what it found, and Enter keeps it", async () => {
    const { remove, lines } = await ask([""], NETWORK);
    expect(remove).toBe(false);
    expect(lines).toEqual([
      "",
      "Docker context orbstack holds what an earlier Mend install left, and no installation owns it:",
      "  network mend_default",
      "Setup does not install beside it.",
      "Remove it now? [y/N] ",
    ]);
  });

  it("says plainly that removing volumes deletes their data; only a yes removes, and Ctrl+D stops", async () => {
    const leftovers: ServerLeftovers = {
      dockerContext: "orbstack",
      containers: ["mend-mend-1"],
      networks: ["mend_default"],
      volumes: ["mend-control", "mend_mend-postgres"],
    };
    const { remove, lines } = await ask(["y"], leftovers);
    expect(remove).toBe(true);
    expect(lines.slice(1, -1)).toEqual([
      "Docker context orbstack holds what an earlier Mend install left, and no installation owns them:",
      "  container mend-mend-1",
      "  network mend_default",
      "  2 volumes (mend-control, mend_mend-postgres)",
      "The volumes may hold that install's data (its database, repositories and captures). Removing them deletes that data for good. To keep it, put that install's Mend config directory (identity.env and generations) back where it was and run mend server setup: setup takes up the volumes its identity owns.",
      "Setup does not install beside them.",
    ]);
    expect((await ask(["n"], leftovers)).remove).toBe(false);
    expect((await ask([], leftovers)).remove).toBeNull();
  });
});

describe("remote endpoint flags round-trip", () => {
  it("adds, changes and removes saved endpoints", () => {
    const enabled = resolveSetupSettings(BOX, [
      "--session-endpoint-url",
      "https://mend.example.net:8443",
      "--blob-store-public-url",
      "https://mend.example.net:10000",
    ]);
    if (enabled.remoteEndpoints === undefined)
      throw new Error("Expected the paired endpoint flags to enable remote endpoints");
    const saved = { ...BOX, remoteEndpoints: enabled.remoteEndpoints };
    for (const [before, target] of [
      [BOX, enabled],
      [saved, settings(BOX)],
      [
        saved,
        {
          ...enabled,
          remoteEndpoints: {
            sessionUrl: "https://channel.example.net",
            blobUrl: "https://bucket.example.net",
            sessionPort: 23106,
            blobPort: 23900,
          },
        },
      ],
    ] as const) {
      expect(
        sameSettings(resolveSetupSettings(before, flagsFor(settings(before), target)), target),
      ).toBe(true);
    }
  });
});

const BOAT_DEPLOYMENT = "1a2b3c4d-0000-4000-8000-00000000abcd";
const REMOTE = {
  sessionUrl: "https://mend.example.com:8443",
  blobUrl: "https://mend.example.com:10000",
  sessionPort: 13106,
  blobPort: 13900,
};
const BOAT_SET_UP = {
  remoteEndpoints: REMOTE,
  boat: { deploymentId: BOAT_DEPLOYMENT, resources: true },
};

describe("where sessions run", () => {
  it("sets Boat up when it is picked: the two public addresses and resources, never a key", async () => {
    // change · where sessions run (6th on loopback: reach, t3, mirrors, tenancy, origins, runtime) ·
    // Boat (2) · two addresses · resources: yes · nothing else · apply
    const { outcome, transcript } = await converse(
      [
        "2",
        "6",
        "2",
        "https://mend.example.com:8443",
        "https://mend.example.com:10000",
        "",
        "",
        "",
      ],
      LOCAL_SAVED,
      observe({ tailscale: async () => null }),
    );
    expect(outcome, transcript).toMatchObject({ _tag: "apply" });
    const flags = flagsOf(outcome);
    expect(flags).toEqual(
      expect.arrayContaining([
        "--session-runtime",
        "boat",
        "--session-endpoint-url",
        "https://mend.example.com:8443",
        "--blob-store-public-url",
        "https://mend.example.com:10000",
      ]),
    );
    expect(flags).not.toContain("--boat-api-key-stdin");
    expect(resolveSetupSettings(LOCAL_SAVED, flags)).toMatchObject({
      sessionRuntime: "boat",
      boat: { resources: true },
      remoteEndpoints: REMOTE,
    });
    expect(transcript).toContain("No Boat key is asked for here");
    expect(transcript).toContain("Settings, Organization, Boat, or with mend boat connect");
    expect(transcript).not.toContain("API key");
  });

  it("keeps Docker by default, and turns Boat's resources off when asked", async () => {
    const docker = await converse(["", "", ""], null, observe({ tailscale: async () => null }));
    expect(flagsOf(docker.outcome)).not.toContain("--session-runtime");
    const noResources = await converse(
      [
        "2",
        "6",
        "2",
        "https://mend.example.com:8443",
        "mend.example.com:10000",
        "https://mend.example.com:10000",
        "n",
        "",
        "",
      ],
      LOCAL_SAVED,
      observe({ tailscale: async () => null }),
    );
    expect(noResources.transcript).toContain("An https:// origin with no path");
    const flags = flagsOf(noResources.outcome);
    expect(flags).toContain("--no-boat-resources");
    expect(resolveSetupSettings(LOCAL_SAVED, flags).boat).toEqual({ resources: false });
  });

  it("offers both once Boat is set up: each organization chooses, new ones start on Docker", async () => {
    const saved = { ...BOX, ...BOAT_SET_UP };
    const { outcome, transcript } = await converse(["2", "8", "3", "", ""], saved);
    expect(outcome, transcript).toMatchObject({ _tag: "apply" });
    const flags = flagsOf(outcome);
    expect(flags).toEqual(["--session-runtimes", "docker,boat"]);
    expect(resolveSetupSettings(saved, flags)).toMatchObject({
      sessionRuntime: "docker",
      sessionRuntimes: ["docker", "boat"],
    });
    expect(transcript).toContain("Where can sessions run?");
    expect(transcript).toContain("Owners choose in Organization settings");
  });

  it("goes back to one runtime from both, and starts new organizations on Boat when asked", async () => {
    const both = {
      ...BOX,
      ...BOAT_SET_UP,
      sessionRuntime: "docker" as const,
      sessionRuntimes: ["docker", "boat"] as const,
    };
    const onlyBoat = await converse(["2", "8", "2", "", ""], both);
    expect(flagsOf(onlyBoat.outcome)).toEqual([
      "--session-runtimes",
      "boat",
      "--session-runtime",
      "boat",
    ]);
    expect(resolveSetupSettings(both, flagsOf(onlyBoat.outcome))).toMatchObject({
      sessionRuntime: "boat",
      sessionRuntimes: ["boat"],
    });
    const boatFirst = await converse(["2", "8", "4", "", ""], both);
    expect(flagsOf(boatFirst.outcome)).toEqual(["--session-runtime", "boat"]);
  });

  it("keeps a saved host-vm offer it has no answer for when Enter takes the current one", async () => {
    // change · where sessions run (8) · Enter · nothing else · apply
    const hostVmOnly = {
      ...BOX,
      sessionRuntime: "host-vm" as const,
      sessionRuntimes: ["host-vm"] as const,
    };
    const alone = await converse(["2", "8", "", "", ""], hostVmOnly);
    expect(flagsOf(alone.outcome), alone.transcript).toEqual([]);
    expect(alone.transcript).toContain("  1. As it is · this server's KVM");
    expect(alone.transcript).toContain(
      "Nothing changes: setup checks this install and starts it as it is.",
    );
    const dockerFirst = {
      ...BOX,
      sessionRuntime: "docker" as const,
      sessionRuntimes: ["docker", "host-vm"] as const,
    };
    const both = await converse(["2", "8", "", "", ""], dockerFirst);
    expect(flagsOf(both.outcome), both.transcript).toEqual([]);
    expect(both.transcript).toContain(
      "  1. As it is · Docker or this server's KVM, each organization chooses (new organizations: Docker)",
    );
    expect(both.transcript).toContain(
      "Nothing changes: setup checks this install and starts it as it is.",
    );
    // Picking the host-vm answer still moves new organizations to host-vm.
    const moved = await converse(["2", "8", "6", "", ""], dockerFirst);
    expect(flagsOf(moved.outcome)).toEqual(["--session-runtime", "host-vm"]);
  });

  it("changes nothing when Enter takes the host-vm answer a server runs", async () => {
    const hostVmFirst = {
      ...BOX,
      sessionRuntime: "host-vm" as const,
      sessionRuntimes: ["docker", "host-vm"] as const,
    };
    const { outcome, transcript } = await converse(["2", "8", "", "", ""], hostVmFirst);
    expect(flagsOf(outcome), transcript).toEqual([]);
    expect(transcript).not.toContain("As it is");
  });

  it("declares the offered runtimes and the default with flags, keeping --session-runtime", () => {
    const saved = { ...BOX, ...BOAT_SET_UP };
    // A server set up the old way stays that way: one runtime, no list.
    expect(resolveSetupSettings(saved, ["--session-runtime", "boat"])).toMatchObject({
      sessionRuntime: "boat",
    });
    expect(
      resolveSetupSettings(saved, ["--session-runtime", "boat"]).sessionRuntimes,
    ).toBeUndefined();
    // A list keeps the saved default it holds and takes its first otherwise.
    expect(
      resolveSetupSettings({ ...saved, sessionRuntime: "boat" }, [
        "--session-runtimes",
        "docker,boat",
      ]),
    ).toMatchObject({ sessionRuntime: "boat", sessionRuntimes: ["docker", "boat"] });
    expect(
      resolveSetupSettings({ ...saved, sessionRuntime: "docker" }, ["--session-runtimes", "boat"]),
    ).toMatchObject({ sessionRuntime: "boat", sessionRuntimes: ["boat"] });
    const both = {
      ...saved,
      sessionRuntime: "docker" as const,
      sessionRuntimes: ["docker", "boat"] as const,
    };
    expect(resolveSetupSettings(both, ["--session-runtime", "boat"])).toMatchObject({
      sessionRuntime: "boat",
      sessionRuntimes: ["docker", "boat"],
    });
    expect(() =>
      resolveSetupSettings({ ...both, sessionRuntimes: ["docker"] }, ["--session-runtime", "boat"]),
    ).toThrow(/does not offer \(docker\)\. Offer it with --session-runtimes docker,boat/);
    expect(() => resolveSetupSettings(saved, ["--session-runtimes", "docker,vm"])).toThrow(
      /among docker, host-vm and boat/,
    );
  });

  it("turns Boat on when it is offered, and needs the two public addresses for it", () => {
    expect(() => resolveSetupSettings(BOX, ["--session-runtimes", "docker,boat"])).toThrow(
      /two public HTTPS addresses/,
    );
    expect(
      resolveSetupSettings({ ...BOX, remoteEndpoints: REMOTE }, [
        "--session-runtimes",
        "docker,boat",
      ]).boat,
    ).toEqual({ resources: true });
    expect(resolveSetupSettings(BOX, ["--session-runtimes", "docker"])).toMatchObject({
      sessionRuntime: "docker",
      sessionRuntimes: ["docker"],
    });
  });

  it("records an explicit Boat choice once Boat is set up", () => {
    const saved = { ...BOX, ...BOAT_SET_UP };
    expect(resolveSetupSettings(saved, ["--session-runtime", "boat"]).sessionRuntime).toBe("boat");
    expect(resolveSetupSettings(saved, []).boat).toEqual(BOAT_SET_UP.boat);
  });

  it("turns Boat on with no key, refuses it without the two public addresses, and names the VMs itself", () => {
    expect(() => resolveSetupSettings(BOX, ["--session-runtime", "boat"])).toThrow(
      /two public HTTPS addresses/,
    );
    expect(
      resolveSetupSettings({ ...BOX, remoteEndpoints: REMOTE }, ["--session-runtime", "boat"]),
    ).toMatchObject({ sessionRuntime: "boat", boat: { resources: true } });
    expect(() =>
      resolveSetupSettings(BOX, ["--boat-deployment-id", BOAT_DEPLOYMENT, "--boat-api-key-stdin"]),
    ).toThrow(/two public HTTPS addresses/);
    // No name given: setup derives one from the install's identity when it writes server.env.
    expect(
      resolveSetupSettings({ ...BOX, remoteEndpoints: REMOTE }, ["--boat-api-key-stdin"]).boat,
    ).toEqual({ resources: true });
    expect(
      resolveSetupSettings({ ...BOX, remoteEndpoints: REMOTE }, [
        "--boat-deployment-id",
        BOAT_DEPLOYMENT,
      ]).boat,
    ).toEqual({ deploymentId: BOAT_DEPLOYMENT, resources: true });
    expect(
      resolveSetupSettings({ ...BOX, remoteEndpoints: REMOTE }, [
        "--boat-deployment-id",
        BOAT_DEPLOYMENT,
        "--boat-api-key-stdin",
        "--session-runtime",
        "boat",
      ]),
    ).toMatchObject({
      sessionRuntime: "boat",
      boat: { deploymentId: BOAT_DEPLOYMENT, resources: true },
    });
  });

  it("keeps Boat across reruns, turns resources off and on, and forgets it with --no-boat", () => {
    const saved = { ...BOX, ...BOAT_SET_UP };
    expect(resolveSetupSettings(saved, ["--no-boat-resources"]).boat).toEqual({
      deploymentId: BOAT_DEPLOYMENT,
      resources: false,
    });
    expect(
      resolveSetupSettings(
        { ...saved, boat: { deploymentId: BOAT_DEPLOYMENT, resources: false } },
        ["--boat-resources"],
      ).boat?.resources,
    ).toBe(true);
    expect(resolveSetupSettings(saved, ["--no-boat"]).boat).toBeUndefined();
    expect(() => resolveSetupSettings(saved, ["--no-boat", "--no-boat-resources"])).toThrow(
      /--no-boat contradicts/,
    );
    expect(() => resolveSetupSettings(BOX, ["--no-boat-resources"])).toThrow(
      /two public HTTPS addresses/,
    );
    // Without Boat, nothing says sessions run on it: Docker takes its place.
    const off = resolveSetupSettings({ ...saved, sessionRuntime: "boat" }, ["--no-boat"]);
    expect([off.sessionRuntime, off.sessionRuntimes, off.boat]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      resolveSetupSettings(
        { ...saved, sessionRuntime: "boat", sessionRuntimes: ["boat", "docker"] },
        ["--no-boat"],
      ),
    ).toMatchObject({ sessionRuntime: "docker", sessionRuntimes: ["docker"] });
    expect(() => resolveSetupSettings(saved, ["--no-boat", "--session-runtime", "boat"])).toThrow(
      /--no-boat takes Boat away/,
    );
    expect(() =>
      resolveSetupSettings(saved, ["--boat-api-key-stdin", "--no-boat-api-key"]),
    ).toThrow(/contradict each other/);
    expect(() => resolveSetupSettings(saved, ["--boat-organization", " spaced"])).toThrow(
      /--boat-organization is the id or name/,
    );
    expect(() =>
      resolveSetupSettings(saved, [
        "--boat-api-key-stdin",
        "--docker-hub-username",
        "someone",
        "--docker-hub-token-stdin",
        "--docker-hub-public-only",
      ]),
    ).toThrow(/both read standard input/);
    expect(() => resolveSetupSettings(saved, ["--boat-deployment-id", "-bad id"])).toThrow(
      /--boat-deployment-id/,
    );
  });

  it("keeps the choice without flags, changes it back explicitly, and rejects unknown values", () => {
    const saved = { ...BOX, sessionRuntime: "boat" as const };
    expect(resolveSetupSettings(saved, []).sessionRuntime).toBe("boat");
    expect(resolveSetupSettings(saved, ["--session-runtime", "docker"]).sessionRuntime).toBe(
      "docker",
    );
    expect(() => resolveSetupSettings(saved, ["--session-runtime", "auto"])).toThrow(
      /docker.*boat/,
    );
  });
});
