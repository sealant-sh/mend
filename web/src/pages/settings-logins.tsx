import { Banner, InlineAlert } from "@mend/ui/components/banner";
import { CopyField } from "@mend/ui/components/copy-field";
import { Segmented } from "@mend/ui/components/segmented";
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
import type { LoginView } from "#/api/generated.ts";
import { connectLogin, removeLogin } from "#/api/routes.ts";
import { useFocusAfterChange } from "#/components/focus-back.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { GitLoginsSection } from "#/pages/git-logins.tsx";
import { failureOf, loginsQuery } from "#/lib/queries.ts";
import { day, since } from "#/lib/time.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * Settings → Logins: the agent logins the person's sessions run on, and their Git logins
 * (git-logins.tsx), kept sealed by the server and never shown again (docs/blood-agents.md). As
 * today's Mend draws the page: a row for each agent, Connect… or Replace… opening a dialog, Remove with a confirmation. In the browser a login is an
 * API key, a Claude setup token, or a Codex login file; `mend connect` on a computer of one's own
 * does the same from a terminal.
 */

export type Agent = "codex" | "claude";

export const AGENT_NAMES: Readonly<Record<Agent, string>> = { codex: "Codex", claude: "Claude Code" };

/** The ways each agent's login is given in the browser, by the server's `kind`. */
export const KINDS: Readonly<Record<Agent, ReadonlyArray<{ readonly kind: string; readonly label: string }>>> = {
  codex: [
    { kind: "api_key", label: "API key" },
    { kind: "subscription", label: "Login file" },
  ],
  claude: [
    { kind: "token", label: "Setup token" },
    { kind: "api_key", label: "API key" },
  ],
};

/** What a login is, in a line: its kind, the end of a key, the endpoint's host. */
export const loginLine = (l: LoginView, now: Date): string => {
  const hint = l.hint === undefined || l.hint === "" ? "" : ` ending ${l.hint}`;
  const host = l.endpoint_host === undefined || l.endpoint_host === "" ? "" : `, to ${l.endpoint_host}`;
  const what = l.kind === "subscription" ? "A subscription" : l.kind === "token" ? `A setup token${hint}` : `An API key${hint}${host}`;
  return `${what}, connected ${since(l.connected_at, now)}.`;
};

/** What a login's state means for the person, when it needs them. */
export const loginTrouble = (l: LoginView): Words | null => {
  if (l.state === "refused") {
    return { title: "The provider refused this login.", detail: `${l.why === undefined || l.why === "" ? "" : `${sentence(l.why)} `}Sessions wait until you connect it again.` };
  }
  if (l.state !== "ok") return { title: `This login is ${l.state}.`, detail: "Connect it again if your sessions wait for it." };
  if (l.refresh_error !== undefined && l.refresh_error !== "") {
    const until = l.expires_at === undefined || l.expires_at === "" ? "" : ` It works until ${day(l.expires_at)}.`;
    return { title: "Mend couldn't refresh this login.", detail: `${sentence(l.refresh_error)}${until} Mend tries again on its own.` };
  }
  return null;
};

/** What a refused connect says, by the server's code. */
export const connectWords = (f: Failure): Words => {
  if (f.kind === "refused") {
    if (f.code === "no_logins") {
      return { title: "This server keeps no logins.", detail: "Its operator started it without the key that seals them (--store-key-file). mend server start does that on its own; ask whoever runs this server." };
    }
    if (f.code === "cannot_refresh") return { title: "Mend can't keep a Codex subscription here.", detail: `${sentence(f.message)} Connect an API key instead.` };
    if (f.status === 400 && f.message !== "") return { title: "Mend didn't take this login.", detail: sentence(f.message) };
  }
  return failureWords(f, "Connecting the login");
};

export function LoginsSettings() {
  const logins = useQuery(loginsQuery());
  const [noLogins, setNoLogins] = useState(false);
  const now = new Date();
  return (
    <SettingsPage
      page="logins"
      intro="The logins your sessions run on. The server keeps them sealed, gives each workspace only what it needs, and never shows them again."
      banner={
        noLogins ? (
          <Banner tone="warning" title="This server keeps no logins.">
            Its operator started it without the key that seals them. Sessions can't run an agent until it does.
          </Banner>
        ) : undefined
      }
    >
      <SettingSection title="Agent logins" description="One login for each agent. Each session runs on the login of the person who started it.">
        {logins.isPending ? (
          <QueryPending what="your logins" />
        ) : logins.data === undefined ? (
          <QueryError failure={failureOf(logins.error)} what="your logins" retry={() => void logins.refetch()} retrying={logins.isFetching} />
        ) : (
          <>
            {logins.isError ? <QueryStale failure={failureOf(logins.error)} what="your logins" retry={() => void logins.refetch()} retrying={logins.isFetching} /> : null}
            {(["codex", "claude"] as const).map((agent) => (
              <LoginRow key={agent} agent={agent} login={logins.data.logins.find((l) => l.agent === agent) ?? null} now={now} onNoLogins={() => setNoLogins(true)} />
            ))}
          </>
        )}
      </SettingSection>
      <GitLoginsSection onNoLogins={() => setNoLogins(true)} />
      <SettingSection title="From a terminal" description="The mend command connects the same logins from a computer of your own, Codex's sign-in included.">
        <SettingRow label="Codex" control={<CopyField value="mend connect codex" />} layout="stack" />
        <SettingRow label="Claude Code" control={<CopyField value="mend connect claude" />} layout="stack" />
        <SettingRow label="GitHub" control={<CopyField value="mend connect github" />} layout="stack" />
        <SettingRow label="GitLab" control={<CopyField value="mend connect gitlab" />} layout="stack" />
      </SettingSection>
    </SettingsPage>
  );
}

function LoginRow({ agent, login, now, onNoLogins }: { readonly agent: Agent; readonly login: LoginView | null; readonly now: Date; readonly onNoLogins: () => void }) {
  const queryClient = useQueryClient();
  const [connecting, setConnecting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  // A removed login's row has no Remove…: focus goes to the logins, once they are read again.
  const after = useFocusAfterChange<HTMLButtonElement>();
  const name = AGENT_NAMES[agent];
  const trouble = login === null ? null : loginTrouble(login);
  const opener = login === null ? "Connect…" : login.state === "refused" ? "Reconnect…" : "Replace…";
  const remove = async () => {
    setPending(true);
    const r = await removeLogin(agent);
    if (r.ok) {
      setRemoveFailed(null);
      await queryClient.invalidateQueries({ queryKey: ["logins"] });
      after.made();
    } else setRemoveFailed(failureWords(r.failure, "Removing the login"));
    setPending(false);
    setRemoving(false);
  };
  return (
    <>
      <SettingRow
        layout="stack"
        label={name}
        description={login === null ? `Not connected. Your ${name} sessions wait until you connect a login.` : loginLine(login, now)}
        note={
          trouble !== null ? (
            <InlineAlert tone="warning" title={trouble.title}>
              {trouble.detail}
            </InlineAlert>
          ) : removeFailed !== null ? (
            <InlineAlert title={removeFailed.title}>{removeFailed.detail}</InlineAlert>
          ) : null
        }
        control={
          <>
            {login === null ? null : (
              <Button
                ref={after.ref}
                variant="ghost"
                className="max-lg:h-11"
                onClick={() => {
                  after.arm();
                  setRemoving(true);
                }}
              >
                Remove…
              </Button>
            )}
            <Button variant="outline" className="max-lg:h-11" onClick={() => setConnecting(true)} aria-label={`${opener.replace("…", "")} ${name}…`}>
              {opener}
            </Button>
          </>
        }
      />
      {connecting ? (
        <ConnectDialog
          agent={agent}
          replacing={login !== null}
          onClose={() => setConnecting(false)}
          onNoLogins={onNoLogins}
          onDone={async () => {
            setConnecting(false);
            await queryClient.invalidateQueries({ queryKey: ["logins"] });
          }}
        />
      ) : null}
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent finalFocus={after.finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove your {name} login?</AlertDialogTitle>
            <AlertDialogDescription>
              Your {name} sessions stop running their agent: a turn running now ends, and the next waits until you connect a login. Workspaces keep their
              files.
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

/** The most bytes of a login this page sends: `api.MAX_SECRET_BYTES`. */
const MAX_FILE = 32 * 1024;

function ConnectDialog({ agent, replacing, onClose, onDone, onNoLogins }: { readonly agent: Agent; readonly replacing: boolean; readonly onClose: () => void; readonly onDone: () => void; readonly onNoLogins: () => void }) {
  const kinds = KINDS[agent];
  const [kind, setKind] = useState(kinds[0]?.kind ?? "api_key");
  const [secret, setSecret] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [fileName, setFileName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const [pending, setPending] = useState(false);
  const secretRef = useRef<HTMLInputElement>(null);
  const name = AGENT_NAMES[agent];

  const pick = async (file: File | undefined) => {
    setProblem(null);
    if (file === undefined) return;
    if (file.size > MAX_FILE) {
      setProblem("That file is larger than a Codex login file can be. Pick auth.json from your Codex folder.");
      return;
    }
    setFileName(file.name);
    setSecret(await file.text());
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    if (secret.trim() === "") {
      setProblem(kind === "subscription" ? "Pick your Codex login file." : kind === "token" ? "Paste the setup token." : "Paste the API key.");
      secretRef.current?.focus();
      return;
    }
    setPending(true);
    setFailure(null);
    const r = await connectLogin({ agent, kind, secret: secret.trim(), ...(kind === "api_key" && endpoint.trim() !== "" ? { endpoint: endpoint.trim() } : {}) });
    setPending(false);
    if (r.ok) {
      // The secret leaves the page's memory as soon as the server has it.
      setSecret("");
      onDone();
      return;
    }
    if (r.failure.kind === "refused" && r.failure.code === "no_logins") onNoLogins();
    setFailure(connectWords(r.failure));
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <form onSubmit={(event) => void submit(event)} noValidate aria-label={`Connect ${name}`}>
          <DialogHeader>
            <DialogTitle>
              {replacing ? "Replace" : "Connect"} your {name} login
            </DialogTitle>
            <DialogDescription>
              {replacing ? `The new login takes the old one's place in every ${name} session. ` : ""}Mend seals it at once and never shows it again.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 mb-6">
            <FieldGroup>
              {/* The kit's unselected option is muted grey on the muted fill, 4.4:1: under AA. */}
              <Segmented
                className="text-foreground-2 *:data-[slot=segmented-item]:flex-none"
                aria-label="How to connect"
                value={kind}
                options={kinds.map((k) => ({ value: k.kind, label: k.label }))}
                onValueChange={(v) => {
                  setKind(v);
                  setSecret("");
                  setFileName("");
                  setProblem(null);
                }}
              />
              {kind === "subscription" ? (
                <Field>
                  <FieldLabel htmlFor="login-file">Codex login file</FieldLabel>
                  <Input id="login-file" ref={secretRef} type="file" accept=".json,application/json" onChange={(e) => void pick(e.target.files?.[0])} aria-invalid={problem === null ? undefined : true} aria-describedby="login-file-hint" />
                  {problem === null ? (
                    <FieldDescription id="login-file-hint">
                      {fileName === "" ? "auth.json from a Codex that is signed in, in ~/.codex on that computer. Mend keeps a copy of its own and refreshes it." : `${fileName} is ready to send.`}
                    </FieldDescription>
                  ) : (
                    <FieldError id="login-file-hint">{problem}</FieldError>
                  )}
                </Field>
              ) : (
                <Field>
                  <FieldLabel htmlFor="login-secret">{kind === "token" ? "Setup token" : "API key"}</FieldLabel>
                  <Input
                    id="login-secret"
                    ref={secretRef}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    aria-invalid={problem === null ? undefined : true}
                    aria-describedby="login-secret-hint"
                  />
                  {problem === null ? (
                    <FieldDescription id="login-secret-hint">
                      {kind === "token" ? "From claude setup-token, on a computer where Claude Code is signed in. It lasts a year." : agent === "codex" ? "An OpenAI API key, billed per token." : "An Anthropic API key, billed per token."}
                    </FieldDescription>
                  ) : (
                    <FieldError id="login-secret-hint">{problem}</FieldError>
                  )}
                </Field>
              )}
              {kind === "api_key" ? (
                <Field>
                  <FieldLabel htmlFor="login-endpoint">Endpoint (optional)</FieldLabel>
                  <Input id="login-endpoint" type="url" inputMode="url" spellCheck={false} value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://gateway.example.com" aria-describedby="login-endpoint-hint" />
                  <FieldDescription id="login-endpoint-hint">For a gateway in front of the provider. Leave it empty for the provider itself.</FieldDescription>
                </Field>
              ) : null}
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
              {pending ? "Connecting…" : replacing ? "Replace login" : "Connect login"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
