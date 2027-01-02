/**
 * The settings pages, each in one home (today's Mend, ADR 0025): its path, its name, the group it
 * sits in, and who it is for, which its audience line says. The settings sidebar and the phone's
 * list of settings are drawn from this.
 */

export type SettingsGroup = "account" | "organization" | "server";

export type SettingsAudience = "you" | "organization" | "owners" | "operator";

export interface SettingsPageInfo {
  readonly id: "account" | "logins" | "keys" | "organization" | "people" | "activity" | "server";
  readonly path: "/settings/account" | "/settings/logins" | "/settings/keys" | "/settings/organization" | "/settings/people" | "/settings/activity" | "/settings/server";
  readonly label: string;
  readonly group: SettingsGroup;
  readonly audience: SettingsAudience;
}

export const SETTINGS_PAGES: ReadonlyArray<SettingsPageInfo> = [
  { id: "account", path: "/settings/account", label: "Account", group: "account", audience: "you" },
  { id: "logins", path: "/settings/logins", label: "Logins", group: "account", audience: "you" },
  { id: "keys", path: "/settings/keys", label: "Access keys", group: "account", audience: "you" },
  { id: "organization", path: "/settings/organization", label: "Organization", group: "organization", audience: "organization" },
  { id: "people", path: "/settings/people", label: "People", group: "organization", audience: "organization" },
  { id: "activity", path: "/settings/activity", label: "Activity", group: "organization", audience: "owners" },
  { id: "server", path: "/settings/server", label: "Server", group: "server", audience: "operator" },
];

/** The groups a person's settings show: the server's only to its operator. */
export const groupsFor = (me: { readonly operator: boolean }): ReadonlyArray<SettingsGroup> => (me.operator ? ["account", "organization", "server"] : ["account", "organization"]);

export const GROUP_NAMES: Readonly<Record<SettingsGroup, string>> = { account: "Account", organization: "Organization", server: "Operator" };

export const audienceLine = (a: SettingsAudience): string => {
  switch (a) {
    case "you":
      return "Only you";
    case "organization":
      return "Everyone in the organization; its owners change it";
    case "owners":
      return "The organization's owners";
    case "operator":
      return "Only this server's operator";
  }
};

export const settingsPage = (id: SettingsPageInfo["id"]): SettingsPageInfo => SETTINGS_PAGES.find((p) => p.id === id) ?? SETTINGS_PAGES[0]!;
