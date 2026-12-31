import { CopyField } from "@mend/ui/components/copy-field";
import { Lump } from "@mend/ui/components/lump";

import { useInbox } from "#/components/inbox-provider.tsx";
import { PhoneBack } from "#/components/phone-tabs.tsx";
import { NotFoundScreen, QueryPending } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { lumpOf } from "#/components/sidebar-inbox.tsx";
import { landingOf, type Reader, saveOf, stateWord, titleOf } from "#/lib/inbox.ts";
import { since } from "#/lib/time.ts";

/**
 * A session, as its summary tells it: what it is, where it has got to, and its change. The
 * conversation, the change itself and the terminal come in the pieces after this one
 * (docs/blood-phase4.md, 4.2a); until then the page says how to follow it from a terminal.
 */
export function SessionPage({ id, me }: { readonly id: string; readonly me: Reader }) {
  const inbox = useInbox();
  const s = inbox.sessions.get(id);
  if (s === undefined) {
    if (inbox.status === "loading") return <QueryPending what="the session" />;
    // Not among those the person sees: as a missing one (docs/blood-access.md).
    return <NotFoundScreen />;
  }
  const short = s.id.slice(0, 8);
  const landing = landingOf(s.landing);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-header shrink-0 items-center gap-2 border-b px-4 lg:px-6">
        <PhoneBack to="/" label="Inbox" />
        <Lump status={lumpOf(s, me)} />
        <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
          {titleOf(s)}
        </h1>
        <span className={saveOf(s) === "not_saved" || stateWord(s, me) === "Waiting on you" ? "ml-auto text-row whitespace-nowrap text-warning" : "ml-auto text-row whitespace-nowrap text-muted-foreground"}>
          {saveOf(s) === "not_saved" ? "Work not saved" : stateWord(s, me)}
        </span>
      </header>
      <div className="mx-auto w-full max-w-settings pt-6 pb-16 lg:px-8">
        <SettingSection title="Session">
          <SettingRow label="Project" description={s.project_name} />
          <SettingRow label="Agent" description={s.agent === "claude" ? "Claude Code" : "Codex"} />
          {s.owner_id === me.id ? null : <SettingRow label="Started by" description={s.owner_name} />}
          <SettingRow label="Last activity" description={since(s.active_at === "" ? s.created_at : s.active_at)} />
          <SettingRow label="Change" description={s.files === 0 ? "No change yet." : `${s.files === 1 ? "1 file" : `${s.files} files`}, +${s.added} −${s.removed}`} />
          {landing === null ? null : <SettingRow label="Landing" description={landing.words} />}
        </SettingSection>
        <SettingSection title="Follow it from a terminal" description="The conversation comes to the console next. Until then, the mend command shows it as it goes, and its change.">
          <SettingRow label="The conversation" control={<CopyField value={`mend attach ${short}`} />} layout="stack" />
          <SettingRow label="The change" control={<CopyField value={`mend diff ${short}`} />} layout="stack" />
        </SettingSection>
      </div>
    </div>
  );
}
