import type { LinkProps } from "@tanstack/react-router";
import {
  BellIcon,
  BlocksIcon,
  Building2Icon,
  CircleUserRoundIcon,
  ContainerIcon,
  FileCodeIcon,
  FolderGit2Icon,
  FolderIcon,
  KeyRoundIcon,
  LaptopIcon,
  LayersIcon,
  LinkIcon,
  LockIcon,
  LogsIcon,
  MonitorSmartphoneIcon,
  PlugIcon,
  SailboatIcon,
  ScrollTextIcon,
  ServerCogIcon,
  ServerIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareTerminalIcon,
  SunMoonIcon,
  UserRoundIcon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { laterPage } from "#/lib/later-pages";
import { settingsPage, type SettingsPageId, settingsPathOf } from "#/lib/settings-pages";

/**
 * Where each settings page's entry goes, in the settings sidebar and the phone's Settings tab.
 * A page whose route exists links to it by name; every other page goes through `laterPage()` to
 * its own address, which shows not found inside Settings until its route PR switches its line
 * here (route PRs 38 to 58). A project's page takes the project: its `case` returns
 * `projectPage("/projects/$projectId/settings/<slug>", projectId)`.
 */
export const settingsLink = (id: SettingsPageId, projectId?: string): LinkProps => {
  switch (id) {
    case "a-profile":
      return { to: "/settings/profile" };
    case "a-logins":
      return { to: "/settings/agent-logins" };
    case "a-mcp":
      return { to: "/settings/mcp-servers" };
    case "a-skills":
      return { to: "/settings/skills" };
    case "a-notifications":
      return { to: "/settings/notifications" };
    case "a-automation":
      return { to: "/settings/automation" };
    case "a-apps":
      return { to: "/settings/connected-apps" };
    case "a-devices":
      return { to: "/settings/devices" };
    case "a-compute":
      return { to: "/settings/compute" };
    case "a-dotfiles":
      return { to: "/settings/dotfiles" };
    case "a-appearance":
      return { to: "/settings/appearance" };
    case "o-image":
      return { to: "/settings/organization/workspace-image" };
    case "o-runtime":
      return { to: "/settings/organization/runtime" };
    case "o-access":
      return { to: "/settings/organization/access-policies" };
    case "o-boat":
      return { to: "/settings/organization/boat" };
    case "o-folders":
      return { to: "/settings/organization/folders" };
    case "o-projects":
      return { to: "/settings/organization/projects" };
    case "o-integrations":
      return { to: "/settings/organization/integrations" };
    case "o-audit":
      return { to: "/settings/organization/audit-log" };
    case "o-general":
      return { to: "/settings/organization" };
    case "o-members":
      return { to: "/settings/organization/members" };
    case "s-server":
      return { to: "/settings/server" };
    case "s-logs":
      return { to: "/settings/server-logs" };
    case "p-general":
      return projectPage("/projects/$projectId/settings/general", id, projectId);
    case "p-repositories":
      return projectPage("/projects/$projectId/settings/repositories", id, projectId);
    case "p-workspace":
      return projectPage("/projects/$projectId/settings/workspace", id, projectId);
    case "p-folders":
      return projectPage("/projects/$projectId/settings/folders", id, projectId);
    case "p-only-you":
      return projectPage("/projects/$projectId/settings/only-you", id, projectId);
    case "p-services":
      return projectPage("/projects/$projectId/settings/services", id, projectId);
    case "p-secrets":
      return projectPage("/projects/$projectId/settings/secrets", id, projectId);
    default:
      return laterPage(settingsPathOf(settingsPage(id), projectId).slice(1));
  }
};

/**
 * A project's page by its route, once its project is known; without one (a link drawn before the
 * project is read), the page's own address through `laterPage()`.
 */
const projectPage = (
  to: Extract<NonNullable<LinkProps["to"]>, `/projects/$projectId/settings/${string}`>,
  id: SettingsPageId,
  projectId: string | undefined,
): LinkProps =>
  projectId === undefined
    ? laterPage(settingsPathOf(settingsPage(id)).slice(1))
    : { to, params: { projectId } };

/**
 * Each page's icon, as the canvas's sidebar draws it. A project's pages show theirs only in the
 * phone's list of the project's pages (Doop "Phone · Settings · Project · checkout-api"); the desk's
 * sidebar lists them under the project without one.
 */
export const SETTINGS_ICONS: Partial<Record<SettingsPageId, ReactNode>> = {
  "a-profile": <CircleUserRoundIcon />,
  "a-logins": <KeyRoundIcon />,
  "a-devices": <MonitorSmartphoneIcon />,
  "a-compute": <LaptopIcon />,
  "a-dotfiles": <FileCodeIcon />,
  "a-mcp": <PlugIcon />,
  "a-skills": <SparklesIcon />,
  "a-notifications": <BellIcon />,
  "a-automation": <WorkflowIcon />,
  "a-apps": <LinkIcon />,
  "a-appearance": <SunMoonIcon />,
  "o-general": <Building2Icon />,
  "o-members": <UsersIcon />,
  "o-image": <LayersIcon />,
  "o-runtime": <ContainerIcon />,
  "o-access": <ShieldCheckIcon />,
  "o-boat": <SailboatIcon />,
  "o-integrations": <BlocksIcon />,
  "o-folders": <FolderIcon />,
  "o-projects": <FolderGit2Icon />,
  "o-audit": <ScrollTextIcon />,
  "p-general": <SlidersHorizontalIcon />,
  "p-repositories": <FolderGit2Icon />,
  "p-workspace": <SquareTerminalIcon />,
  "p-services": <ServerCogIcon />,
  "p-secrets": <LockIcon />,
  "p-folders": <FolderIcon />,
  "p-only-you": <UserRoundIcon />,
  "s-server": <ServerIcon />,
  "s-logs": <LogsIcon />,
};
