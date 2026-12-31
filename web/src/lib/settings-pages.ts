/**
 * The settings pages, each in one home (today's Mend, ADR 0025): its path, its name, the group it
 * sits in, and who it is for, which its audience line says. The settings sidebar and the phone's
 * list of settings are drawn from this.
 */

export type SettingsGroup = "account" | "organization";

export type SettingsAudience = "you" | "organization";

export interface SettingsPageInfo {
  readonly id: "account" | "logins" | "people";
  readonly path: "/settings/account" | "/settings/logins" | "/settings/people";
  readonly label: string;
  readonly group: SettingsGroup;
  readonly audience: SettingsAudience;
}

export const SETTINGS_PAGES: ReadonlyArray<SettingsPageInfo> = [
  { id: "account", path: "/settings/account", label: "Account", group: "account", audience: "you" },
  { id: "logins", path: "/settings/logins", label: "Logins", group: "account", audience: "you" },
  { id: "people", path: "/settings/people", label: "People", group: "organization", audience: "organization" },
];

export const GROUP_NAMES: Readonly<Record<SettingsGroup, string>> = { account: "Account", organization: "Organization" };

export const audienceLine = (a: SettingsAudience): string => {
  switch (a) {
    case "you":
      return "Only you";
    case "organization":
      return "Everyone in the organization; its owners change it";
  }
};

export const settingsPage = (id: SettingsPageInfo["id"]): SettingsPageInfo => SETTINGS_PAGES.find((p) => p.id === id) ?? SETTINGS_PAGES[0]!;
