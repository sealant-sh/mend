import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";

import {
  DeploymentConfig,
  resolveDeploymentConfig,
  resolveExecutorTransport,
} from "../src/deployment.ts";

/** The deployment layer built over `env`: its error, when it fails, and whether a defect did. */
const buildDeployment = async (env: Record<string, string>) => {
  const exit = await Effect.runPromiseExit(
    Effect.asVoid(Effect.service(DeploymentConfig)).pipe(
      Effect.provide(
        DeploymentConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        ),
      ),
    ),
  );
  if (!Exit.isFailure(exit)) return { failed: false, died: false, error: undefined };
  const error = Cause.findErrorOption(exit.cause);
  return {
    failed: true,
    died: Cause.hasDies(exit.cause),
    error: error._tag === "Some" ? error.value : undefined,
  };
};

describe("resolveDeploymentConfig", () => {
  it("offers the one runtime a server set up before organizations chose names, and refuses unknown choices", () => {
    for (const runtime of ["docker", "host-vm", "boat"] as const) {
      expect(resolveDeploymentConfig({ MEND_SESSION_RUNTIME: runtime }).sessionRuntimes).toEqual({
        offered: [runtime],
        default: runtime,
      });
    }
    expect(() => resolveDeploymentConfig({ MEND_SESSION_RUNTIME: "auto" })).toThrow(
      'MEND_SESSION_RUNTIME must be "docker", "host-vm" or "boat".',
    );
  });
  it("offers the listed runtimes with the default the operator names, else the first", () => {
    expect(
      resolveDeploymentConfig({ MEND_SESSION_RUNTIMES: "docker, boat" }).sessionRuntimes,
    ).toEqual({ offered: ["docker", "boat"], default: "docker" });
    expect(
      resolveDeploymentConfig({
        MEND_SESSION_RUNTIMES: "docker,boat",
        MEND_SESSION_RUNTIME: "boat",
      }).sessionRuntimes,
    ).toEqual({ offered: ["docker", "boat"], default: "boat" });
    expect(resolveDeploymentConfig({ MEND_SESSION_RUNTIMES: "boat,boat" }).sessionRuntimes).toEqual(
      { offered: ["boat"], default: "boat" },
    );
    expect(
      resolveDeploymentConfig({
        MEND_SESSION_RUNTIMES: "docker, host-vm,boat",
        MEND_SESSION_RUNTIME: "host-vm",
      }).sessionRuntimes,
    ).toEqual({ offered: ["docker", "host-vm", "boat"], default: "host-vm" });
  });
  it("refuses a list it cannot read and a default the list does not offer", () => {
    expect(() => resolveDeploymentConfig({ MEND_SESSION_RUNTIMES: "docker,vm" })).toThrow(
      'MEND_SESSION_RUNTIMES must list one or more of "docker", "host-vm" and "boat", separated by commas, got "docker,vm".',
    );
    expect(() => resolveDeploymentConfig({ MEND_SESSION_RUNTIMES: " , " })).toThrow(
      /MEND_SESSION_RUNTIMES/,
    );
    expect(() =>
      resolveDeploymentConfig({ MEND_SESSION_RUNTIMES: "docker", MEND_SESSION_RUNTIME: "boat" }),
    ).toThrow(/does not offer/);
  });
  it("keeps sealant selection on unconfigured Kubernetes and respects explicit choices", () => {
    for (const runtime of [undefined, "", "  "]) {
      expect(
        resolveDeploymentConfig({
          MEND_DEPLOYMENT_MODE: "kubernetes",
          MEND_SESSION_RUNTIME: runtime,
        }).sessionRuntimes,
      ).toBeNull();
    }
    for (const runtime of ["docker", "host-vm", "boat"] as const) {
      expect(
        resolveDeploymentConfig({
          MEND_DEPLOYMENT_MODE: "kubernetes",
          MEND_SESSION_RUNTIME: runtime,
        }).sessionRuntimes,
      ).toEqual({ offered: [runtime], default: runtime });
    }
  });
  it("defaults to local with no endpoint", () => {
    expect(resolveDeploymentConfig({})).toEqual({
      mode: "local",
      sessionRuntimes: { offered: ["docker"], default: "docker" },
      sessionEndpoint: undefined,
      sessionStore: "captured",
    });
    expect(resolveDeploymentConfig({ MEND_DEPLOYMENT_MODE: "local" }).mode).toBe("local");
  });

  it("accepts an optional endpoint in local mode", () => {
    expect(
      resolveDeploymentConfig({
        MEND_SESSION_ENDPOINT_LISTEN: "0.0.0.0:3106",
        MEND_SESSION_ENDPOINT_URL: "http://mend-session.mend.svc:3106/",
      }),
    ).toEqual({
      mode: "local",
      sessionRuntimes: { offered: ["docker"], default: "docker" },
      sessionStore: "captured",
      sessionEndpoint: { listen: "0.0.0.0:3106", url: "http://mend-session.mend.svc:3106" },
    });
  });

  it("allows kubernetes mode without an endpoint (web tier; the engine enforces it) and validates the pieces", () => {
    expect(resolveDeploymentConfig({ MEND_DEPLOYMENT_MODE: "kubernetes" })).toEqual({
      mode: "kubernetes",
      sessionRuntimes: null,
      sessionEndpoint: undefined,
      sessionStore: "captured",
    });
    expect(() =>
      resolveDeploymentConfig({
        MEND_DEPLOYMENT_MODE: "kubernetes",
        MEND_SESSION_ENDPOINT_LISTEN: "nope",
      }),
    ).toThrow(/host:port/);
    expect(() =>
      resolveDeploymentConfig({
        MEND_DEPLOYMENT_MODE: "kubernetes",
        MEND_SESSION_ENDPOINT_LISTEN: "0.0.0.0:3106",
      }),
    ).toThrow(/MEND_SESSION_ENDPOINT_URL/);
    expect(() =>
      resolveDeploymentConfig({
        MEND_DEPLOYMENT_MODE: "kubernetes",
        MEND_SESSION_ENDPOINT_LISTEN: "0.0.0.0:3106",
        MEND_SESSION_ENDPOINT_URL: "ftp://x",
      }),
    ).toThrow(/http/);
    expect(() => resolveDeploymentConfig({ MEND_DEPLOYMENT_MODE: "cloud" })).toThrow(/local/);
  });

  it("requires TLS cert and key together and https when set", () => {
    const base = {
      MEND_SESSION_ENDPOINT_LISTEN: "0.0.0.0:3106",
      MEND_SESSION_ENDPOINT_URL: "https://mend:3106",
    };
    expect(() =>
      resolveDeploymentConfig({ ...base, MEND_SESSION_ENDPOINT_TLS_CERT: "/c" }),
    ).toThrow(/together/);
    expect(() =>
      resolveDeploymentConfig({
        ...base,
        MEND_SESSION_ENDPOINT_URL: "http://mend:3106",
        MEND_SESSION_ENDPOINT_TLS_CERT: "/c",
        MEND_SESSION_ENDPOINT_TLS_KEY: "/k",
      }),
    ).toThrow(/https/);
    expect(
      resolveDeploymentConfig({
        ...base,
        MEND_SESSION_ENDPOINT_TLS_CERT: "/c",
        MEND_SESSION_ENDPOINT_TLS_KEY: "/k",
      }).sessionEndpoint?.tls,
    ).toEqual({ certPath: "/c", keyPath: "/k" });
  });

  it("reads the session store kind, defaulting to captured; the deprecated colocated store is still selectable", () => {
    expect(resolveDeploymentConfig({ MEND_SESSION_STORE: "" }).sessionStore).toBe("captured");
    expect(resolveDeploymentConfig({ MEND_SESSION_STORE: "colocated" }).sessionStore).toBe(
      "colocated",
    );
    expect(
      resolveDeploymentConfig({ MEND_SESSION_STORE: "captured", MEND_DEPLOYMENT_MODE: "local" }),
    ).toEqual({
      mode: "local",
      sessionRuntimes: { offered: ["docker"], default: "docker" },
      sessionEndpoint: undefined,
      sessionStore: "captured",
    });
    expect(() => resolveDeploymentConfig({ MEND_SESSION_STORE: "remote" })).toThrow(
      /MEND_SESSION_STORE/,
    );
  });

  it("reads the executor transport statement, and only a statement", () => {
    const files: Record<string, string> = {
      "/ca/channel.pem": "-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n",
      "/ca/empty.pem": "",
    };
    const read = (file: string) => {
      const content = files[file];
      if (content === undefined) throw new Error(`ENOENT: ${file}`);
      return content;
    };
    expect(resolveExecutorTransport({}, read)).toEqual({
      plaintext: false,
      channelCaPem: undefined,
      objectCaPem: undefined,
    });
    expect(resolveExecutorTransport({ MEND_EXECUTOR_NETWORK: "private" }, read).plaintext).toBe(
      true,
    );
    expect(() => resolveExecutorTransport({ MEND_EXECUTOR_NETWORK: "yes" }, read)).toThrow(
      /MEND_EXECUTOR_NETWORK/,
    );
    expect(
      resolveExecutorTransport({ MEND_SESSION_ENDPOINT_CA_FILE: "/ca/channel.pem" }, read)
        .channelCaPem,
    ).toBe(files["/ca/channel.pem"]);
    expect(() =>
      resolveExecutorTransport({ MEND_BLOB_STORE_CA_FILE: "/ca/missing.pem" }, read),
    ).toThrow(/could not be read/);
    expect(() =>
      resolveExecutorTransport({ MEND_BLOB_STORE_CA_FILE: "/ca/empty.pem" }, read),
    ).toThrow(/no PEM certificate/);
  });
});

describe("DeploymentConfig.layer", () => {
  it("fails with a typed error, never a defect, on a contradictory configuration", async () => {
    const built = await buildDeployment({ MEND_DEPLOYMENT_MODE: "cloud" });
    expect(built.failed).toBe(true);
    expect(built.died).toBe(false);
    expect(built.error?._tag).toBe("DeploymentConfigError");
    expect(built.error?.message).toMatch(/MEND_DEPLOYMENT_MODE/);
  });

  it("fails with a typed error, never a defect, when a CA file cannot be read", async () => {
    const built = await buildDeployment({
      MEND_SESSION_ENDPOINT_CA_FILE: `/nonexistent-mend-ca-${process.pid}.pem`,
    });
    expect(built.failed).toBe(true);
    expect(built.died).toBe(false);
    expect(built.error?._tag).toBe("DeploymentConfigError");
    expect(built.error?.message).toMatch(/could not be read/);
  });

  it("builds from an empty environment", async () => {
    expect(await buildDeployment({})).toEqual({ failed: false, died: false, error: undefined });
  });
});
