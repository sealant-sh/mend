/**
 * Mend as one of bb's agents: `mend acp`, started by bb's own ACP bridge. The agent, its commands
 * and the session's code run in a Mend workspace; on this machine only `mend acp` runs.
 */
import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";

/** Threads persist the provider id: it never changes. */
export const MEND_PROVIDER_ID = "mend";

/**
 * The harnesses a bb thread can run: the ones Mend starts as a conversation
 * (`CONVERSATION_HARNESSES` in `@mend/domain`). bb installs this plugin with npm, which cannot take
 * a workspace dependency, so the list is written out here and `test/harnesses.test.ts` fails when
 * it differs from Mend's. `default` leaves the choice to the CLI.
 */
export const CONVERSATION_HARNESSES = ["claude", "codex", "antigravity"] as const;
export const HARNESSES = ["default", ...CONVERSATION_HARNESSES] as const;
export type Harness = (typeof HARNESSES)[number];

export const HARNESS_LABELS: Readonly<Record<Harness, string>> = {
  default: "Mend's default",
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

export const isHarness = (value: string): value is Harness =>
  HARNESSES.some((harness) => harness === value);

/** Where a person reads how to install `mend` and use it from bb. */
export const INSTALL_URL = "https://docs.mend.run/integrations/acp/";

/**
 * bb's permission picker is Mend's Ask before acting. bb starts `mend acp` again, resuming the
 * session, whenever the person picks the other mode, and appends that mode's flags to the launch:
 * Full Access asks nothing, as Mend does by default; under Accept Edits the agent asks, bb accepts
 * edits inside the folder itself, and commands reach the person.
 */
const PERMISSION_CLI = {
  full: ["--approvals", "bypass"],
  workspaceWrite: ["--approvals", "ask"],
} as const;

/**
 * `mend acp --approvals bypass --client bb`, with `--with <harness>` when the person picked one.
 * The launch always names `--approvals`, so Mend never offers its own Ask before acting beside
 * bb's picker, even when bb starts it only to read its models; the mode's flag comes after it, and
 * the last `--approvals` wins.
 */
export const launchArgs = (harness: Harness): ReadonlyArray<string> => [
  "acp",
  "--approvals",
  "bypass",
  "--client",
  "bb",
  ...(harness === "default" ? [] : ["--with", harness]),
];

export const mendProviderDeclaration = (harness: Harness): PluginProviderDeclaration => ({
  id: MEND_PROVIDER_ID,
  displayName: "Mend",
  icon: "./icons/mend.svg",
  strings: {
    signInHint: "Run `mend login` on this machine to sign in to Mend.",
    expiredHint: "Your Mend login expired. Run `mend login` on this machine, then reload.",
    installUrl: INSTALL_URL,
  },
  experimental_bridgeOptions: {
    acpDialect: "acp",
    acpLaunchSpec: {
      displayName: "Mend",
      command: "mend",
      args: [...launchArgs(harness)],
      env: {},
      permissionCli: {
        full: [...PERMISSION_CLI.full],
        workspaceWrite: [...PERMISSION_CLI.workspaceWrite],
        insertAfterArgs: launchArgs(harness).length,
      },
    },
  },
  experimental_visibility: "always",
  // bb's ACP health finds `mend` on the PATH and runs `mend --version`: a machine without it
  // reads "not installed", with the install link.
  maintenance: { health: true, usage: false, installation: false },
  capabilities: {
    supportsServiceTier: false,
    supportsNativeUserQuestion: false,
    supportsManualCompaction: false,
    supportsThreadArchive: false,
    supportsThreadRename: false,
    fork: "none",
    permissionModes: ["accept-edits", "full"],
    reasoningLevels: ["low", "medium", "high", "xhigh"],
  },
  // Plan is Mend's own Mode option: bb's ACP bridge maps no plan action.
  composerActions: [],
  models: { scope: "host" },
});
