import {
  isSentryCloudUrl,
  SENTRY_CLOUD_URLS,
  sentryConnectionIssue,
  type SentryConnectionStatus,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { Label } from "@mend/ui/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@mend/ui/components/ui/radio-group";
import { Spinner } from "@mend/ui/components/ui/spinner";
import { Switch } from "@mend/ui/components/ui/switch";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockIcon } from "lucide-react";
import { useId, useState } from "react";

import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { Overlay } from "../projects/overlay.tsx";
import { AppHeader } from "./app-header.tsx";
import { SentryMark } from "./brand-marks.tsx";
import { SettingRow } from "./setting-row.tsx";

const [SENTRY_IO, SENTRY_US, SENTRY_DE] = SENTRY_CLOUD_URLS;

const REGIONS = [
  { url: SENTRY_IO, label: "Any region (sentry.io)" },
  { url: SENTRY_US, label: "United States (us.sentry.io)" },
  { url: SENTRY_DE, label: "European Union (de.sentry.io)" },
] as const;

const hostOf = (url: string) => new URL(url).host;

/** Everything read through the connection is read again after it changes, and the audit log. */
const useRefresh = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries(trpc.sentry.pathFilter()),
      queryClient.invalidateQueries(trpc.organization.audit.pathFilter()),
    ]);
};

/**
 * Integrations → Sentry (Doop "S1", "S2"): one connection for the organization, set up by its
 * owners. The auth token is sent once and never shown again; everyone else reads what stands.
 */
export function SentrySection({ owner }: { readonly owner: boolean }) {
  const trpc = useTRPC();
  const phone = usePhone();
  const { organizationName } = useViewer();
  const status = useQuery(trpc.sentry.orgStatus.queryOptions());
  const [dialog, setDialog] = useState<"connect" | "disconnect" | null>(null);
  const close = () => setDialog(null);
  const size = phone ? "touch" : "default";

  if (status.isPending) {
    return (
      <AppHeader mark={<SentryMark />} name="Sentry" line="Checking whether Sentry is connected…" />
    );
  }
  if (status.isError) {
    return (
      <AppHeader
        mark={<SentryMark />}
        name="Sentry"
        line={failureWords(status.error, "Mend couldn't read the Sentry connection.")}
        control={
          <Button type="button" variant="outline" size={size} onClick={() => void status.refetch()}>
            Try again
          </Button>
        }
      />
    );
  }

  const { connection } = status.data;
  // A new key for each saved connection, so the form opens on what stands now.
  const connectDialog = owner ? (
    <ConnectSentryDialog
      key={connection === null ? "new" : `${connection.url}/${connection.organizationSlug}`}
      connection={connection}
      open={dialog === "connect"}
      onClose={close}
    />
  ) : null;

  if (connection === null) {
    return (
      <>
        <AppHeader
          mark={<SentryMark />}
          name="Sentry"
          line={
            owner
              ? "Not connected. Connect Sentry Cloud or your own Sentry server to give every session the sentry MCP server."
              : `${organizationName} hasn't connected Sentry. An owner connects it here.`
          }
          control={
            owner ? (
              <Button type="button" size={size} onClick={() => setDialog("connect")}>
                Connect Sentry…
              </Button>
            ) : undefined
          }
        />
        {connectDialog}
      </>
    );
  }

  return (
    <>
      <AppHeader
        mark={<SentryMark />}
        name="Sentry"
        line={`Connected to the ${connection.organizationName} organization on ${hostOf(connection.url)}. The sentry MCP server is active in new Claude, Codex, pi and Antigravity sessions. Choose the Sentry projects for each project in its General settings.`}
        note={
          <>
            <LockIcon aria-hidden />
            <span>The auth token is sealed at rest and never shown again.</span>
          </>
        }
        control={
          owner ? (
            <>
              <Button
                type="button"
                variant="outline"
                size={size}
                onClick={() => setDialog("connect")}
              >
                Replace token…
              </Button>
              <Button
                type="button"
                variant="outline"
                size={size}
                onClick={() => setDialog("disconnect")}
              >
                Disconnect…
              </Button>
            </>
          ) : undefined
        }
      />
      <SettingRow
        layout="stack"
        label="Server"
        description={
          isSentryCloudUrl(connection.url)
            ? "Sentry Cloud. Sessions read issues and traces from here."
            : "Your own Sentry server. Sessions read issues and traces from here."
        }
        control={
          <span className="font-mono text-sm break-all text-muted-foreground">
            {hostOf(connection.url)}
          </span>
        }
      />
      <VisibleProjectsRow />
      <SettingRow
        layout="stack"
        label="Token scopes"
        description="What Sentry lets the saved token do."
        control={
          <ul
            aria-label="Token scopes"
            className="flex flex-wrap justify-end gap-1.5 max-lg:justify-start"
          >
            {connection.scopes.map((scope) => (
              <li
                key={scope}
                className="rounded-md border border-border px-2 py-0.5 font-mono text-meta"
              >
                {scope}
              </li>
            ))}
          </ul>
        }
      />
      <AgentWritesRow connection={connection} owner={owner} />
      {connectDialog}
      {owner ? (
        <DisconnectSentryDialog
          organizationName={connection.organizationName}
          open={dialog === "disconnect"}
          onClose={close}
        />
      ) : null}
    </>
  );
}

/** How many Sentry projects the token opens: the first sign that it reads what it should. */
function VisibleProjectsRow() {
  const trpc = useTRPC();
  const phone = usePhone();
  const projects = useQuery({ ...trpc.sentry.projects.queryOptions(), retry: false });
  const label = "Projects Mend can see";
  if (projects.isError) {
    return (
      <SettingRow
        label={label}
        description={failureWords(projects.error, "Mend couldn't list the Sentry projects.")}
        control={
          <Button
            type="button"
            variant="outline"
            size={phone ? "touch" : "default"}
            onClick={() => void projects.refetch()}
          >
            Try again
          </Button>
        }
      />
    );
  }
  const count = projects.isPending
    ? "Reading…"
    : projects.data.projects.length === 1
      ? "1 project"
      : `${projects.data.truncated ? "More than " : ""}${projects.data.projects.length} projects`;
  return (
    <SettingRow
      label={label}
      description="Every project the token can read. Each Mend project picks its own."
      control={<span className="text-row text-muted-foreground">{count}</span>}
    />
  );
}

/** The owner's switch for agents resolving, assigning and commenting. It saves at once. */
function AgentWritesRow({
  connection,
  owner,
}: {
  readonly connection: SentryConnectionStatus;
  readonly owner: boolean;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const id = useId();
  const save = useMutation(
    trpc.sentry.setAgentWrites.mutationOptions({ onSuccess: () => refresh() }),
  );
  const on = save.isPending ? save.variables.allowed : connection.allowAgentWrites;
  return (
    <SettingRow
      label="Agents can change Sentry issues"
      labelFor={id}
      description={
        connection.tokenCanWrite
          ? "Off: sessions only read issues and traces. On: they can also resolve, assign and comment."
          : "Sessions only read issues and traces. The saved token has no event:write scope, so agents can't resolve, assign or comment."
      }
      note={
        save.isError ? (
          <p role="alert" className="text-destructive">
            {failureWords(save.error, "Mend couldn't save this. Try again.")}
          </p>
        ) : null
      }
      control={
        <Switch
          id={id}
          checked={on}
          disabled={!owner || save.isPending || !connection.tokenCanWrite}
          onCheckedChange={(allowed) => save.mutate({ allowed })}
        />
      }
    />
  );
}

function ConnectSentryDialog({
  connection,
  open,
  onClose,
}: {
  readonly connection: SentryConnectionStatus | null;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const id = useId();
  const savedUrl = connection?.url ?? SENTRY_IO;
  const savedInCloud = isSentryCloudUrl(savedUrl);
  const [cloud, setCloud] = useState(savedInCloud);
  const [region, setRegion] = useState<string>(savedInCloud ? savedUrl : SENTRY_IO);
  const [ownUrl, setOwnUrl] = useState(savedInCloud ? "" : savedUrl);
  const [organizationSlug, setOrganizationSlug] = useState(connection?.organizationSlug ?? "");
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const connect = useMutation(trpc.sentry.connect.mutationOptions());

  const url = cloud ? region : ownUrl;
  const complete = url.trim() !== "" && organizationSlug.trim() !== "" && token.trim() !== "";
  const action = connection === null ? "Connect Sentry" : "Replace token";

  const edited = () => {
    setProblem(null);
    if (connect.isError) connect.reset();
  };

  const close = () => {
    if (connect.isPending) return;
    setToken("");
    edited();
    onClose();
  };

  const submit = async () => {
    if (connect.isPending || !complete) return;
    const issue = sentryConnectionIssue({ url, organizationSlug, token });
    setProblem(issue);
    if (issue !== null) return;
    try {
      const saved = await connect.mutateAsync({
        url: url.trim(),
        organizationSlug: organizationSlug.trim(),
        token: token.trim(),
      });
      setToken("");
      onClose();
      toast.add({ description: `Connected Sentry (${saved.organizationName}).` });
      await refresh();
    } catch {
      // Shown under the form.
    }
  };

  const failure =
    problem ??
    (connect.isError
      ? failureWords(connect.error, "Mend couldn't connect Sentry. Try again.")
      : null);

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      size="md"
      title={connection === null ? "Connect Sentry" : "Replace the Sentry token"}
      description="Mend checks the token with Sentry before it saves it, then seals it."
      footer={
        <>
          <Button type="button" variant="ghost" disabled={connect.isPending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={connect.isPending || !complete}>
            {connect.isPending ? <Spinner aria-hidden /> : null}
            {connect.isPending ? "Checking with Sentry…" : action}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        noValidate
        className="grid gap-3.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-1.5">
          <Label id={`${id}-where`}>Where Sentry runs</Label>
          <RadioGroup
            aria-labelledby={`${id}-where`}
            value={cloud ? "cloud" : "own"}
            onValueChange={(value) => {
              setCloud(value === "cloud");
              edited();
            }}
            className="grid-cols-2 max-sm:grid-cols-1"
          >
            {(
              [
                ["cloud", "Sentry Cloud", "sentry.io"],
                ["own", "Your own server", "Self-hosted Sentry"],
              ] as const
            ).map(([value, name, detail]) => (
              <label
                key={value}
                htmlFor={`${id}-${value}`}
                className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 has-data-checked:border-primary"
              >
                <RadioGroupItem id={`${id}-${value}`} value={value} className="mt-0.5" />
                <span className="grid min-w-0 text-row">
                  <span className="font-medium text-foreground">{name}</span>
                  <span className="text-meta text-muted-foreground">{detail}</span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
        {cloud ? (
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-region`}>Data region</Label>
            <NativeSelect
              id={`${id}-region`}
              size="field"
              className="w-full"
              value={region}
              onChange={(event) => {
                setRegion(event.target.value);
                edited();
              }}
            >
              {REGIONS.map((each) => (
                <NativeSelectOption key={each.url} value={each.url}>
                  {each.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        ) : (
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-url`}>Sentry URL</Label>
            <Input
              id={`${id}-url`}
              type="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://sentry.example.com"
              className="font-mono"
              value={ownUrl}
              onChange={(event) => {
                setOwnUrl(event.target.value);
                edited();
              }}
            />
          </div>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-slug`}>Organization slug</Label>
          <Input
            id={`${id}-slug`}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="acme"
            className="font-mono"
            value={organizationSlug}
            onChange={(event) => {
              setOrganizationSlug(event.target.value);
              edited();
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-token`}>Auth token</Label>
          <Input
            id={`${id}-token`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-token-help`}
            className="font-mono"
            value={token}
            onChange={(event) => {
              setToken(event.target.value);
              edited();
            }}
          />
          <p id={`${id}-token-help`} className="text-meta text-pretty text-muted-foreground">
            The token of an internal integration with <code>org:read</code>,{" "}
            <code>project:read</code> and <code>event:read</code>. Create one in Sentry under
            Settings, then Custom Integrations. Sentry&apos;s organization tokens (
            <code>sntrys_</code>) can&apos;t read issues.
          </p>
        </div>
        {failure === null ? null : (
          <p role="alert" className="text-row text-destructive">
            {failure}
          </p>
        )}
      </form>
    </Overlay>
  );
}

function DisconnectSentryDialog({
  organizationName,
  open,
  onClose,
}: {
  readonly organizationName: string;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const disconnect = useMutation(trpc.sentry.disconnect.mutationOptions());

  const close = () => {
    if (disconnect.isPending) return;
    disconnect.reset();
    onClose();
  };

  const confirm = async () => {
    try {
      await disconnect.mutateAsync();
      onClose();
      toast.add({ description: "Disconnected Sentry." });
      await refresh();
    } catch {
      // Shown in the dialog.
    }
  };

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      size="sm"
      title={`Disconnect ${organizationName}?`}
      description="Mend deletes the saved auth token and every project's choice of Sentry projects. New sessions no longer get the sentry MCP server. A session that is running keeps it until it restarts."
      footer={
        <>
          <Button type="button" variant="ghost" disabled={disconnect.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={disconnect.isPending}
            onClick={() => void confirm()}
          >
            {disconnect.isPending ? <Spinner aria-hidden /> : null}
            {disconnect.isPending ? "Disconnecting…" : "Disconnect Sentry"}
          </Button>
        </>
      }
    >
      {disconnect.isError ? (
        <p role="alert" className="text-row text-destructive">
          {failureWords(disconnect.error, "Sentry wasn't disconnected. Try again.")}
        </p>
      ) : null}
    </Overlay>
  );
}
