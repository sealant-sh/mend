import { InlineAlert } from "@mend/ui/components/banner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@mend/ui/components/ui/alert-dialog";
import { Button } from "@mend/ui/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@mend/ui/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { GitLoginView } from "#/api/generated.ts";
import { connectGitLogin, removeGitLogin } from "#/api/routes.ts";
import { useFocusAfterChange } from "#/components/focus-back.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection } from "#/components/settings/settings-page.tsx";
import { failureOf, gitLoginsQuery } from "#/lib/queries.ts";
import { day, since } from "#/lib/time.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * Settings → Logins' Git logins: a personal access token for each forge host, which the server
 * checks with the forge before it keeps it, and seals (docs/blood-git-logins.md). The server lends
 * it to each of the person's sessions' proxies for their projects' repositories, asking first in a
 * project someone else made; removing it takes it back from running sessions at once.
 */

export type Forge = "github" | "gitlab";

export const FORGE_NAMES: Readonly<Record<Forge, string>> = { github: "GitHub", gitlab: "GitLab" };

const DEFAULT_HOSTS: Readonly<Record<Forge, string>> = { github: "github.com", gitlab: "gitlab.com" };

const forgeOf = (name: string): Forge => (name === "gitlab" ? "gitlab" : "github");

/** "GitHub", or "GitHub at git.example.com" for a host of its own. */
export const forgeAt = (forge: Forge, host: string): string => {
  const name = FORGE_NAMES[forge];
  return host === "" || host === DEFAULT_HOSTS[forge] ? name : `${name} at ${host}`;
};

const filled = (s: string | undefined): s is string => s !== undefined && s !== "";

/** What a Git login is, in a line: whose, where, the end of its token, when it lapses. */
export const gitLoginLine = (l: GitLoginView, now: Date): string => {
  const hint = filled(l.hint) ? `, a token ending ${l.hint}` : "";
  const lapses = filled(l.expires_at) ? ` It lapses on ${day(l.expires_at)}.` : "";
  const scopes = filled(l.scopes) ? ` Its scopes: ${l.scopes}.` : "";
  return `${l.account} on ${l.host}${hint}, connected ${since(l.connected_at, now)}.${lapses}${scopes}`;
};

/** What a refused connect says, by the server's code, in the console's own words. */
export const gitConnectWords = (f: Failure, forge: Forge, host: string): Words => {
  const where = forgeAt(forge, host);
  if (f.kind === "refused") {
    switch (f.code) {
      case "refused":
        return { title: `${where} refused the token.`, detail: "It may have expired or been revoked, or be a token for another forge. Nothing was connected." };
      case "sso":
        return {
          title: "Single sign-on hasn't approved this token.",
          detail: `${where} took the token, but an organization of yours enforces single sign-on. On GitHub, open the token, choose Configure SSO, and approve it for that organization. Then connect it again. Nothing was connected.`,
        };
      case "unchecked":
        return {
          title: `Mend couldn't check the token with ${host === "" ? DEFAULT_HOSTS[forge] : host}.`,
          detail: `Nothing there answered as ${FORGE_NAMES[forge]} does. Check the host. For a forge on your own network, whoever runs this server must let it in with --forge-host. Nothing was connected.`,
        };
      case "busy":
        return { title: "Mend is checking another Git login.", detail: "The server checks one of yours at a time, and only a few in all. Try again in a second." };
      case "no_logins":
        return { title: "This server keeps no logins.", detail: "Its operator started it without the key that seals them (--store-key-file). mend server start does that on its own; ask whoever runs this server." };
      case "invalid":
        if (f.message !== "") return { title: "Mend didn't take this login.", detail: sentence(f.message) };
    }
  }
  return failureWords(f, "Connecting the login");
};

/** The longest wait a busy answer gets before the one try again on its own. */
const MAX_BUSY_WAIT_S = 5;

export function GitLoginsSection({ onNoLogins }: { readonly onNoLogins: () => void }) {
  const logins = useQuery(gitLoginsQuery());
  const [connecting, setConnecting] = useState<{ readonly forge: Forge; readonly host: string } | null>(null);
  const queryClient = useQueryClient();
  const now = new Date();
  return (
    <SettingSection
      title="Git logins"
      description="A token for each forge you clone from. Mend asks the forge whose each token is before it keeps it, then lends it to your sessions' proxies, so a private repository clones and no workspace holds the token. In a project someone else made, Mend asks you first."
    >
      {logins.isPending ? (
        <QueryPending what="your Git logins" />
      ) : logins.data === undefined ? (
        <QueryError failure={failureOf(logins.error)} what="your Git logins" retry={() => void logins.refetch()} retrying={logins.isFetching} />
      ) : (
        <>
          {logins.isError ? <QueryStale failure={failureOf(logins.error)} what="your Git logins" retry={() => void logins.refetch()} retrying={logins.isFetching} /> : null}
          {logins.data.logins.map((l) => (
            <GitLoginRow key={l.host} login={l} now={now} onReplace={() => setConnecting({ forge: forgeOf(l.forge), host: l.host })} />
          ))}
        </>
      )}
      <SettingRow
        layout="stack"
        label={logins.data === undefined || logins.data.logins.length === 0 ? "No Git logins yet" : "Another forge"}
        description="GitHub or GitLab, or a server of either of your own."
        control={
          <>
            <Button variant="outline" className="max-lg:h-11" onClick={() => setConnecting({ forge: "github", host: "" })}>
              Connect GitHub…
            </Button>
            <Button variant="outline" className="max-lg:h-11" onClick={() => setConnecting({ forge: "gitlab", host: "" })}>
              Connect GitLab…
            </Button>
          </>
        }
      />
      {connecting === null ? null : (
        <GitConnectDialog
          forge={connecting.forge}
          host={connecting.host}
          replacing={logins.data?.logins.some((l) => l.host === connecting.host) ?? false}
          onClose={() => setConnecting(null)}
          onNoLogins={onNoLogins}
          onDone={async () => {
            setConnecting(null);
            await queryClient.invalidateQueries({ queryKey: ["git-logins"] });
          }}
        />
      )}
    </SettingSection>
  );
}

function GitLoginRow({ login, now, onReplace }: { readonly login: GitLoginView; readonly now: Date; readonly onReplace: () => void }) {
  const queryClient = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  // A removed login's row goes: focus goes to the Git logins, once they are read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  const forge = forgeOf(login.forge);
  const where = forgeAt(forge, login.host);
  const refused = login.state === "refused";
  const remove = async () => {
    setPending(true);
    const r = await removeGitLogin(login.host);
    // A login already gone (404) is what the person asked for: the list says so.
    if (r.ok || (r.failure.kind === "refused" && r.failure.status === 404)) {
      setRemoveFailed(null);
      await queryClient.invalidateQueries({ queryKey: ["git-logins"] });
      after.made();
    } else setRemoveFailed(failureWords(r.failure, "Removing the login"));
    setPending(false);
    setRemoving(false);
  };
  return (
    <>
      <SettingRow
        layout="stack"
        label={where}
        description={gitLoginLine(login, now)}
        note={
          refused ? (
            <InlineAlert tone="warning" title={`${where} refused this token.`}>
              {filled(login.why) ? `${sentence(login.why)} ` : ""}Connect a new one to use it again.
            </InlineAlert>
          ) : removeFailed !== null ? (
            <InlineAlert title={removeFailed.title}>{removeFailed.detail}</InlineAlert>
          ) : null
        }
        control={
          <>
            <Button
              ref={after.ref}
              variant="ghost"
              className="max-lg:h-11"
              onClick={() => {
                after.arm();
                setRemoving(true);
              }}
              aria-label={`Remove ${where}…`}
            >
              Remove…
            </Button>
            <Button variant="outline" className="max-lg:h-11" onClick={onReplace} aria-label={`${refused ? "Reconnect" : "Replace"} ${where}…`}>
              {refused ? "Reconnect…" : "Replace…"}
            </Button>
          </>
        }
      />
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove your Git login for {login.host}?</AlertDialogTitle>
            <AlertDialogDescription>
              Mend forgets the token and takes it back from your running sessions at once. Their next fetch of a private repository on {login.host} fails until you connect a login again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            {/* Not the dialog's own action, which closes it at once: it closes once the logins are read again. */}
            <Button variant="destructive" className="max-lg:h-11" disabled={pending} onClick={() => void remove()}>
              {pending ? "Removing…" : "Remove login"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function GitConnectDialog({
  forge,
  host: given,
  replacing,
  onClose,
  onDone,
  onNoLogins,
}: {
  readonly forge: Forge;
  readonly host: string;
  readonly replacing: boolean;
  readonly onClose: () => void;
  readonly onDone: () => void;
  readonly onNoLogins: () => void;
}) {
  const [host, setHost] = useState(given === DEFAULT_HOSTS[forge] ? "" : given);
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const tokenRef = useRef<HTMLInputElement>(null);
  const name = FORGE_NAMES[forge];

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    if (token.trim() === "") {
      setProblem("Paste the token.");
      tokenRef.current?.focus();
      return;
    }
    setPending(true);
    setFailure(null);
    const draft = { forge, token: token.trim(), ...(host.trim() === "" ? {} : { host: host.trim() }) };
    let r = await connectGitLogin(draft);
    // Busy is the server's limit on checks at once, not a word on the token: one try again on its
    // own after the wait it asks for, and the busy words only if that is busy too.
    if (!r.ok && r.failure.kind === "refused" && r.failure.code === "busy") {
      await sleep(Math.min(r.failure.retryAfter ?? 1, MAX_BUSY_WAIT_S) * 1000);
      r = await connectGitLogin(draft);
    }
    setPending(false);
    if (r.ok) {
      // The token leaves the page's memory as soon as the server has it.
      setToken("");
      onDone();
      return;
    }
    if (r.failure.kind === "refused" && r.failure.code === "no_logins") onNoLogins();
    setFailure(gitConnectWords(r.failure, forge, host.trim()));
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <form onSubmit={(event) => void submit(event)} noValidate aria-label={`Connect ${name}`}>
          <DialogHeader>
            <DialogTitle>
              {replacing ? "Replace" : "Connect"} a {name} login
            </DialogTitle>
            <DialogDescription>
              {replacing ? "The new token takes the old one's place for this host. " : ""}Mend asks {name} whose the token is, keeps it sealed, and never shows it again.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 mb-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="git-host">Host (optional)</FieldLabel>
                <Input
                  id="git-host"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder={DEFAULT_HOSTS[forge]}
                  aria-describedby="git-host-hint"
                />
                <FieldDescription id="git-host-hint">
                  {forge === "github" ? "For GitHub Enterprise Server" : "For a GitLab of your own"}, its host name, with :port when it isn't 443. Leave it empty for {DEFAULT_HOSTS[forge]}.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="git-token">Personal access token</FieldLabel>
                <Input
                  id="git-token"
                  ref={tokenRef}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  aria-invalid={problem === null ? undefined : true}
                  aria-describedby="git-token-hint"
                />
                {problem === null ? (
                  <FieldDescription id="git-token-hint">One you make in your {name} settings.</FieldDescription>
                ) : (
                  <FieldError id="git-token-hint">{problem}</FieldError>
                )}
              </Field>
              {failure === null ? null : (
                <InlineAlert title={failure.title} role="alert">
                  {failure.detail}
                </InlineAlert>
              )}
            </FieldGroup>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? `Checking with ${name}…` : replacing ? "Replace login" : "Connect login"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
