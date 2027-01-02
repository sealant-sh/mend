import { Button } from "@mend/ui/components/ui/button";
import { useSuspenseQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { showsOrganizations } from "#/components/account-menus.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { meQuery } from "#/lib/session.ts";

/** Loaded only when the person opens Delete account, keeping Settings › Account light. */
const AccountDeleteDialog = lazy(async () => ({ default: (await import("#/components/deletion-dialogs.tsx")).AccountDeleteDialog }));

/** Settings → Account: who you are on this server, and what you sign in with. */
export function AccountSettings() {
  const me = useSuspenseQuery(meQuery()).data;
  const [asking, setAsking] = useState(false);
  return (
    <SettingsPage page="account" intro="Who you are on this server, and what you sign in with.">
      <SettingSection title="Profile">
        <SettingRow label="Name" description={me.name} />
        <SettingRow label="Login" description={<span className="font-mono break-all text-foreground">{me.login ?? ""}</span>} />
        {showsOrganizations(me) ? <SettingRow label="Organization" description={me.organization_name} /> : null}
        <SettingRow label="Role" description={me.role === "owner" ? "Owner" : "Member"} />
        {me.operator ? <SettingRow label="Server" description="You are this server's operator." /> : null}
      </SettingSection>
      <SettingSection title="Deleting">
        <div className="flex items-start gap-8 border-b py-3.5 max-lg:flex-col max-lg:gap-3 max-lg:px-4">
          <p className="flex-1 text-row text-muted-foreground">Your personal data, keys, logins, and private projects go permanently. Sessions in shared projects stay for their organizations. This can't be undone.</p>
          <Button variant="outline" size="sm" className="text-destructive max-lg:h-11" onClick={() => setAsking(true)}>
            Delete account…
          </Button>
        </div>
        {asking ? (
          <Suspense fallback={null}>
            <AccountDeleteDialog
              self
              personId={me.person}
              label={me.login ?? me.name}
              onClose={() => setAsking(false)}
              onDeleted={() => {
                window.location.assign("/sign-in?reason=deleted_account");
              }}
            />
          </Suspense>
        ) : null}
      </SettingSection>
    </SettingsPage>
  );
}
