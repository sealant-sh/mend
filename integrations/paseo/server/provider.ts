import { execCommand } from "@getpaseo/plugin/server";
import { type AcpTransformer, runAcpProvider } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderInstallation,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

import { MEND_PROVIDER_ID } from "./agent-session";
import { connectByHarness } from "./harness-connection";

/** The page that says how to add Mend to Paseo and what to do when it does not work. */
export const DOCS_URL = "https://docs.mend.run/integrations/acp/#mend-in-paseo";
const INSTALL_URL = "https://docs.mend.run/getting-started/install/";

/**
 * `mend acp` names its options' default choice "Default", which is all a composer chip shows:
 * three chips reading "Default" say nothing. Each says what it is the default of instead. The
 * values stay as they are, so a change still reaches `mend acp` unchanged.
 */
const relabel = <Choice extends { readonly id: string; readonly label: string }>(
  choices: readonly Choice[],
  label: string,
): Choice[] => choices.map((choice) => (choice.id === "default" ? { ...choice, label } : choice));

export const mendLabels: AcpTransformer = {
  discover: (catalog: ProviderCatalog): ProviderCatalog => ({
    ...catalog,
    models: relabel(catalog.models, "Default model"),
    ...(catalog.thinkingOptions === undefined
      ? {}
      : { thinkingOptions: relabel(catalog.thinkingOptions, "Default thinking") }),
  }),
  config: (state: ProviderConfigState): ProviderConfigState => ({
    ...state,
    models: relabel(state.models, "Default model"),
    thinkingOptions: relabel(state.thinkingOptions, "Default thinking"),
  }),
};

/** `mend --version` prints `mend 0.37.0` first, then the server's line. */
export const versionOf = (stdout: string): string | null =>
  /^mend (\S+)$/m.exec(stdout)?.[1] ?? null;

/** The part of the launch before `acp`, so `npx mend acp` reads `npx mend --version`. */
const cliPrefix = (launch: ProviderInstallationLaunch): string[] => {
  const index = launch.args.indexOf("acp");
  return index === -1 ? [...launch.args] : launch.args.slice(0, index);
};

export const installation: ProviderInstallation = {
  installUrl: INSTALL_URL,
  updateUrl: INSTALL_URL,
  async inspect({ launch, signal }) {
    if (!launch?.resolved) return { status: "not_installed" };
    const { stdout } = await execCommand(launch.command, [...cliPrefix(launch), "--version"], {
      env: launch.env,
      timeout: 10_000,
      signal,
    });
    const version = versionOf(stdout);
    return version === null ? { status: "installed" } : { status: "installed", version };
  },
};

/** A request whose launch Paseo resolved, with the agent a new session runs: `… --with <harness>`. */
export const withHarness = <Request extends { readonly launch?: ProviderLaunch }>(
  request: Request,
  harness: string,
): Request =>
  request.launch === undefined
    ? request
    : {
        ...request,
        launch: { ...request.launch, args: [...request.launch.args, "--with", harness] },
      };

/**
 * Mend as a Paseo agent: Paseo starts `mend acp`, which drives a session in a Mend workspace.
 * `harnessOf` reads the plugin's Agent setting for each new session and each catalog read, so a
 * change applies to the next session and the model list follows the agent it runs.
 */
export function createMendProvider(harnessOf: () => Promise<string>): ProviderRegistration {
  const acp = runAcpProvider({
    id: MEND_PROVIDER_ID,
    label: "Mend",
    description: "Runs your agent in a Mend workspace, with its previews, Services and review",
    icon: "icon.svg",
    command: ["mend", "acp", "--client", "paseo"],
    transformers: [mendLabels],
  });
  return {
    ...acp,
    async getCatalogCacheKey(options) {
      const harness = await harnessOf();
      return acp.getCatalogCacheKey?.(withHarness(options, harness));
    },
    connect: (request) =>
      connectByHarness({
        harnessOf,
        connect: (harness) => acp.connect(withHarness(request, harness)),
      }),
    docsUrl: DOCS_URL,
    installation,
  };
}
