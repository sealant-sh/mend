import { useSuspenseQuery } from "@tanstack/react-query";

import { showsOrganizations } from "#/components/account-menus.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { meQuery } from "#/lib/session.ts";

/** Settings → Account: who you are on this server, and what you sign in with. */
export function AccountSettings() {
  const me = useSuspenseQuery(meQuery()).data;
  return (
    <SettingsPage page="account" intro="Who you are on this server, and what you sign in with.">
      <SettingSection title="Profile">
        <SettingRow label="Name" description={me.name} />
        <SettingRow label="Login" description={<span className="font-mono break-all text-foreground">{me.login ?? ""}</span>} />
        {showsOrganizations(me) ? <SettingRow label="Organization" description={me.organization_name} /> : null}
        <SettingRow label="Role" description={me.role === "owner" ? "Owner" : "Member"} />
        {me.operator ? <SettingRow label="Server" description="You are this server's operator." /> : null}
      </SettingSection>
    </SettingsPage>
  );
}
