import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const composeDirectory = path.join(root, "deploy/docker");
const composeFixtureDirectory = path.join(root, "apps/cli/test-fixtures/docker");

const renderCompose = (file = path.join(composeDirectory, "compose.v2.yaml"), before = []) => {
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      path.dirname(file),
      ...[...before, file].flatMap((each) => ["-f", each]),
      "config",
      "--format",
      "json",
    ],
    {
      cwd: composeDirectory,
      encoding: "utf8",
      env: {
        ...process.env,
        MEND_IMAGE_REPOSITORY: "example.invalid/mend",
        MEND_VERSION: "1.2.3",
        APP_URL: "http://localhost:43105",
        MEND_PORT: "43105",
        MEND_SSH_PORT: "42222",
        MEND_POSTGRES_ADMIN_PASSWORD: "a".repeat(64),
        MEND_DB_PASSWORD: "b".repeat(64),
        SEALANT_DB_PASSWORD: "c".repeat(64),
        BETTER_AUTH_SECRET: "e".repeat(64),
        WORKSPACE_SSH_GATEWAY_TOKEN: "f".repeat(64),
        SEALANT_SERVICE_KEY: `slt_svc_${"1".repeat(64)}`,
        SEALANT_CREDENTIALS_KEY: "MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
        MEND_STORE_VOLUME_NAME: "mend-test-store",
        MEND_CONTROL_VOLUME_NAME: "mend-test-control",
        MEND_GARAGE_VOLUME_NAME: "mend-test-garage",
        MEND_VM_IMAGES_VOLUME_NAME: "mend-test-vm-images",
        MEND_VM_DATA_VOLUME_NAME: "mend-test-vm-data",
        MEND_GARAGE_RPC_SECRET: "0".repeat(64),
        MEND_GARAGE_ADMIN_TOKEN: "1".repeat(64),
        MEND_GARAGE_KEY_ID: "GK000000000000000000000000",
        MEND_GARAGE_KEY_SECRET: "2".repeat(64),
        MEND_NPM_MIRROR_MAX_SIZE: "10g",
        MEND_DOCKER_MIRROR_MAX_SIZE: "20g",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test("the rendered deployment has Mend, official Postgres and the Garage bucket", () => {
  const compose = renderCompose();
  assert.deepEqual(Object.keys(compose.services).toSorted(), ["garage", "mend", "postgres"]);
  assert.equal(compose.services.mend.image, "example.invalid/mend:1.2.3");
  assert.equal(compose.services.postgres.image, "postgres:17-alpine");
  assert.equal(compose.services.garage.image, "dxflrs/garage:v2.4.1");
  // Garage publishes nothing; Mend reaches it on the Compose network, and each workspace reaches
  // both on its own network, where sealant joins them under their aliases.
  assert.equal(compose.services.garage.ports, undefined);
  const mend = compose.services.mend.environment;
  assert.equal(mend.MEND_BLOB_STORE, "s3://mend?endpoint=http://garage:3900&region=garage");
  assert.equal(mend.MEND_BLOB_STORE_PUBLIC_URL, "http://garage:3900");
  assert.equal(mend.MEND_SESSION_ENDPOINT_URL, "http://mend:3106");
  assert.equal(mend.MEND_SESSION_ENDPOINT_LISTEN, "0.0.0.0:3106");
  assert.equal(mend.AWS_ACCESS_KEY_ID, "GK000000000000000000000000");
  assert.equal(mend.SEALANT_DOCKER_WORKSPACE_NETWORK, undefined);
  assert.equal(mend.MEND_SESSION_STORE, undefined);
  assert.equal(compose.services.garage.environment.GARAGE_RPC_SECRET, "0".repeat(64));
  assert.match(compose.configs["garage-config"].content, /replication_factor = 1/);

  const published = compose.services.mend.ports;
  assert.deepEqual(
    published.map((port) => [port.host_ip, Number(port.published), Number(port.target)]),
    [
      ["127.0.0.1", 43105, 3105],
      ["127.0.0.1", 42222, 2222],
    ],
  );
});

test("each workspace gets a network of its own, which Mend and Garage join, never mend_default", () => {
  const compose = renderCompose();
  const mend = compose.services.mend.environment;
  assert.equal(mend.SEALANT_DOCKER_WORKSPACE_NETWORK, undefined);
  assert.ok(!Object.values(mend).includes("mend_default"));
  assert.equal(mend.SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS, "10.233.0.0/16");
  // Nothing of the Compose network joins a workspace's: Mend and Garage are reached through the
  // executor's own sockets (capture.sock, session.sock), never over a network.
  assert.equal(mend.SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS, undefined);
  // The guard's settings reach the bundle under Mend's names, empty by default; the supervisor
  // hands the worker only what is set.
  assert.equal(mend.MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS, "");
  assert.equal(mend.MEND_HOST_PUBLIC_IPS, "");
  assert.equal(mend.SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS, undefined);
  assert.equal(mend.SEALANT_HOST_PUBLIC_IPS, undefined);

  const mirrors = renderCompose(path.join(composeDirectory, "compose.mirrors.yaml"), [
    path.join(composeDirectory, "compose.v2.yaml"),
  ]);
  assert.equal(
    mirrors.services.mend.environment.SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS,
    "mend-npm-mirror:npm-mirror,mend-docker-mirror:docker-mirror",
  );
  assert.equal(mirrors.services["npm-mirror"].container_name, "mend-npm-mirror");
  assert.equal(mirrors.services["docker-mirror"].container_name, "mend-docker-mirror");
});

test("the root Compose entry point uses the same deployment and project name", () => {
  const compose = renderCompose(path.join(root, "compose.yaml"));
  assert.equal(compose.name, "mend");
  assert.deepEqual(Object.keys(compose.services).toSorted(), ["garage", "mend", "postgres"]);
  assert.equal(compose.services.mend.image, "example.invalid/mend:1.2.3");
});

test("named-volume lowering and persistence paths stay aligned", () => {
  const compose = renderCompose();
  const mend = compose.services.mend;
  assert.deepEqual(JSON.parse(mend.environment.SEALANT_DOCKER_VOLUME_MAPPINGS), [
    { logicalRoot: "/var/lib/mend/store", volumeName: "mend-test-store" },
    { logicalRoot: "/run/sealant/sockets", volumeName: "mend-test-control" },
  ]);
  assert.equal(mend.environment.SEALANT_MOUNT_ALLOWED_STORE_ROOTS, "/var/lib/mend/store");
  assert.equal(compose.volumes["mend-store"].name, "mend-test-store");
  assert.equal(compose.volumes["mend-control"].name, "mend-test-control");
  assert.equal(compose.volumes["mend-garage"].name, "mend-test-garage");
  assert.equal(compose.volumes["mend-store"].external, true);
  assert.equal(compose.volumes["mend-control"].external, true);
  assert.equal(compose.volumes["mend-garage"].external, true);
  const garageMounts = new Map(
    compose.services.garage.volumes.map((volume) => [volume.target, volume.source]),
  );
  assert.equal(garageMounts.get("/var/lib/garage"), "mend-garage");

  const mounts = new Map(mend.volumes.map((volume) => [volume.target, volume.source]));
  assert.equal(mounts.get("/var/lib/mend/store"), "mend-store");
  assert.equal(mounts.get("/run/sealant/sockets"), "mend-control");
  assert.equal(mounts.get("/var/lib/mend/config"), "mend-config");
  assert.equal(mounts.get("/var/lib/mend/ssh"), "mend-ssh");
  assert.equal(mounts.has("/var/lib/rabbitmq"), false);
  assert.equal(mounts.has("/var/lib/registry"), false);
  assert.equal(compose.volumes["mend-rabbitmq"], undefined);
  assert.equal(compose.volumes["mend-registry"], undefined);
});

test("only the host VM overlay maps and mounts the host VM runtime's volumes", () => {
  // A released Mend image checks the mappings hold exactly two entries, so compose.v2.yaml alone,
  // what every Docker-only install runs, never names the VM roots.
  const docker = renderCompose();
  assert.equal(
    JSON.parse(docker.services.mend.environment.SEALANT_DOCKER_VOLUME_MAPPINGS).length,
    2,
  );
  const dockerTargets = docker.services.mend.volumes.map((volume) => volume.target);
  assert.ok(!dockerTargets.includes("/var/lib/mend/vm-images"));
  assert.ok(!dockerTargets.includes("/var/lib/mend/vm-data"));
  assert.equal(docker.volumes["mend-vm-images"], undefined);
  assert.equal(docker.volumes["mend-vm-data"], undefined);

  const hostVm = renderCompose(path.join(composeDirectory, "compose.host-vm.yaml"), [
    path.join(composeDirectory, "compose.v2.yaml"),
  ]);
  const mend = hostVm.services.mend;
  assert.deepEqual(JSON.parse(mend.environment.SEALANT_DOCKER_VOLUME_MAPPINGS), [
    { logicalRoot: "/var/lib/mend/store", volumeName: "mend-test-store" },
    { logicalRoot: "/run/sealant/sockets", volumeName: "mend-test-control" },
    { logicalRoot: "/var/lib/mend/vm-images", volumeName: "mend-test-vm-images" },
    { logicalRoot: "/var/lib/mend/vm-data", volumeName: "mend-test-vm-data" },
  ]);
  // Compose's own volumes, named as the mapping names them, so sealant mounts the same disks.
  assert.equal(hostVm.volumes["mend-vm-images"].name, "mend-test-vm-images");
  assert.equal(hostVm.volumes["mend-vm-data"].name, "mend-test-vm-data");
  assert.equal(hostVm.volumes["mend-vm-images"].external, undefined);
  assert.equal(hostVm.volumes["mend-vm-data"].external, undefined);
  const mounts = new Map(mend.volumes.map((volume) => [volume.target, volume.source]));
  assert.equal(mounts.get("/var/lib/mend/vm-images"), "mend-vm-images");
  assert.equal(mounts.get("/var/lib/mend/vm-data"), "mend-vm-data");
  // The base file's mounts stay.
  assert.equal(mounts.get("/var/lib/mend/store"), "mend-store");
  assert.equal(mounts.get("/run/sealant/sockets"), "mend-control");
  assert.equal(mounts.get("/var/lib/mend/config"), "mend-config");
});

test("the setup contract keeps the VM roots to the host VM overlay", async () => {
  const contract = JSON.parse(
    await readFile(path.join(composeDirectory, "setup-contract.v2.json"), "utf8"),
  );
  assert.deepEqual(
    contract.dockerVolumeMappings.map((mapping) => mapping.logicalRoot),
    ["/var/lib/mend/store", "/run/sealant/sockets"],
  );
  assert.equal(contract.hostVm.composeOverlay, "compose.host-vm.yaml");
  assert.deepEqual(contract.hostVm.dockerVolumeMappings, [
    { logicalRoot: "/var/lib/mend/vm-images", volumeName: "mend-vm-images" },
    { logicalRoot: "/var/lib/mend/vm-data", volumeName: "mend-vm-data" },
  ]);
});

test("the bundle uses the catalog sealant version and declared digest images with its official migrator", async () => {
  // The catalog is the package version authority; do not ask the production pin reader or writer
  // to generate these expectations. Exact image payloads live in the Dockerfile ARG defaults.
  const { catalog } = parse(await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const sdk = catalog["@sealant/sdk"];
  assert.equal(typeof sdk, "string");
  const nextPrefix = "npm:@sealant/sdk-next@";
  const version = sdk.startsWith(nextPrefix) ? sdk.slice(nextPrefix.length) : sdk;
  assert.match(
    version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  );
  const prerelease = version.includes("-");
  assert.equal(sdk, prerelease ? `${nextPrefix}${version}` : version);
  assert.equal(
    catalog["@sealant/api-contracts"],
    prerelease ? `npm:@sealant/api-contracts-next@${version}` : version,
  );
  const [dockerfile, supervisor, contract, contractFixture, composeTemplate, composeFixture] =
    await Promise.all([
      readFile(path.join(root, "Dockerfile"), "utf8"),
      readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8"),
      readFile(path.join(composeDirectory, "setup-contract.v2.json"), "utf8").then(JSON.parse),
      readFile(path.join(composeFixtureDirectory, "setup-contract.v2.json"), "utf8").then(
        JSON.parse,
      ),
      readFile(path.join(composeDirectory, "compose.v2.yaml"), "utf8"),
      readFile(path.join(composeFixtureDirectory, "compose.v2.yaml"), "utf8"),
    ]);
  assert.equal(contract.sealantVersion, version);
  assert.equal(
    contract.bootstrap.sealantMigrations,
    `node /opt/sealant/api/dist/migrate.js from sealant-api ${version}`,
  );
  assert.ok(contract.captureStore.workspaceNetwork.includes(`Sealant ${version} runtime`));
  assert.deepEqual(contractFixture, contract);
  assert.equal(composeFixture, composeTemplate);
  assert.ok(composeTemplate.includes(`Sealant ${version} API`));
  assert.equal(contract.schemaVersion, 2);
  assert.deepEqual(contract.runtimeContainers, ["mend", "postgres", "garage"]);
  assert.equal(contract.captureStore.image, "dxflrs/garage:v2.4.1");
  assert.equal(contract.registry, undefined);
  assert.match(dockerfile, /MEND_VERSION=\$\{MEND_VERSION\}/);
  // Release builds use these defaults. Repository/channel/shape are independently checked here;
  // the registry tag-to-digest attestation remains the release pin check, not a shape assertion.
  const firstFrom = dockerfile.search(/^FROM /m);
  assert.ok(firstFrom >= 0);
  for (const [argument, repository, stage] of [
    ["SEALANT_API_IMAGE", "sealant-sh/sealant-api", "sealant-api"],
    ["SEALANT_WORKER_IMAGE", "sealant-sh/sealant-worker", "sealant-worker"],
    ["SEALANT_SSH_GATEWAY_IMAGE", "sealant-sh/sealant-ssh-gateway", "sealant-ssh-gateway"],
  ]) {
    const declarations = [...dockerfile.matchAll(new RegExp(`^ARG ${argument}=(.*)$`, "gm"))];
    assert.equal(declarations.length, 1, argument);
    const [declaration] = declarations;
    assert.ok(declaration.index < firstFrom, argument);
    const imageRepository = `${repository}${prerelease ? "-next" : ""}`;
    assert.match(
      declaration[1],
      new RegExp(`^ghcr\\.io/${imageRepository}@sha256:[0-9a-f]{64}$`),
      argument,
    );
    assert.equal(
      dockerfile.match(new RegExp(`^FROM \\$\\{${argument}\\} AS ${stage}$`, "gm"))?.length,
      1,
      stage,
    );
  }
  assert.equal(dockerfile.match(/^FROM .*sealant-sh\/sealant-/gm), null);
  const labels = [...dockerfile.matchAll(/dev\.sealant\.mend\.sealant-version="([^"]*)"/g)];
  assert.equal(labels.length, 1);
  assert.equal(labels[0][1], version);
  // The image lists every migration it carries, for `mend server upgrade --from-preview`.
  assert.match(dockerfile, /RUN node scripts\/mend-migrations\.mjs > \/app\/mend-migrations\.txt/);
  assert.match(dockerfile, /> \/app\/migrations\.txt/);
  assert.ok(supervisor.includes(`applying Sealant ${version} migrations`));
  assert.doesNotMatch(
    [dockerfile, supervisor, JSON.stringify(contract), composeTemplate].join("\n"),
    /0\.32\.0/,
  );
  assert.doesNotMatch(dockerfile, /FROM rabbitmq|zot-minimal|\/opt\/zot|rabbitmq-server/i);
  assert.doesNotMatch(supervisor, /RABBITMQ_URL|REGISTRY_/);
  // Both Mend processes run from bundles; the runtime image carries no workspace or node_modules.
  assert.match(supervisor, /\/app\/apps\/api\/dist\/main\.js/);
  assert.match(supervisor, /\/app\/apps\/web\/\.output\/front\.mjs/);
  assert.doesNotMatch(
    dockerfile,
    /src\/main\.ts|mend-production-dependencies|\/app\/node_modules \.\/node_modules/,
  );
  assert.match(supervisor, /\/opt\/sealant\/api\/dist\/migrate\.js/);
  assert.match(supervisor, /DRIZZLE_MIGRATIONS_DIR: "\/opt\/sealant\/api\/drizzle"/);
  assert.doesNotMatch(dockerfile, /Core-volume-mounts|COPY .*Core/);
});

test("the Sealant worker runs four launches at once unless the operator says otherwise", async () => {
  const [supervisor, { workerQueueEnvironment }] = await Promise.all([
    readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8"),
    import("./bundle-supervisor.mjs"),
  ]);
  assert.match(
    supervisor,
    /\.\.\.previewSealantdEnvironment\(process\.env\),\n\s+\.\.\.workerQueueEnvironment\(process\.env\),/,
  );
  assert.deepEqual(workerQueueEnvironment({}), { WORKSPACE_BUILD_QUEUE_PREFETCH: "4" });
  assert.deepEqual(workerQueueEnvironment({ WORKSPACE_BUILD_QUEUE_PREFETCH: " " }), {
    WORKSPACE_BUILD_QUEUE_PREFETCH: "4",
  });
  assert.deepEqual(workerQueueEnvironment({ WORKSPACE_BUILD_QUEUE_PREFETCH: "2" }), {
    WORKSPACE_BUILD_QUEUE_PREFETCH: "2",
  });
});

test("a preview sealantd image reaches only the Sealant worker, and a release adds nothing", async () => {
  const [dockerfile, supervisor, { previewSealantdEnvironment }] = await Promise.all([
    readFile(path.join(root, "Dockerfile"), "utf8"),
    readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8"),
    import("./bundle-supervisor.mjs"),
  ]);
  assert.match(dockerfile, /^ARG MEND_PREVIEW_SEALANTD_IMAGE=""$/m);
  assert.match(dockerfile, /MEND_PREVIEW_SEALANTD_IMAGE=\$\{MEND_PREVIEW_SEALANTD_IMAGE\}/);
  assert.equal(supervisor.match(/previewSealantdEnvironment\(process\.env\)/g)?.length, 1);
  assert.match(
    supervisor,
    /WORKSPACE_CONTROL_SOCKET_HOST_DIR: SOCKET_ROOT,\n\s+\.\.\.previewSealantdEnvironment\(process\.env\),/,
  );

  assert.deepEqual(previewSealantdEnvironment({}), {});
  assert.deepEqual(previewSealantdEnvironment({ MEND_PREVIEW_SEALANTD_IMAGE: "" }), {});
  assert.deepEqual(
    previewSealantdEnvironment({
      MEND_PREVIEW_SEALANTD_IMAGE: "  ",
      SEALANT_SEALANTD_RECOVERY_BOOT_IMAGES: "example.invalid/sealantd:dev",
    }),
    {},
  );

  const image = `ghcr.io/sealant-sh/mend-preview-sealantd@sha256:${"a".repeat(64)}`;
  assert.deepEqual(previewSealantdEnvironment({ MEND_PREVIEW_SEALANTD_IMAGE: image }), {
    SEALANT_SEALANTD_IMAGE: image,
    SEALANT_SEALANTD_RECOVERY_BOOT_IMAGES: image,
  });
  assert.deepEqual(
    previewSealantdEnvironment({
      MEND_PREVIEW_SEALANTD_IMAGE: image,
      SEALANT_SEALANTD_RECOVERY_BOOT_IMAGES: ` example.invalid/sealantd:dev ,,${image}`,
    }),
    {
      SEALANT_SEALANTD_IMAGE: image,
      SEALANT_SEALANTD_RECOVERY_BOOT_IMAGES: `example.invalid/sealantd:dev,${image}`,
    },
  );
});

test("one pinned guard image reaches the Sealant worker and the label setup preloads", async () => {
  const dockerfile = await readFile(path.join(root, "Dockerfile"), "utf8");
  const image = /^ARG MEND_NETWORK_GUARD_IMAGE=(\S+)$/m.exec(dockerfile)?.[1];
  // Pinned by digest: what setup preloads is exactly what every launch runs.
  assert.match(image ?? "", /^busybox:[0-9.]+@sha256:[0-9a-f]{64}$/);
  assert.match(
    dockerfile,
    /dev\.sealant\.mend\.network-guard-image="\$\{MEND_NETWORK_GUARD_IMAGE\}"/,
  );
  assert.match(dockerfile, /SEALANT_DOCKER_NETWORK_GUARD_IMAGE=\$\{MEND_NETWORK_GUARD_IMAGE\}/);
});

test("the bundle carries the worker's agy, which refreshes a connected Antigravity login", async () => {
  const dockerfile = await readFile(path.join(root, "Dockerfile"), "utf8");
  // From the pinned worker image, so the sweeper runs the agy sealant tested it with, and on PATH,
  // where the sweeper looks for it (SLNT-1291).
  assert.match(
    dockerfile,
    /^COPY --from=sealant-worker \/usr\/local\/bin\/agy \/usr\/local\/bin\/agy$/m,
  );
  assert.match(dockerfile, /^RUN agy --version$/m);
});

test("the t3code gateway is in the bundle, and runs only when the operator turned it on", async () => {
  const [dockerfile, supervisor, { t3GatewayEnvironment, t3GatewaySpecification }] =
    await Promise.all([
      readFile(path.join(root, "Dockerfile"), "utf8"),
      readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8"),
      import("./bundle-supervisor.mjs"),
    ]);
  assert.match(dockerfile, /pnpm --filter @mend\/t3-gateway build/);
  assert.match(dockerfile, /RUN \/tmp\/t3-gateway-root\.sh \/opt\/mend-t3-gateway/);
  // What `mend server setup --t3-gateway` checks for before turning it on.
  assert.match(dockerfile, /dev\.sealant\.mend\.t3-gateway="1"/);
  assert.match(
    dockerfile,
    /COPY --from=mend-build \/app\/apps\/t3-gateway\/dist\/bin\.js \/app\/apps\/t3-gateway\/dist\/find-parse-worker\.js \/opt\/mend-t3-gateway\/app\/\n/,
  );
  // Kept running on its own: its exit never stops Mend.
  assert.match(supervisor, /keepRunning\(t3Gateway, \{/);
  // Its root checked and its state prepared before every start (review 643-R2-1).
  assert.match(supervisor, /beforeStart: async \(\) => \{\s*await verifyT3GatewayRoot\(\);/);
  assert.doesNotMatch(supervisor, /supervisor\.start\(t3Gateway/);

  assert.equal(t3GatewayEnvironment({}), null);
  assert.equal(t3GatewayEnvironment({ MEND_T3_GATEWAY_ENABLED: "0" }), null);
  assert.equal(t3GatewayEnvironment({ MEND_T3_GATEWAY_ENABLED: "" }), null);
  assert.equal(t3GatewaySpecification({}), null);
  // Exactly its own environment, whatever the bundle's holds (review 643-1).
  const specification = t3GatewaySpecification({
    MEND_T3_GATEWAY_ENABLED: "true",
    DATABASE_URL: "postgresql://mend:secret@postgres/mend",
    BETTER_AUTH_SECRET: "secret",
    SEALANT_SERVICE_KEY: "slt_svc_secret",
  });
  assert.ok(specification.command.includes("--max-old-space-size=512"));
  assert.ok(specification.command.includes("--data=2147483648"));
  assert.deepEqual(specification?.env, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    NODE_ENV: "production",
    HOME: "/state",
    SQLITE_TMPDIR: "/state",
    MEND_T3_GATEWAY_HOST: "0.0.0.0",
    MEND_T3_GATEWAY_PORT: "3120",
    MEND_T3_GATEWAY_MEND_URL: "http://127.0.0.1:3101",
    MEND_T3_GATEWAY_STATE_PATH: "/state/state.sqlite",
    MEND_T3_GATEWAY_LABEL: "Mend",
  });
  assert.equal(
    t3GatewayEnvironment({ MEND_T3_GATEWAY_ENABLED: "1", MEND_T3_GATEWAY_LABEL: "Box" })
      ?.MEND_T3_GATEWAY_LABEL,
    "Box",
  );
});

test("the API bundle carries the screen worker, which encodes a frame once loaded", async () => {
  const bundled = path.join(root, "apps/api/dist/screen-worker.js");
  await rm(bundled, { force: true });
  const build = spawnSync("pnpm", ["--filter", "@mend/api-server", "build"], {
    cwd: root,
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(build.status, 0, build.stderr);
  const worker = new Worker(bundled);
  try {
    const next = () =>
      new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
    assert.equal((await next())._tag, "Started");
    const answered = next();
    worker.postMessage({ _tag: "Encode", bytes: new Uint8Array(1280 * 800 * 4).fill(0x80) });
    const reply = await answered;
    assert.equal(reply._tag, "Png");
    assert.deepEqual(
      [...reply.png.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );
    assert.equal(Buffer.from(reply.png).readUInt32BE(16), 1280);
  } finally {
    await worker.terminate();
  }
});

test(
  "the t3code gateway completes concurrent find and highlight workers with 256 MiB of parent buffers under its supervisor limits",
  { skip: spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0 && "no Docker here" },
  async () => {
    for (const entries of [
      "src/bin.ts,src/find-parse-worker.ts",
      "../../scripts/t3-gateway-worker-load.check.mjs",
    ]) {
      const build = spawnSync(
        "pnpm",
        ["--filter", "@mend/t3-gateway", "exec", "node", "../../tooling/scripts/bundle-app.mjs"],
        {
          cwd: root,
          env: {
            ...process.env,
            BUNDLE_ENTRIES: entries,
            BUNDLE_EXTERNAL: "bufferutil,utf-8-validate",
          },
          encoding: "utf8",
          timeout: 120_000,
        },
      );
      assert.equal(build.status, 0, build.stderr);
    }
    const dockerfile = await readFile(path.join(root, "Dockerfile"), "utf8");
    const base = /^FROM (\S+) AS runtime$/m.exec(dockerfile)?.[1];
    assert.ok(base !== undefined);
    for (const [bufferMiB, highlights] of [
      [0, 1],
      [256, 1],
      [0, 3],
      [256, 3],
    ]) {
      const result = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--network=none",
          "--volume",
          `${path.join(root, "scripts")}:/scripts:ro`,
          "--volume",
          `${path.join(root, "apps/t3-gateway/dist")}:/gateway:ro`,
          base,
          "node",
          "/scripts/t3-gateway-workers.check.mjs",
          String(bufferMiB),
          String(highlights),
        ],
        { encoding: "utf8", timeout: 300_000 },
      );
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
      assert.equal(report.phase, "completed");
      assert.equal(report.bufferBytes, bufferMiB * 1024 * 1024);
      assert.deepEqual(report.find, ["needle"]);
      assert.deepEqual(report.highlight, [[{ start: 2, end: 8 }]]);
      assert.equal(report.extraHighlights.length, highlights - 1);
      for (const ranges of report.extraHighlights) {
        assert.deepEqual(ranges, [[{ start: 2, end: 8 }]]);
      }
      console.log(result.stdout.trim());
    }
  },
);

test(
  "the t3code gateway runs as its own uid, in its own root, with no capabilities and only its environment",
  { skip: spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0 && "no Docker here" },
  async () => {
    // The bundle's real start chain, run as root in the bundle's base image, as the supervisor
    // runs it: a probe in the gateway's place reports what it can see, and /proc what it holds.
    const dockerfile = await readFile(path.join(root, "Dockerfile"), "utf8");
    const base = /^FROM (\S+) AS runtime$/m.exec(dockerfile)?.[1];
    assert.ok(base !== undefined);
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--volume",
        `${path.join(root, "scripts")}:/scripts:ro`,
        base,
        "node",
        "/scripts/t3-gateway-sandbox.check.mjs",
      ],
      { encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    assert.equal(report.seen.uid, 10120);
    assert.equal(report.seen.gid, 10120);
    assert.deepEqual(report.status.Uid.split(/\s+/), ["10120", "10120", "10120", "10120"]);
    assert.equal(report.status.Groups, "");
    for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
      assert.equal(report.status[set], "0000000000000000", set);
    }
    assert.equal(report.status.NoNewPrivs, "1");
    // Only its environment: no database URL, secret or key of the bundle's.
    assert.deepEqual(Object.keys(report.seen.env).toSorted(), [
      "HOME",
      "MEND_T3_GATEWAY_HOST",
      "MEND_T3_GATEWAY_LABEL",
      "MEND_T3_GATEWAY_MEND_URL",
      "MEND_T3_GATEWAY_PORT",
      "MEND_T3_GATEWAY_STATE_PATH",
      "NODE_ENV",
      "PATH",
      "SQLITE_TMPDIR",
    ]);
    // Its root alone: nothing of the container outside it, and it writes only its state.
    assert.deepEqual(report.seen.sees, {
      "/scripts": false,
      "/var/run/docker.sock": false,
      "/proc": false,
      "/etc/passwd": false,
      "/state": true,
    });
    assert.equal(report.seen.wrote, true);
    assert.equal(report.seen.writesOutsideState, false);
    // Bounded.
    assert.match(report.limits, /Max open files\s+1024\s+1024/);
    assert.match(report.limits, /Max processes\s+256\s+256/);
    assert.match(report.limits, /Max data size\s+2147483648\s+2147483648/);
    assert.equal(report.nice, 10);
    // Review 643-R2-1: links the gateway planted in its state hand root's chown nothing, and a
    // root it could write is refused.
    assert.deepEqual(report.links, {
      rootSetpriv: "0:0",
      containerSetpriv: "0:0",
      state: "10120:10120",
    });
    assert.match(
      report.tampered,
      /^the t3code gateway's root is not root's alone, so it was not started: .*usr\/bin\/setpriv \(10120:10120/,
    );
  },
);

// Boat's resource gateway, as the supervisor hands it to the worker.

// /proc/net/route on a container on a Compose network: the default route through 172.18.0.1.
const ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "",
].join("\n");
const IMAGE = `ghcr.io/sealant-sh/sealant-boat-gateway-next@sha256:${"1".repeat(64)}`;
const HOST = "0f6b2a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b";

test("reads the default route's gateway, little-endian, and nothing without one", async () => {
  const { boatGatewayEnvironment, defaultGatewayAddress } = await import("./bundle-supervisor.mjs");
  assert.equal(defaultGatewayAddress(ROUTES), "172.18.0.1");
  assert.equal(defaultGatewayAddress(ROUTES.split("\n").slice(0, 1).join("\n")), null);
  // A default route that is down, or has no gateway, is not one.
  assert.equal(defaultGatewayAddress(ROUTES.replace("010012AC\t0003", "010012AC\t0001")), null);
});

test("hands the worker the gateway image and relay host only when the gateway is on", async () => {
  const { boatGatewayEnvironment, defaultGatewayAddress } = await import("./bundle-supervisor.mjs");
  assert.deepEqual(boatGatewayEnvironment({ MEND_BOAT_GATEWAY_IMAGE: IMAGE }, ROUTES), {});
  assert.deepEqual(
    boatGatewayEnvironment(
      { SEALANT_BOAT_GATEWAY_HOST_ID: HOST, MEND_BOAT_GATEWAY_IMAGE: IMAGE },
      ROUTES,
    ),
    { SEALANT_BOAT_GATEWAY_IMAGE: IMAGE, SEALANT_BOAT_GATEWAY_RELAY_HOST: "172.18.0.1" },
  );
  // An operator's own values win.
  assert.deepEqual(
    boatGatewayEnvironment(
      {
        SEALANT_BOAT_GATEWAY_HOST_ID: HOST,
        MEND_BOAT_GATEWAY_IMAGE: IMAGE,
        SEALANT_BOAT_GATEWAY_IMAGE: "sha256:" + "2".repeat(64),
        SEALANT_BOAT_GATEWAY_RELAY_HOST: "10.0.0.1",
      },
      ROUTES,
    ),
    {
      SEALANT_BOAT_GATEWAY_IMAGE: "sha256:" + "2".repeat(64),
      SEALANT_BOAT_GATEWAY_RELAY_HOST: "10.0.0.1",
    },
  );
});

test("refuses a gateway with no image pinned, or no route to the Docker host", async () => {
  const { boatGatewayEnvironment, defaultGatewayAddress } = await import("./bundle-supervisor.mjs");
  assert.throws(
    () => boatGatewayEnvironment({ SEALANT_BOAT_GATEWAY_HOST_ID: HOST }, ROUTES),
    /--no-boat-resources/,
  );
  assert.throws(
    () =>
      boatGatewayEnvironment(
        { SEALANT_BOAT_GATEWAY_HOST_ID: HOST, MEND_BOAT_GATEWAY_IMAGE: IMAGE },
        null,
      ),
    /no default route/,
  );
});

test("hands the worker paired-node resource gateway settings on standard Docker installs without Boat", async () => {
  const { pairedNodeGatewayEnvironment } = await import("./bundle-supervisor.mjs");
  assert.deepEqual(pairedNodeGatewayEnvironment({ MEND_BOAT_GATEWAY_IMAGE: IMAGE }, ROUTES), {
    SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: IMAGE,
    SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "172.18.0.1",
  });
  // Skips when Boat already supplies the gateway, or when Docker runtime is disabled.
  assert.deepEqual(
    pairedNodeGatewayEnvironment(
      { SEALANT_BOAT_GATEWAY_HOST_ID: HOST, MEND_BOAT_GATEWAY_IMAGE: IMAGE },
      ROUTES,
    ),
    {},
  );
  assert.deepEqual(
    pairedNodeGatewayEnvironment(
      { DOCKER_RUNTIME_ENABLED: "false", MEND_BOAT_GATEWAY_IMAGE: IMAGE },
      ROUTES,
    ),
    {},
  );
  // Operator overrides win.
  assert.deepEqual(
    pairedNodeGatewayEnvironment(
      {
        MEND_BOAT_GATEWAY_IMAGE: IMAGE,
        SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: "sha256:" + "3".repeat(64),
        SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "10.0.0.2",
      },
      null,
    ),
    {
      SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: "sha256:" + "3".repeat(64),
      SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "10.0.0.2",
    },
  );
  // Inherited/empty paired-node gateway vars are stripped from worker env when Boat is active
  // or when only half the pair is configured so Sealant never rejects a half-set pair.
  const { childEnvironment } = await import("./bundle-supervisor.mjs");
  const boatContainer = {
    SEALANT_BOAT_GATEWAY_HOST_ID: HOST,
    MEND_BOAT_GATEWAY_IMAGE: IMAGE,
    SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: "",
    SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "10.0.0.2",
  };
  const workerWithBoat = childEnvironment(
    boatContainer,
    "sealant",
    pairedNodeGatewayEnvironment(boatContainer, ROUTES),
    { daemons: true },
  );
  assert.equal("SEALANT_NODE_RESOURCE_GATEWAY_IMAGE" in workerWithBoat, false);
  assert.equal("SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST" in workerWithBoat, false);
});

// The workspace networks, the guard's settings and the host VM runtime, as the supervisor hands them
// to sealant.

const STORE = { logicalRoot: "/var/lib/mend/store", volumeName: "mend-store" };
const CONTROL = { logicalRoot: "/run/sealant/sockets", volumeName: "mend-control" };
const VM_IMAGES = { logicalRoot: "/var/lib/mend/vm-images", volumeName: "mend-vm-images" };
const VM_DATA = { logicalRoot: "/var/lib/mend/vm-data", volumeName: "mend-vm-data" };

test("maps the store and control roots, and both VM roots or neither", async () => {
  const { volumeMappingRoots } = await import("./bundle-supervisor.mjs");
  const roots = (...mappings) => volumeMappingRoots(JSON.stringify(mappings));
  assert.deepEqual(roots(STORE, CONTROL), { vmRoots: false });
  assert.deepEqual(roots(CONTROL, STORE), { vmRoots: false });
  assert.deepEqual(roots(STORE, CONTROL, VM_IMAGES, VM_DATA), { vmRoots: true });
  assert.deepEqual(roots(VM_DATA, STORE, VM_IMAGES, CONTROL), { vmRoots: true });
  for (const refused of [
    [STORE],
    [STORE, CONTROL, VM_IMAGES],
    [STORE, CONTROL, VM_DATA],
    [STORE, CONTROL, CONTROL],
    [STORE, CONTROL, VM_IMAGES, VM_IMAGES],
    [STORE, { ...CONTROL, volumeName: "" }],
    [STORE, CONTROL, { logicalRoot: "/var/lib/other", volumeName: "other" }],
  ]) {
    assert.throws(
      () => roots(...refused),
      /must map \/var\/lib\/mend\/store and \/run\/sealant\/sockets to named volumes, and nothing else but both \/var\/lib\/mend\/vm-images and \/var\/lib\/mend\/vm-data \(never one of them alone\)/,
      JSON.stringify(refused),
    );
  }
  assert.throws(() => volumeMappingRoots("{"), /must be valid JSON/);
  assert.throws(() => volumeMappingRoots("{}"), /must map/);
});

test("the Sealant API and worker both reach the control sockets' directory", async () => {
  const supervisor = await readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8");
  const api = supervisor.slice(
    supervisor.indexOf('baseSpecification("sealant-api"'),
    supervisor.indexOf('baseSpecification("sealant-worker"'),
  );
  const worker = supervisor.slice(
    supervisor.indexOf('baseSpecification("sealant-worker"'),
    supervisor.indexOf('waitFor("Sealant API"'),
  );
  assert.match(api, /WORKSPACE_CONTROL_SOCKET_HOST_DIR: SOCKET_ROOT,/);
  assert.match(worker, /WORKSPACE_CONTROL_SOCKET_HOST_DIR: SOCKET_ROOT,/);
  // Mend serves the executors' sockets in the same control root (SLNT-1332).
  assert.match(
    supervisor.slice(supervisor.indexOf('baseSpecification("mend-api"')),
    /MEND_EXECUTOR_CONTROL_ROOT: SOCKET_ROOT/,
  );
  assert.match(worker, /\.\.\.workspaceEgressEnvironment\(process\.env\),/);
  assert.match(worker, /\.\.\.hostVmEnvironment\(process\.env, configuration\.vmRoots\),/);
  assert.doesNotMatch(api, /workspaceEgressEnvironment|hostVmEnvironment/);
});

test("hands the worker the guard's settings under sealant's names, only when set and with workspace networks", async () => {
  const { workspaceEgressEnvironment } = await import("./bundle-supervisor.mjs");
  const subnets = { SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "10.233.0.0/16" };
  assert.deepEqual(workspaceEgressEnvironment(subnets), {});
  assert.deepEqual(
    workspaceEgressEnvironment({
      ...subnets,
      MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS: "",
      MEND_HOST_PUBLIC_IPS: "  ",
    }),
    {},
  );
  assert.deepEqual(
    workspaceEgressEnvironment({
      ...subnets,
      MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS: " 192.168.10.0/24,100.101.102.103 ",
      MEND_HOST_PUBLIC_IPS: "auto,203.0.113.7",
    }),
    {
      SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS: "192.168.10.0/24,100.101.102.103",
      SEALANT_HOST_PUBLIC_IPS: "auto,203.0.113.7",
    },
  );
  // sealant refuses either without workspace networks, so neither is handed over then.
  assert.deepEqual(
    workspaceEgressEnvironment({
      MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS: "192.168.10.0/24",
      MEND_HOST_PUBLIC_IPS: "auto",
    }),
    {},
  );
  assert.deepEqual(
    workspaceEgressEnvironment({
      SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "",
      MEND_HOST_PUBLIC_IPS: "auto",
    }),
    {},
  );
});

test("hands the worker the host VM directories only when Mend names host-vm", async () => {
  const { hostVmEnvironment, namesHostVm } = await import("./bundle-supervisor.mjs");
  const subnets = { SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "10.233.0.0/16" };
  const dirs = {
    SEALANT_HOST_VM_IMAGE_DIR: "/var/lib/mend/vm-images",
    SEALANT_HOST_VM_DATA_DIR: "/var/lib/mend/vm-data",
  };
  // An existing install stays on Docker: the volumes are mapped, but nothing names host-vm.
  assert.deepEqual(hostVmEnvironment(subnets, true), {});
  assert.deepEqual(
    hostVmEnvironment({ ...subnets, MEND_SESSION_RUNTIMES: "docker,boat" }, true),
    {},
  );
  assert.deepEqual(hostVmEnvironment({ MEND_SESSION_RUNTIME: "docker" }, false), {});
  assert.equal(namesHostVm({ MEND_SESSION_RUNTIMES: "docker, host-vm" }), true);
  assert.equal(namesHostVm({ MEND_SESSION_RUNTIME: "host-vm" }), true);
  assert.equal(namesHostVm({ MEND_SESSION_RUNTIMES: "host-vms" }), false);
  assert.deepEqual(
    hostVmEnvironment({ ...subnets, MEND_SESSION_RUNTIMES: "docker,host-vm" }, true),
    dirs,
  );
  assert.deepEqual(hostVmEnvironment({ ...subnets, MEND_SESSION_RUNTIME: "host-vm" }, true), dirs);
  // Named, but with nowhere to keep its disks, or no network for each VM's proxy: refused.
  assert.throws(
    () => hostVmEnvironment({ ...subnets, MEND_SESSION_RUNTIMES: "host-vm" }, false),
    /host-vm sessions are on .* maps no \/var\/lib\/mend\/vm-images and \/var\/lib\/mend\/vm-data/,
  );
  assert.throws(
    () => hostVmEnvironment({ MEND_SESSION_RUNTIME: "host-vm" }, true),
    /SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS is unset/,
  );
  assert.throws(
    () =>
      hostVmEnvironment(
        { SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: " ", MEND_SESSION_RUNTIMES: "host-vm" },
        true,
      ),
    /SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS is unset/,
  );
  // Apple Silicon mac-vmd uses host APFS bind paths instead of named VM volumes in SEALANT_DOCKER_VOLUME_MAPPINGS.
  const macVmdEnv = {
    ...subnets,
    MEND_SESSION_RUNTIMES: "host-vm,docker",
    SEALANT_HOST_VM_BACKEND: "mac-vmd",
    SEALANT_HOST_VM_IMAGE_HOST_PATH: "/Users/dev/Library/Application Support/Mend/vm/inst1/images",
    SEALANT_HOST_VM_DATA_HOST_PATH: "/Users/dev/Library/Application Support/Mend/vm/inst1/data",
    SEALANT_MAC_VMD_PORT: "7422",
    SEALANT_MAC_VMD_TOKEN_FILE: "/run/sealant-vmd/token",
    SEALANT_MAC_VMD_TOKEN_HOST_PATH: "/Users/dev/.config/mend/vmd-token",
    SEALANT_MAC_VMD_NETWORK: "mend-vmd-link",
  };
  assert.deepEqual(hostVmEnvironment(macVmdEnv, false), dirs);
  assert.throws(
    () => hostVmEnvironment({ ...macVmdEnv, SEALANT_MAC_VMD_PORT: "" }, false),
    /SEALANT_MAC_VMD_PORT is unset/,
  );
});

test("each product's processes report to their own Sentry project, and none without a DSN", async () => {
  const { childEnvironment } = await import("./bundle-supervisor.mjs");
  const container = {
    PATH: "/usr/bin",
    MEND_SENTRY_DSN: "https://m@sentry.example/3",
    SEALANT_SENTRY_DSN: " https://s@sentry.example/2 ",
    SEALANTD_SENTRY_DSN: " https://d@sentry.example/10 ",
    SENTRY_ENVIRONMENT: "box",
    SENTRY_RELEASE: "mend-server@1.2.3",
    SENTRY_BROWSER_DSN: "https://b@sentry.example/4",
  };
  const mend = childEnvironment(container, "mend", { PORT: "3101" });
  assert.equal(mend.SENTRY_DSN, "https://m@sentry.example/3");
  // Only the web app serves the browser its DSN.
  assert.equal(mend.SENTRY_BROWSER_DSN, undefined);
  const web = childEnvironment(container, "mend", {}, { web: true });
  assert.equal(web.SENTRY_DSN, "https://m@sentry.example/3");
  assert.equal(web.SENTRY_BROWSER_DSN, "https://b@sentry.example/4");
  assert.equal(mend.SENTRY_ENVIRONMENT, "box");
  assert.equal(mend.PORT, "3101");
  assert.equal(mend.MEND_SENTRY_DSN, undefined);
  assert.equal(mend.SEALANT_SENTRY_DSN, undefined);
  const sealant = childEnvironment(container, "sealant");
  assert.equal(sealant.SENTRY_DSN, "https://s@sentry.example/2");
  assert.equal(sealant.SENTRY_ENVIRONMENT, "box");
  assert.equal(sealant.SENTRY_RELEASE, undefined);
  assert.equal(sealant.SENTRY_BROWSER_DSN, undefined);
  assert.equal(sealant.MEND_SENTRY_DSN, undefined);
  // Only sealant's worker is given the workspaces' sealantd DSN, which it hands each workspace.
  assert.equal(sealant.SEALANTD_SENTRY_DSN, undefined);
  assert.equal(mend.SEALANTD_SENTRY_DSN, undefined);
  assert.equal(web.SEALANTD_SENTRY_DSN, undefined);
  const worker = childEnvironment(container, "sealant", {}, { daemons: true });
  assert.equal(worker.SEALANTD_SENTRY_DSN, "https://d@sentry.example/10");
  assert.equal(worker.SENTRY_DSN, "https://s@sentry.example/2");
  assert.equal(
    "SEALANTD_SENTRY_DSN" in
      childEnvironment({ SEALANTD_SENTRY_DSN: " " }, "sealant", {}, { daemons: true }),
    false,
  );
  // A plain SENTRY_DSN is Mend's, the container's product: never sealant's.
  const plain = { SENTRY_DSN: "https://m@sentry.example/3" };
  assert.equal(childEnvironment(plain, "mend").SENTRY_DSN, "https://m@sentry.example/3");
  assert.equal("SENTRY_DSN" in childEnvironment(plain, "sealant"), false);
  assert.equal("SENTRY_DSN" in childEnvironment({ PATH: "/usr/bin" }, "mend"), false);
  // Explicit SEALANT_INTERNAL_NODE_BRIDGE_TOKEN never leaks into non-Sealant children.
  const withBridge = { SEALANT_INTERNAL_NODE_BRIDGE_TOKEN: "bridge-secret" };
  assert.equal("SEALANT_INTERNAL_NODE_BRIDGE_TOKEN" in childEnvironment(withBridge, "mend"), false);
  assert.equal(
    childEnvironment(withBridge, "sealant").SEALANT_INTERNAL_NODE_BRIDGE_TOKEN,
    "bridge-secret",
  );
  // Every Sealant process is started as a Sealant one.
  const supervisor = await readFile(path.join(root, "scripts/bundle-supervisor.mjs"), "utf8");
  const sealantNames = [...supervisor.matchAll(/baseSpecification\("([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sealantNames.filter((name) => !name.startsWith("mend-")).toSorted(), [
    "sealant-api",
    "sealant-migrate",
    "sealant-ssh-gateway",
    "sealant-worker",
  ]);
});
