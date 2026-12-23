import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const installPage = await readFile(
  new URL("../dist/getting-started/install/index.html", import.meta.url),
  "utf8",
);

const networkBoundary = installPage.indexOf('id="how-people-reach-the-server"');
const createAccount = installPage.indexOf('id="create-your-mend-account"');

assert.notEqual(networkBoundary, -1, "Install page must explain how people reach the server");
assert.notEqual(createAccount, -1, "Install page must explain account creation");
assert.ok(networkBoundary < createAccount, "Install page must state network risk before sign-up");
for (const section of ["install-only-the-cli", "set-up-the-server", "operate-and-upgrade"]) {
  assert.ok(installPage.includes(`id="${section}"`), `Install page must explain ${section}`);
}
assert.ok(!installPage.includes("MEND_ALLOW_MACOS"), "Do not document the retired macOS bypass");
assert.ok(!installPage.includes("SEALANT_VERSION=latest"), "Users select only a Mend version");

const homePage = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
for (const section of [
  "introduction",
  "what-mend-puts-in-one-place",
  "quick-look",
  "workspaces-that-match-the-project",
  "get-started",
  "learn-the-system",
]) {
  assert.ok(homePage.includes(`id="${section}"`), `Home page must render its ${section} section`);
}
assert.ok(
  (homePage.match(/class="mermaid"/g) ?? []).length >= 2,
  "Home page must render its deployment and session diagrams",
);
assert.ok(
  !homePage.includes('class="landing-hero'),
  "Home page must use the documentation layout rather than a custom marketing hero",
);
assert.ok(!homePage.includes(" :::"), "Rendered pages must not expose directive markers");
assert.ok(homePage.includes("mend server setup"), "Home page must point at explicit server setup");
assert.ok(
  !homePage.includes("The installer sets up Mend and Sealant"),
  "Home page must not describe the retired host-process installer",
);

const cliPage = await readFile(
  new URL("../dist/reference/cli/index.html", import.meta.url),
  "utf8",
);
for (const section of ["server-commands", "workspace-ssh-commands", "skills-commands"]) {
  assert.ok(cliPage.includes(`id="${section}"`), `CLI reference must document ${section}`);
}
assert.ok(
  !cliPage.includes("Adopt a local path"),
  "CLI reference must not offer local-path adoption",
);

const workspaceImagesPage = await readFile(
  new URL("../dist/guides/workspace-images/index.html", import.meta.url),
  "utf8",
);
const workspaceImagesText = workspaceImagesPage.replace(/\s+/g, " ");
assert.ok(
  workspaceImagesText.includes("isolation and privilege model depend on the workspace runtime"),
  "Workspace image docs must describe Docker privilege as runtime-specific",
);
assert.ok(
  !workspaceImagesText.includes("disposable rootless daemon"),
  "Workspace image docs must not promise a rootless daemon on every runtime",
);
assert.ok(
  workspaceImagesText.includes("does not retrofit a workspace that is already running or retained"),
  "Workspace image docs must explain Docker behavior when a session reuses its workspace",
);

process.stdout.write("Rendered docs structure is valid\n");

const setupSessionPage = await readFile(
  new URL("../dist/guides/setup-session/index.html", import.meta.url),
  "utf8",
);
for (const words of [
  "mend setup-session",
  "Not now",
  "VS Code",
  "Phone",
  "Web",
  "own agent login",
  "Configuration",
]) {
  assert.ok(setupSessionPage.includes(words), `Setup session guide must explain ${words}`);
}
assert.ok(
  !setupSessionPage.includes("Agreed design, not yet built"),
  "Setup session guide must describe shipped controls",
);
assert.ok(cliPage.includes("mend setup-session"), "CLI reference must document setup-session");
const projectEnvironmentPage = await readFile(
  new URL("../dist/guides/project-environment/index.html", import.meta.url),
  "utf8",
);
assert.ok(
  projectEnvironmentPage.includes("Project settings"),
  "Project docs must name the Project settings entry",
);
assert.ok(
  !projectEnvironmentPage.includes("Configuration page"),
  "Project docs must not name the retired Configuration page",
);
assert.ok(
  !projectEnvironmentPage.includes("top of Setup"),
  "Project docs must not name the retired Setup tab",
);

const readPage = (path) =>
  readFile(new URL(`../dist/${path}/index.html`, import.meta.url), "utf8").then((html) =>
    html.replace(/\s+/g, " "),
  );

const localComputePage = await readPage("operate/local-compute");
for (const words of [
  "mend node pair",
  "mend node up",
  "mend node status",
  "mend node revoke",
  "mend move",
  "mend takeover",
  "Continue on server…",
  "Export as branch",
]) {
  assert.ok(localComputePage.includes(words), `Local compute guide must explain ${words}`);
}
assert.ok(
  !localComputePage.includes("mend node unpair"),
  "Local compute guide must name mend node revoke, not a command the CLI lacks",
);
assert.ok(cliPage.includes('id="local-compute-commands"'), "CLI reference must list mend node");

const hostVmPage = await readPage("operate/host-vm");
for (const words of ["/dev/kvm", "compose.host-vm.yaml", "MEND_SESSION_RUNTIMES", "vm-runner"]) {
  assert.ok(hostVmPage.includes(words), `host-vm guide must explain ${words}`);
}

const accessPoliciesPage = await readPage("organizations/access-policies");
for (const words of [
  "Standard",
  "Restricted egress",
  "MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS",
  "Update from template",
  "Apply updated policy",
  "Revoke access…",
]) {
  assert.ok(accessPoliciesPage.includes(words), `Access policies guide must explain ${words}`);
}

const environmentPage = await readPage("guides/environment-variables");
assert.ok(
  environmentPage.includes('id="direct-and-brokered-secrets"') &&
    environmentPage.includes("mend_sec_"),
  "Variables and secrets guide must explain Brokered secrets and their placeholder",
);

const releaseNotesPage = await readPage("reference/release-notes");
assert.ok(releaseNotesPage.includes('id="037"'), "Release notes must have a 0.37 section");
assert.ok(
  !releaseNotesPage.includes("Not released yet"),
  "Release notes must not call a shipped release unreleased",
);

const subscriptionsPage = await readPage("concepts/subscriptions");
for (const words of [
  'id="per-provider-summary"',
  'id="one-refresher-per-login"',
  "claude setup-token",
  "mend connect opencode",
  "mend connect pi",
  "AES-256-GCM",
]) {
  assert.ok(subscriptionsPage.includes(words), `Managing subscriptions page must explain ${words}`);
}
