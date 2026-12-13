import {
  isCredentialProvider,
  loginChoiceOf,
  unchosenLoginSummary,
} from "@mend/domain/default-login";
import { loginWords } from "@mend/domain/workbench";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ExecutionEnvironmentDescriptor,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ResolvedKeybindingsConfig,
  type ServerAuthDescriptor,
  type ServerConfig,
  type ServerLifecycleWelcomePayload,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerSettings,
} from "@mend/t3-contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@mend/t3-contracts/keybindings";
import { formatModelSlugName } from "@mend/t3-contracts/model";

import type { MendConnectedAccount, MendHarnessCatalog } from "./mend-client.ts";
import { personProjectPaths } from "./project-paths.ts";
import { accountAuthOf } from "./provider-accounts.ts";
import { codexTier } from "./service-tier.ts";
import { NATIVE_SLASH_COMMANDS, workspaceSnapshotOf, type WorkspaceSkills } from "./skills.ts";

/**
 * t3code's server config for one paired person, built from Mend's model catalog
 * (`GET /api/harnesses/models`, read with the person's device token). The ADR's provider-instance
 * row: a Mend harness is a t3code provider instance, `codex` → driver `codex`, `claude` → driver
 * `claudeAgent`, `antigravity` → driver `antigravity`. Other harnesses (opencode, pi, shell) are
 * not protocol-mode sessions the gateway can show, so they are left out.
 *
 * Every capability flag says what Mend can do through the gateway. Model, effort and Plan choices
 * apply to new native turns. Rollback and provider setup remain unavailable through t3code.
 */

interface HarnessDriver {
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  /** The option id t3code's own driver uses for the effort select. */
  readonly effortOptionId: string;
  /** Whether words sent during a turn reach it; otherwise they wait for the next turn. */
  readonly supportsActiveSteering: boolean;
  readonly activeSteeringInterruptsTools: boolean;
  readonly exposesNativeTurnId: boolean;
}

// In Automatic, this is the fallback order among equally ready providers.
const HARNESS_DRIVERS: Readonly<Record<string, HarnessDriver>> = {
  claude: {
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    effortOptionId: "effort",
    supportsActiveSteering: true,
    // Matches t3code's own Claude adapter, which sets this true, though on Claude 2.1.292 a steer
    // sent during a Bash tool landed only after the tool finished (observed 2026-10-30).
    activeSteeringInterruptsTools: true,
    exposesNativeTurnId: false,
  },
  codex: {
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    effortOptionId: "reasoningEffort",
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    exposesNativeTurnId: true,
  },
  antigravity: {
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    // t3code's own Antigravity driver names its effort select after ACP's config option.
    effortOptionId: "thought_level",
    // ACP has no way into a running prompt: Mend's adapter refuses a steer.
    supportsActiveSteering: false,
    activeSteeringInterruptsTools: false,
    exposesNativeTurnId: false,
  },
};

/**
 * The model a t3code client picks to leave the choice to the harness: listed first, as the
 * default, for a harness whose Mend catalog names none (Claude: its own default, as a `claude` run
 * by hand chooses). A t3code client always sends a model; a launch that sends this one names none
 * to Mend (`launch.ts`), and a session with no model reads it back (`modelSelectionOf`).
 *
 * T3 has its own Antigravity slug for keeping the conversation's model. Other harnesses use
 * Mend's namespace so a real model named `default` still passes through (review 2 of mend#737).
 */
export const harnessOwnModelOf = (harness: string): string =>
  harness === "antigravity" ? ANTIGRAVITY_DEFAULT_MODEL : `mend:${harness}-default`;

/** Older gateway selections can still carry Mend's original Antigravity slug. */
export const isHarnessOwnModel = (harness: string, model: string): boolean =>
  model === harnessOwnModelOf(harness) ||
  (harness === "antigravity" && model === "mend:antigravity-default");

/** How the harness's own choice reads in t3code's picker. */
const OWN_MODEL_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity's default",
  claude: "Claude Code's default",
};

/**
 * The t3code provider a Mend harness is shown as, or null for a harness the gateway does not
 * show. The instance id is the driver's own name: one instance per driver.
 */
export const harnessProvider = (
  harness: string,
): {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
} | null => {
  const driver = HARNESS_DRIVERS[harness];
  return driver === undefined
    ? null
    : {
        instanceId: ProviderInstanceId.make(driver.driver),
        driver: driver.driver,
        displayName: driver.displayName,
      };
};

export const harnessSteeringOf = (
  harness: string,
): {
  readonly supportsActiveSteering: boolean;
  readonly activeSteeringInterruptsTools: boolean;
  readonly exposesNativeTurnId: boolean;
} => {
  const driver = HARNESS_DRIVERS[harness];
  return {
    supportsActiveSteering: driver?.supportsActiveSteering ?? false,
    activeSteeringInterruptsTools: driver?.activeSteeringInterruptsTools ?? false,
    exposesNativeTurnId: driver?.exposesNativeTurnId ?? false,
  };
};

/** The Mend harness a t3code provider instance stands for, or null for one Mend does not run. */
export const harnessOfInstance = (
  instanceId: string,
): { readonly harness: string; readonly effortOptionId: string } | null => {
  for (const [harness, driver] of Object.entries(HARNESS_DRIVERS)) {
    if (driver.driver === instanceId) return { harness, effortOptionId: driver.effortOptionId };
  }
  return null;
};

/** The option id t3code's driver for a Mend harness uses for the effort select, or null. */
export const effortOptionIdOf = (harness: string): string | null =>
  HARNESS_DRIVERS[harness]?.effortOptionId ?? null;

/**
 * Mend's permission modes as t3code runtime modes: `bypass` is `full-access`, `ask` is
 * `approval-required`. Mend has nothing between them.
 */
export const SUPPORTED_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "full-access",
  "approval-required",
];

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

/** An effort as t3code's picker labels it. */
export const effortLabelOf = (effort: string): string => EFFORT_LABELS[effort] ?? effort;

const nonEmpty = (value: string): string | undefined => {
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const effortDescriptor = (
  optionId: string,
  efforts: ReadonlyArray<string>,
): ProviderOptionDescriptor | undefined => {
  const options: Array<ProviderOptionChoice> = [];
  for (const effort of efforts) {
    const id = nonEmpty(effort);
    if (id !== undefined) options.push({ id, label: effortLabelOf(id) });
  }
  return options.length === 0
    ? undefined
    : { id: optionId, label: "Reasoning", type: "select", options };
};

const modelsFor = (
  catalog: MendHarnessCatalog,
  driver: HarnessDriver,
  threadModels: ReadonlySet<string> | undefined,
): ReadonlyArray<ServerProviderModel> => {
  const models: Array<ServerProviderModel> = [];
  // Keep the resumed conversation's selection available alongside the default for new threads.
  if (
    (catalog.defaultModel === null || catalog.harness === "antigravity") &&
    catalog.models.length > 0
  ) {
    const optionDescriptors: Array<ProviderOptionDescriptor> = [];
    const efforts = effortDescriptor(driver.effortOptionId, catalog.efforts);
    if (efforts !== undefined) optionDescriptors.push(efforts);
    models.push({
      slug: harnessOwnModelOf(catalog.harness),
      name: OWN_MODEL_NAMES[catalog.harness] ?? `${driver.displayName}'s own default`,
      isCustom: false,
      isDefault: catalog.defaultModel === null,
      capabilities: optionDescriptors.length === 0 ? null : { optionDescriptors },
    });
  }
  const capabilities = (levels: ReadonlyArray<string>, speeds?: ReadonlyArray<string>) => {
    const optionDescriptors: Array<ProviderOptionDescriptor> = [];
    const efforts = effortDescriptor(driver.effortOptionId, levels);
    if (efforts !== undefined) optionDescriptors.push(efforts);
    if (catalog.harness === "codex" && (speeds === undefined || speeds.length > 1))
      optionDescriptors.push(codexTier(speeds));
    return optionDescriptors.length === 0 ? null : { optionDescriptors };
  };
  for (const model of catalog.models) {
    const slug = nonEmpty(model.id);
    // An entry named like the harness's own choice would be listed twice; the choice is Mend's.
    if (slug === undefined || isHarnessOwnModel(catalog.harness, slug)) continue;
    models.push({
      slug,
      name: nonEmpty(model.label) ?? slug,
      isCustom: false,
      ...(slug === catalog.defaultModel ? { isDefault: true } : {}),
      capabilities: capabilities(model.efforts ?? catalog.efforts, model.speeds),
    });
  }
  // T3 sends its picker selection even on an unchanged thread. An absent Claude model can
  // become the default on send. Legacy keeps the exact ID selectable without promoting it.
  if (threadModels !== undefined) {
    const known = new Set(models.map((model) => model.slug));
    for (const slug of Array.from(threadModels).toSorted()) {
      if (known.has(slug) || isHarnessOwnModel(catalog.harness, slug)) continue;
      models.push({
        slug,
        name: formatModelSlugName(slug),
        isLegacy: true,
        isCustom: false,
        capabilities: capabilities(catalog.efforts),
      });
    }
  }
  return models;
};

/** What the gateway observed of the login a person's sessions use for one harness. */
export type Login = (
  | { readonly kind: "signed-in" }
  /** No usable login: none, or Mend's marks it invalid or archived. `reason` says which. */
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "unchosen"; readonly reason: string }
  /** Held, but observed expired or failing to refresh: whether it works is not known. */
  | { readonly kind: "unsure"; readonly reason: string }
) & {
  readonly auth?: Omit<ServerProviderAuth, "status">;
  /** A key login in ADR 0018's words; a subscription has none, so its lines stay as they were. */
  readonly words?: string;
};

/** Each served harness's login, or null when the gateway could not read them. */
export type PersonLogins = ReadonlyMap<string, Login> | null;

/** An epoch in milliseconds as an ISO time. */
const at = (epoch: number) => new Date(epoch).toISOString();

const numberAt = (metadata: Readonly<Record<string, unknown>> | undefined, key: string) => {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

/**
 * A person's logins as their sessions will meet them (reviews R650-1 and R650-2): an active one
 * observed expired with its refresh failed or its refresh grant expired, or with its last refresh
 * failed, is `unsure`, with what was observed. Never "signed in" on a stored status alone when
 * expiry or a failed refresh says otherwise.
 */
export const loginsOf = (
  accounts: ReadonlyArray<MendConnectedAccount>,
  now: number,
): ReadonlyMap<string, Login> => {
  const logins = new Map<string, Login>();
  for (const [harness, driver] of Object.entries(HARNESS_DRIVERS)) {
    const choice = loginChoiceOf(accounts, harness);
    const name = driver.displayName;
    if (choice._tag === "none") {
      logins.set(harness, { kind: "none", reason: `Mend holds no ${name} login of yours.` });
      continue;
    }
    if (choice._tag === "unchosen") {
      if (!isCredentialProvider(harness)) continue;
      const summary = unchosenLoginSummary(harness, choice.accounts.length);
      logins.set(harness, {
        kind: "unchosen",
        reason: `${summary.wordsAndSessionUse} ${summary.remedy}`,
      });
      continue;
    }
    const account = choice.account;
    const auth = accountAuthOf(account);
    if (account.login?.kind === "api-key" && isCredentialProvider(harness)) {
      // A key never expires or refreshes: held and active is all Mend observes before a turn.
      const words = loginWords(harness, account.login, "added-it");
      logins.set(
        harness,
        account.status === "active"
          ? { kind: "signed-in", auth, words }
          : {
              kind: "none",
              auth,
              words,
              reason: `Mend's ${name} login of yours is ${account.status}.`,
            },
      );
      continue;
    }
    if (account.status !== "active") {
      logins.set(harness, {
        kind: "none",
        auth,
        reason: `Mend's ${name} login of yours is ${account.status}.`,
      });
      continue;
    }
    const expiresAt = numberAt(account.metadata, "expiresAt");
    const refreshExpiresAt = numberAt(account.metadata, "refreshTokenExpiresAt");
    const refreshFailed = account.metadata?.["lastRefreshOutcome"] === "failed";
    const expired = expiresAt !== undefined && expiresAt <= now;
    if (expired && refreshExpiresAt !== undefined && refreshExpiresAt <= now) {
      logins.set(harness, {
        kind: "unsure",
        auth,
        reason: `Mend's ${name} login of yours expired at ${at(expiresAt)}, and its refresh grant at ${at(refreshExpiresAt)}.`,
      });
    } else if (expired && refreshFailed) {
      logins.set(harness, {
        kind: "unsure",
        auth,
        reason: `Mend's ${name} login of yours expired at ${at(expiresAt)}, and its last refresh failed.`,
      });
    } else if (refreshFailed) {
      logins.set(harness, {
        kind: "unsure",
        auth,
        reason: `Mend's last refresh of your ${name} login failed.`,
      });
    } else {
      logins.set(harness, { kind: "signed-in", auth });
    }
  }
  return logins;
};

/** What t3code shows under a provider: the key login it spends, then what is wrong with it. */
const messageOf = (login: Login, harness: string): { readonly message?: string } => {
  const refusal =
    login.kind === "signed-in"
      ? null
      : login.kind === "unchosen"
        ? login.reason
        : `${login.reason} ${login.kind === "none" ? "Connect one" : "If it does not work, connect it again"} with mend connect ${harness}.`;
  const message = [login.words, refusal].filter((part): part is string => typeof part === "string");
  return message.length === 0 ? {} : { message: message.join(". ") };
};

/**
 * One t3code provider per Mend harness the gateway can show. Its login is what
 * Mend observed of the account sessions use (`loginsOf`): signed in is `authenticated`; none is
 * `unauthenticated`, and unsure is `unknown`, each with a warning saying what was observed and how
 * to connect one (t3code otherwise tells the person a provider is "Connected"). A warning, not an
 * error: the turn still goes to Mend, which decides what runs. Unread logins stay `unknown`.
 */
export const providersFromMend = (
  catalogs: ReadonlyArray<MendHarnessCatalog>,
  checkedAt: string,
  logins: PersonLogins,
  workspaces: ReadonlyArray<WorkspaceSkills>,
  threadModels?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyArray<ServerProvider> => {
  const providers: Array<ServerProvider> = [];
  for (const [harness, driver] of Object.entries(HARNESS_DRIVERS)) {
    const catalog = catalogs.find((entry) => entry.harness === harness);
    if (catalog === undefined) continue;
    const login = logins === null ? null : (logins.get(catalog.harness) ?? null);
    providers.push({
      instanceId: ProviderInstanceId.make(driver.driver),
      driver: driver.driver,
      displayName: driver.displayName,
      requiresNewThreadForModelChange: false,
      supportsConversationRollback: catalog.harness === "codex" || catalog.harness === "claude",
      showInteractionModeToggle: true,
      supportedRuntimeModes: SUPPORTED_RUNTIME_MODES,
      // Writer inference uses the asking person's connected provider. Titles still come from Mend.
      supportsTextGeneration: true,
      // Logins and installs are Mend's: each turn runs on its person's own login.
      setup: { canAuthenticate: false, canInstall: false },
      configurableProviders: false,
      enabled: true,
      installed: true,
      version: null,
      status: login === null || login.kind === "signed-in" ? "ready" : "warning",
      // What Mend holds of the login, never whether it works: that shows when a turn runs.
      auth: {
        ...login?.auth,
        status:
          login === null || login.kind === "unsure"
            ? "unknown"
            : login.kind === "signed-in"
              ? "authenticated"
              : "unauthenticated",
      },
      ...(login === null ? {} : messageOf(login, catalog.harness)),
      checkedAt,
      models: modelsFor(catalog, driver, threadModels?.get(harness)),
      slashCommands: NATIVE_SLASH_COMMANDS,
      skills: [],
      ...(workspaces.length === 0
        ? {}
        : {
            workspaceSnapshots: workspaces.map((workspace) =>
              workspaceSnapshotOf(catalog.harness, workspace),
            ),
          }),
    });
  }
  // A fresh T3 draft tries the first driver even when it warns of a missing login. Keep every
  // provider available for saved choices and imports, with this person's ready ones first.
  return providers.toSorted((a, b) => Number(b.status === "ready") - Number(a.status === "ready"));
};

/** Where the gateway itself lives, standing in for the paths t3code's config names. */
export interface GatewayPaths {
  /** The gateway's own directory: its state file's, or its working directory when in memory. */
  readonly directory: string;
  readonly keybindingsConfigPath: string;
  readonly logsDirectoryPath: string;
}

const RELEASE_VERSION =
  /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?<prerelease>-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** t3code v0.1.1's web app: the first that renders Codex follow-up directives as the gateway counts. */
const FINDS_AS_THE_GATEWAY_COUNTS = [0, 1, 0];

export const findsInThread = (clientAppVersion: string | undefined): boolean => {
  const parts = RELEASE_VERSION.exec(clientAppVersion ?? "")?.groups;
  if (parts === undefined) return false;
  const version = [parts["major"], parts["minor"], parts["patch"]].map(Number);
  const order =
    version
      .map((part, place) => Math.sign(part - (FINDS_AS_THE_GATEWAY_COUNTS[place] ?? 0)))
      .find((sign) => sign !== 0) ?? 0;
  return order > 0 || (order === 0 && parts["prerelease"] === undefined);
};

export const makeServerConfig = (input: {
  readonly environment: ExecutionEnvironmentDescriptor;
  readonly auth: ServerAuthDescriptor;
  readonly paths: GatewayPaths;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly keybindings?: ResolvedKeybindingsConfig;
  readonly findInThread: boolean;
  readonly personId: string;
  /** Whether the device may create projects: New project shows only then. */
  readonly createsProjects: boolean;
}): ServerConfig => ({
  scratchWorkspaceRoot: personProjectPaths(input.personId).scratchWorkspaceRoot,
  ...(input.createsProjects
    ? { newProjectsRoot: personProjectPaths(input.personId).newProjectsRoot }
    : {}),
  environment: input.environment,
  auth: input.auth,
  cwd: input.paths.directory,
  // Personal rules live in SQLite; this path remains a diagnostic label, not a host file.
  keybindingsConfigPath: input.paths.keybindingsConfigPath,
  keybindings: input.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
  issues: [],
  providers: input.providers,
  // Nothing opens on the machine Mend runs on.
  availableEditors: [],
  observability: {
    logsDirectoryPath: input.paths.logsDirectoryPath,
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: input.settings,
  // The shell and thread subscriptions send `synchronized` after their catch-up when asked
  // (`rpc.ts`), as t3code's own server does, so a resuming client knows when it has caught up.
  shellResumeCompletionMarker: true,
  threadResumeCompletionMarker: true,
  threadFind: input.findInThread,
  threadFindProgressive: input.findInThread,
});

/** The `welcome` lifecycle event: nothing to bootstrap, so the bootstrap is complete. */
export const makeWelcome = (input: {
  readonly environment: ExecutionEnvironmentDescriptor;
  readonly paths: GatewayPaths;
}): ServerLifecycleWelcomePayload => ({
  environment: input.environment,
  cwd: input.paths.directory,
  projectName: input.environment.label,
  bootstrapStatus: "complete",
});
